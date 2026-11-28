import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  PaneInfo,
  PaneMetadata,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import type { LarkCommandResult, LarkConsumeHandle, LarkRunner } from '../../src/sources/feishu.ts'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { BusClient, BusError } from '../../src/bus/client.ts'
import {
  policyPause,
  policyResume,
  policyRollback,
  policyShow,
  runSendCommand,
} from '../../src/cli/commands/index.ts'
import { initFamlrHome } from '../../src/cli/init.ts'
import { queryTrace } from '../../src/cli/trace.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import { FeishuSourceConfigSchema, FeishuSourceDaemon } from '../../src/sources/feishu.ts'
import { runLocalOutboxDrainer, sendLocalMessage } from '../../src/sources/local.ts'
import { openSqliteStore } from '../../src/store/index.ts'

async function waitFor(isReady: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isReady())
      return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

function extractCandidateId(promptText: string): string | undefined {
  const match
    = /triggerIds:\s*([^\s,]+)/.exec(promptText)
      ?? /triggerId:\s*([^\s,]+)/.exec(promptText)
      ?? /-\s*\[([^\]]+)\]/.exec(promptText)
  if (match?.[1] !== undefined && match[1] !== '')
    return match[1]
  return undefined
}

class ScriptedTerminalHost implements TerminalHost {
  private paneSeq = 0
  private readonly onSubmit: (agentName: string, text: string, spec: EnsureAgentPaneSpec) => Promise<void> | void
  panes = new Map<string, PaneInfo>()
  specs = new Map<string, EnsureAgentPaneSpec>()
  submittedPrompts: Array<{ agentName: string, text: string }> = []

  constructor(onSubmit: (agentName: string, text: string, spec: EnsureAgentPaneSpec) => Promise<void> | void) {
    this.onSubmit = onSubmit
  }

  async ensureSession(): Promise<void> {}

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    const existing = this.panes.get(spec.agentName)
    if (existing && existing.state !== 'missing') {
      return existing
    }
    this.paneSeq += 1
    const pane: PaneInfo = {
      paneId: `w1:p${this.paneSeq}`,
      agentName: spec.agentName,
      state: 'idle',
      cwd: spec.cwd,
      kind: spec.kind,
      sessionId: `sess-${spec.agentName}-${this.paneSeq}`,
    }
    this.panes.set(spec.agentName, pane)
    this.specs.set(spec.agentName, spec)
    return pane
  }

  async getAgentState(agentName: string): Promise<AgentPaneState> {
    return this.panes.get(agentName)?.state ?? 'missing'
  }

  async getAgentInfo(agentName: string): Promise<PaneInfo | undefined> {
    return this.panes.get(agentName)
  }

  async submitPrompt(agentName: string, text: string): Promise<void> {
    const pane = this.panes.get(agentName)
    const spec = this.specs.get(agentName)
    if (!pane || !spec || pane.state === 'missing') {
      throw new Error(`Agent ${agentName} is missing`)
    }
    this.submittedPrompts.push({ agentName, text })
    pane.state = 'working'
    void Promise.resolve(this.onSubmit(agentName, text, spec)).finally(() => {
      const current = this.panes.get(agentName)
      if (current)
        current.state = 'idle'
    })
  }

  async sendKeys(): Promise<void> {}
  async readOutput(): Promise<string> {
    return ''
  }

  async reportMetadata(_paneId: string, _meta: PaneMetadata): Promise<void> {}
  async closePane(paneId: string): Promise<void> {
    for (const [name, pane] of this.panes) {
      if (pane.paneId === paneId)
        this.panes.delete(name)
    }
  }

  attachCommand(agentName: string): string[] {
    return ['herdr', '--session', 'famlr', 'agent', 'attach', agentName]
  }
}

describe('famlr E2E acceptance loops', () => {
  const temporaryDirectories: string[] = []
  const daemons: FamlrDaemon[] = []

  afterEach(async () => {
    for (const d of daemons.splice(0)) {
      try {
        await d.stop()
      }
      catch {
        // ignore cleanup error
      }
    }
    for (const directory of temporaryDirectories.splice(0)) {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  function makeHome(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-e2e-'))
    temporaryDirectories.push(directory)
    return directory
  }

  it('loop 1: init creates Git-backed wiki/ and seeds state.db; direct reply edits wiki/USER.md in <1s without creating a Ticket', async () => {
    const home = makeHome()
    const initResult = await initFamlrHome(home, { ownerOpenId: 'ou_owner', probeBins: false })

    expect(fs.existsSync(path.join(home, 'wiki', 'IDENTITY.md'))).toBe(true)
    expect(fs.existsSync(path.join(home, 'wiki', 'USER.md'))).toBe(true)
    expect(fs.existsSync(path.join(home, 'wiki', 'MEMORY.md'))).toBe(true)
    expect(fs.existsSync(path.join(home, 'wiki', 'wiki', 'preferences.md'))).toBe(true)
    expect(fs.existsSync(path.join(home, 'wiki', 'PROACTIVE_PREFERENCES.md'))).toBe(false)

    const gitLog = execFileSync('/usr/bin/git', ['log', '--oneline'], {
      cwd: path.join(home, 'wiki'),
      encoding: 'utf8',
    })
    expect(gitLog.trim().length).toBeGreaterThan(0)
    expect(initResult.sources).toEqual(expect.arrayContaining(['local', 'cron', 'feishu']))

    const socketPath = path.join(home, 'famlr.sock')
    const client = new BusClient(socketPath)
    const host = new ScriptedTerminalHost(async (agentName, text) => {
      if (agentName !== 'famlr-main')
        return
      const triggerId = extractCandidateId(text)
      if (triggerId === undefined || triggerId === '')
        return
      fs.appendFileSync(path.join(home, 'wiki', 'USER.md'), '\n- 偏好：先看结论\n', 'utf8')
      await client.rpc({
        method: 'route',
        triggerId,
        outcome: { kind: 'direct_reply', text: '已记住：以后回复优先给结论。' },
      })
    })

    const daemon = new FamlrDaemon({
      famlrHome: home,
      host,
      evalWindowMs: 15,
      passIntervalMs: 40,
    })
    daemons.push(daemon)
    await daemon.start()

    const startedAt = Date.now()
    const result = await runSendCommand({
      famlrHome: home,
      text: '记住我喜欢先看结论',
      wait: true,
      timeoutMs: 3000,
    })
    const elapsed = Date.now() - startedAt

    expect(result.replies).toEqual(['已记住：以后回复优先给结论。'])
    expect(elapsed).toBeLessThan(1000)
    expect(fs.readFileSync(path.join(home, 'wiki', 'USER.md'), 'utf8')).toContain('先看结论')
    expect(daemon.store.tickets.list()).toHaveLength(0)
  })

  it('loop 2: background ticket spawns isolated worker, second chat replies immediately, and follow-up routes to worker -> ready -> final summary', async () => {
    const home = makeHome()
    await initFamlrHome(home, { probeBins: false })

    const socketPath = path.join(home, 'famlr.sock')
    const client = new BusClient(socketPath)
    let activeTicketId = ''
    let workerTurnCount = 0

    const host = new ScriptedTerminalHost(async (agentName, text, spec) => {
      if (agentName === 'famlr-main') {
        expect(spec.cwd).toBe(path.join(home, 'wiki'))
        const triggerId = extractCandidateId(text)
        if (triggerId === undefined || triggerId === '')
          return
        if (text.includes('分析仓库架构')) {
          const decision = await client.rpc<{ ticketId?: string }>({
            method: 'route',
            triggerId,
            outcome: {
              kind: 'accept',
              title: '分析仓库架构',
              scope: '梳理模块边界与核心数据流',
              slug: 'arch-analysis',
              acknowledgement: '已接单，正在后台分析仓库架构。',
            },
          })
          activeTicketId = decision.ticketId ?? ''
          return
        }
        if (text.includes('顺便问下今天日期')) {
          await client.rpc({
            method: 'route',
            triggerId,
            outcome: { kind: 'direct_reply', text: '今天是 2026-11-26。' },
          })
          return
        }
      }

      if (agentName.startsWith('worker-')) {
        const ticketId = agentName.slice('worker-'.length)
        const expectedWorkDirectory = path.join(home, 'work', `${ticketId}-arch-analysis`)
        expect(spec.cwd).toBe(expectedWorkDirectory)
        expect(fs.existsSync(expectedWorkDirectory)).toBe(true)
        workerTurnCount += 1
        if (workerTurnCount === 1) {
          // Initial assignment turn: keep working/waiting for follow-up
          return
        }
        // Follow-up turn: report ready + deliver final result
        await client.rpc({
          method: 'report',
          ticketId,
          report: {
            state: 'ready',
            summary: '仓库包含 core/store/bus/supervisor/agent/mcp/daemon/sources 八大模块。',
            at: new Date().toISOString(),
          },
        })
        await client.rpc({
          method: 'reply',
          request: {
            ticketId,
            channel: { source: 'local', thread: { source: 'local', id: 'thread-arch' } },
            purpose: 'result',
            text: '架构分析完成：共 8 个分层模块，核心状态集中于 state.db。',
          },
        })
      }
    })

    const daemon = new FamlrDaemon({
      famlrHome: home,
      host,
      evalWindowMs: 15,
      passIntervalMs: 40,
    })
    daemons.push(daemon)
    await daemon.start()

    const first = await sendLocalMessage(client, '分析仓库架构', {
      threadId: 'thread-arch',
      waitTimeoutMs: 3000,
    })
    expect(first.replies).toEqual(['已接单，正在后台分析仓库架构。'])
    await waitFor(() => activeTicketId !== '' && host.panes.has(`worker-${activeTicketId}`))

    const second = await sendLocalMessage(client, '顺便问下今天日期', {
      threadId: 'thread-date',
      waitTimeoutMs: 3000,
    })
    expect(second.replies).toEqual(['今天是 2026-11-26。'])

    const followup = await sendLocalMessage(client, '顺便把模块数量也写进结论', {
      threadId: 'thread-arch',
      waitTimeoutMs: 3000,
    })
    expect(followup.replies.length).toBeGreaterThanOrEqual(1)

    const remaining = await runLocalOutboxDrainer(client, {
      threadId: 'thread-arch',
      timeoutMs: 1500,
      stopOnFirstReply: false,
    })
    const allReplies = [...followup.replies, ...remaining]
    expect(allReplies.some(r => r.includes('架构分析完成'))).toBe(true)
  })

  it('loop 3: self-programmed custom Source probe emits Trigger and delivers proactive notification', async () => {
    const home = makeHome()
    await initFamlrHome(home, { probeBins: false })

    const socketPath = path.join(home, 'famlr.sock')
    const client = new BusClient(socketPath)
    const probeDirectory = path.join(home, 'sources', 'release-watch')
    fs.mkdirSync(probeDirectory, { recursive: true })
    const probePath = path.join(probeDirectory, 'probe.mjs')
    fs.writeFileSync(
      probePath,
      [
        'import http from \'node:http\';',
        'const sock = process.env.FAMLR_SOCKET;',
        'const payload = JSON.stringify({',
        '  triggers: [{',
        '    id: \'release-watch-v1\',',
        '    source: \'release-watch\',',
        '    threads: [{ source: \'release-watch\', id: \'v1.0.0\' }],',
        '    actor: { source: \'release-watch\', id: \'github\', name: \'GitHub\' },',
        '    isOwner: true,',
        '    strength: \'explicit\',',
        '    text: \'New release v1.0.0 published\'',
        '  }]',
        '});',
        'const headers = { \'content-type\': \'application/json\', \'content-length\': Buffer.byteLength(payload) };',
        'if (process.env.FAMLR_BUS_TOKEN) headers.authorization = "Bearer " + process.env.FAMLR_BUS_TOKEN;',
        'await new Promise((resolve, reject) => {',
        '  const req = http.request({ socketPath: sock, path: \'/v1/triggers\', method: \'POST\', headers }, (res) => { res.resume(); res.on(\'end\', resolve); });',
        '  req.on(\'error\', reject); req.write(payload); req.end();',
        '});',
      ].join('\n'),
      'utf8',
    )

    const host = new ScriptedTerminalHost(async (agentName, text) => {
      if (agentName !== 'famlr-main')
        return
      const triggerId = extractCandidateId(text)
      if (triggerId === undefined || triggerId === '' || !text.includes('New release v1.0.0'))
        return
      await client.rpc({
        method: 'reply',
        request: {
          channel: { source: 'local', thread: { source: 'local', id: 'proactive-release' } },
          purpose: 'proactive',
          text: '提醒：release-watch 检测到新版本 v1.0.0 已发布。',
        },
      })
      await client.rpc({
        method: 'route',
        triggerId,
        outcome: { kind: 'ignore' },
      })
    })

    const daemon = new FamlrDaemon({
      famlrHome: home,
      host,
      evalWindowMs: 15,
      passIntervalMs: 40,
    })
    daemons.push(daemon)
    await daemon.start()

    await client.rpc({
      method: 'configure',
      target: 'policy',
      policy: {
        acceptMode: 'auto',
        sourceCrudApproval: 'auto',
        sourcePolicies: {
          'release-watch': {
            allowedActors: [],
            allowedBots: [],
            admission: {
              default: {
                listedUnaddressed: 'inferred',
                unlistedAddressed: 'explicit',
                unlistedUnaddressed: 'inferred',
              },
            },
          },
        },
      },
    })

    await client.rpc({
      method: 'configure',
      target: 'source',
      source: {
        id: 'release-watch',
        title: 'Release Watch',
        kind: 'interval',
        command: `${process.execPath} ${probePath}`,
        schedule: '150',
        mode: 'auto',
        config: {},
        enabled: true,
      },
    })

    const replies = await runLocalOutboxDrainer(client, {
      threadId: 'proactive-release',
      timeoutMs: 4000,
      stopOnFirstReply: true,
    })
    expect(replies).toEqual(['提醒：release-watch 检测到新版本 v1.0.0 已发布。'])
  })

  it('loop 4: daemon restart preserves open tickets and unsent outbox; policy pause/resume/rollback 1 works cleanly', async () => {
    const home = makeHome()
    await initFamlrHome(home, { probeBins: false })

    const socketPath = path.join(home, 'famlr.sock')
    const client = new BusClient(socketPath)
    let evalCount = 0

    const makeHost = () =>
      new ScriptedTerminalHost(async (agentName, text) => {
        if (agentName !== 'famlr-main')
          return
        evalCount += 1
        const triggerId = extractCandidateId(text)
        if (triggerId === undefined || triggerId === '')
          return
        if (text.includes('长任务')) {
          await client.rpc({
            method: 'route',
            triggerId,
            outcome: {
              kind: 'accept',
              title: '长任务',
              scope: '跨重启保持状态',
              acknowledgement: '长任务已受理。',
            },
          })
          return
        }
        await client.rpc({
          method: 'route',
          triggerId,
          outcome: { kind: 'direct_reply', text: `回复:${text.slice(0, 20)}` },
        })
      })

    const host1 = makeHost()
    const daemon1 = new FamlrDaemon({
      famlrHome: home,
      host: host1,
      evalWindowMs: 15,
      passIntervalMs: 40,
    })
    daemons.push(daemon1)
    await daemon1.start()

    // Send a ticket trigger without draining outbox so ack stays pending in outbox
    await sendLocalMessage(client, '长任务', {
      threadId: 'thread-persist',
      waitTimeoutMs: 0,
    })
    await waitFor(() => {
      if (daemon1.store.tickets.list().length !== 1)
        return false
      const row = daemon1.store.db.prepare('SELECT COUNT(*) AS c FROM outbox').get() as { c: number }
      return row.c >= 1 && host1.panes.get('famlr-main')?.state === 'idle'
    })
    await daemon1.stop()
    daemons.pop()

    // Restart daemon2
    const evalCountBeforeRestart = evalCount
    const daemon2 = new FamlrDaemon({
      famlrHome: home,
      host: makeHost(),
      evalWindowMs: 15,
      passIntervalMs: 40,
    })
    daemons.push(daemon2)
    await daemon2.start()

    expect(daemon2.store.tickets.list()).toHaveLength(1)
    const drained = await runLocalOutboxDrainer(client, {
      threadId: 'thread-persist',
      timeoutMs: 2000,
      stopOnFirstReply: true,
    })
    expect(drained).toEqual(['长任务已受理。'])
    expect(evalCount).toBe(evalCountBeforeRestart)

    // Policy pause -> trigger is gated, resume -> works, rollback 1 -> restores rev 1
    await policyPause(home)
    const pausedView = await policyShow(home)
    expect(pausedView.value.paused).toBe(true)

    const duringPause = await sendLocalMessage(client, '暂停期间消息', {
      threadId: 'thread-paused',
      waitTimeoutMs: 250,
    })
    expect(duringPause.replies).toEqual([])

    await policyResume(home)
    const resumedView = await policyShow(home)
    expect(resumedView.value.paused).toBe(false)

    await policyRollback(home, 1)
    const rolledBack = await policyShow(home)
    expect(rolledBack.value.paused).toBe(false)
    expect(rolledBack.revision).toBeGreaterThan(1)

    // Verify store still intact after closing
    await daemon2.stop()
    daemons.pop()
    const verifyStore = openSqliteStore(path.join(home, 'state.db'))
    try {
      expect(verifyStore.tickets.list()).toHaveLength(1)
    }
    finally {
      verifyStore.close()
    }
  })

  it('loop 5: v0.3 Feishu context metadata, OnIt/DONE follow-up reactions, wiki index, and trace', async () => {
    const home = makeHome()
    await initFamlrHome(home)
    fs.writeFileSync(path.join(home, 'wiki', 'wiki', 'projects', 'demo.md'), '# Demo Project\n', 'utf8')

    const socketPath = path.join(home, 'famlr.sock')
    const client = new BusClient(socketPath)
    const reactions: Array<{ messageId: string, emoji: string }> = []
    const handles: Record<string, E2EConsumeHandle> = {}
    const runner = makeE2ELarkRunner(reactions, handles)

    let activeTicketId: string | undefined
    const host = new ScriptedTerminalHost(async (agentName, text) => {
      if (agentName === 'famlr-main') {
        const triggerId = extractCandidateId(text)
        if (triggerId === undefined)
          return
        if (text.includes('请看上下文')) {
          const accepted = await client.rpc<{ ok: true, ticketId?: string }>({
            method: 'route',
            triggerId,
            outcome: { kind: 'accept', title: 'v0.3 联调', scope: '验证上下文与表情', acknowledgement: '收到' },
          })
          activeTicketId = accepted.ticketId
          return
        }
        await client.rpc({ method: 'route', triggerId, outcome: { kind: 'ignore' } })
        return
      }
      if (activeTicketId !== undefined && text.includes('om_v3_2')) {
        await client.rpc({
          method: 'reply',
          request: {
            ticketId: activeTicketId,
            channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_v3_chat:om_v3_1' } },
            purpose: 'result',
            text: '已处理完成',
          },
        })
      }
    })

    const daemon = new FamlrDaemon({ famlrHome: home, host, evalWindowMs: 15, passIntervalMs: 40 })
    daemons.push(daemon)
    await daemon.start()
    const feishuConfig = FeishuSourceConfigSchema.parse({
      botOpenId: 'ou_bot_1',
      ownerOpenId: 'ou_human_1',
      chats: { oc_v3_chat: { mode: 'all_messages' } },
      topicPollIntervalMs: 0,
    })
    await client.rpc({
      method: 'configure',
      target: 'policy',
      policy: {
        ownerOpenId: 'ou_human_1',
        acceptMode: 'auto',
      },
    })
    await client.rpc({
      method: 'configure',
      target: 'source',
      source: {
        id: 'feishu',
        title: 'Built-in Feishu',
        kind: 'manual',
        command: '',
        mode: 'auto',
        enabled: true,
        config: feishuConfig,
      },
    })
    const feishu = new FeishuSourceDaemon({ client, config: feishuConfig, runner, outboxPollMs: 40 })
    const startPromise = feishu.start()
    try {
      await waitFor(() => handles['im.message.receive_v1'] !== undefined)
      handles['im.message.receive_v1'].emitReady('im.message.receive_v1')
      await waitFor(() => handles['card.action.trigger'] !== undefined)
      handles['card.action.trigger'].emitReady('card.action.trigger')
      await startPromise
      handles['im.message.receive_v1'].emitEvent(makeFeishuMessage('om_v3_1', '请看上下文', { parentId: 'om_v3_parent', threadId: 'omt_v3_1' }))
      await waitFor(() => reactions.some(r => r.messageId === 'om_v3_1' && r.emoji === 'OnIt'))

      await waitFor(() => activeTicketId !== undefined && host.submittedPrompts.some(p => p.agentName !== 'famlr-main'))
      const workerDirectory = path.join(home, 'runtime', `worker-${activeTicketId}`)
      const promptName = fs.readdirSync(workerDirectory).find(name => name.endsWith('.md'))
      const workerPrompt = fs.readFileSync(path.join(workerDirectory, promptName ?? ''), 'utf8')
      expect(workerPrompt).toContain('## Wiki Index')
      expect(workerPrompt).toContain('demo')
      await waitFor(() => host.submittedPrompts.some(p => p.agentName !== 'famlr-main' && p.text.includes('parentId: om_v3_parent')))

      handles['im.message.receive_v1'].emitEvent(makeFeishuMessage('om_v3_2', '补充说明', { rootId: 'om_v3_1', parentId: 'om_v3_1', threadId: 'omt_v3_1' }))
      await waitFor(() => reactions.some(r => r.messageId === 'om_v3_2' && r.emoji === 'DONE'))

      const trace1 = queryTrace({ famlrHome: home, id: 'om_v3_1' })
      const trace2 = queryTrace({ famlrHome: home, id: 'om_v3_2' })
      expect(trace1.traces[0]?.decision?.kind).toBe('accept')
      expect(trace2.traces[0]?.outbox.some(row => row.kind === 'result')).toBe(true)
    }
    finally {
      await feishu.stop()
    }
  })

  it('loop 6: dynamic worker driver selection, fail-fast invalid driver, model non-leakage, retry preservation, and trace', async () => {
    const home = makeHome()
    await initFamlrHome(home, { probeBins: false })

    const socketPath = path.join(home, 'famlr.sock')
    const client = new BusClient(socketPath)
    let activeTicketId = ''
    let invalidDriverError: BusError | undefined

    const host = new ScriptedTerminalHost(async (agentName, text) => {
      if (agentName !== 'famlr-main') {
        return
      }

      const triggerId = extractCandidateId(text)
      if (triggerId === undefined || triggerId === '')
        return
      if (text.includes('用 codex 写单测')) {
        try {
          await client.rpc({
            method: 'route',
            triggerId,
            outcome: {
              kind: 'accept',
              title: '编写单测',
              scope: '补全测试覆盖',
              slug: 'codex-tests',
              driver: 'bogus',
              acknowledgement: 'should fail',
            },
          })
        }
        catch (error) {
          if (error instanceof BusError) {
            invalidDriverError = error
          }
        }
        const accepted = await client.rpc<{ ticketId?: string }>({
          method: 'route',
          triggerId,
          outcome: {
            kind: 'accept',
            title: '编写单测',
            scope: '补全测试覆盖',
            slug: 'codex-tests',
            driver: 'codex',
            acknowledgement: '已分配 codex 编写单测。',
          },
        })
        activeTicketId = accepted.ticketId ?? ''
        return
      }
      await client.rpc({ method: 'route', triggerId, outcome: { kind: 'ignore' } })
    })

    const daemon = new FamlrDaemon({
      famlrHome: home,
      host,
      evalWindowMs: 15,
      passIntervalMs: 40,
      detectInstalledDrivers: () => new Set(['claude', 'codex', 'agy']),
    })
    daemons.push(daemon)
    await daemon.start()

    await client.rpc({
      method: 'configure',
      target: 'policy',
      policy: {
        defaultExecutorDriver: 'agy',
        defaultExecutorModel: 'gemini-3.8-flash-medium',
      },
    })

    const initial = await sendLocalMessage(client, '用 codex 写单测', {
      threadId: 'thread-codex',
      waitTimeoutMs: 3000,
    })
    expect(initial.replies).toEqual(['已分配 codex 编写单测。'])
    expect(invalidDriverError).toBeInstanceOf(BusError)
    expect(invalidDriverError?.code).toBe('invalidDriver')
    expect(invalidDriverError?.message).toContain('claude, codex, agy')

    await waitFor(() => activeTicketId !== '' && host.specs.has(`worker-${activeTicketId}`))
    const workerSpec = host.specs.get(`worker-${activeTicketId}`)
    expect(workerSpec?.kind).toBe('codex')
    expect(workerSpec?.args).not.toContain('gemini-3.8-flash-medium')

    // Report failed so ticket is retryable, then retryTicket and verify codex is preserved
    await client.rpc({
      method: 'report',
      ticketId: activeTicketId,
      report: {
        state: 'failed',
        summary: 'transient failure',
        at: new Date().toISOString(),
      },
    })
    const retried = daemon.engine.retryTicket(activeTicketId)
    expect(retried.assignments).toHaveLength(2)
    expect(retried.assignments[1]?.driver).toBe('codex')

    const trace = queryTrace({ famlrHome: home, id: activeTicketId })
    expect(trace.traces[0]?.tickets[0]?.driver).toBe('codex')
  })
})

class E2EConsumeHandle implements LarkConsumeHandle {
  private readonly exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin = new PassThrough()

  once(event: 'exit' | 'error', listener: ((code: number | null, signal: NodeJS.Signals | null) => void) | ((error: Error) => void)): this {
    if (event === 'exit')
      this.exitListeners.push(listener as (code: number | null, signal: NodeJS.Signals | null) => void)
    return this
  }

  emitReady(eventKey: string): void {
    this.stderr.write(`[event] ready event_key=${eventKey}\n`)
  }

  emitEvent(payload: unknown): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.stdout.end()
    this.stderr.end()
    for (const listener of this.exitListeners.splice(0))
      listener(0, signal ?? 'SIGTERM')
    return true
  }
}

function makeE2ELarkRunner(
  reactions: Array<{ messageId: string, emoji: string }>,
  handles: Record<string, E2EConsumeHandle>,
): LarkRunner {
  return {
    exec: async (arguments_): Promise<LarkCommandResult> => {
      if (arguments_[1] === 'reactions' && arguments_[2] === 'create') {
        const parametersIndex = arguments_.indexOf('--params')
        const dataIndex = arguments_.indexOf('--data')
        const parameters = JSON.parse(arguments_[parametersIndex + 1] ?? '{}') as { message_id?: string }
        const data = JSON.parse(arguments_[dataIndex + 1] ?? '{}') as { reaction_type?: { emoji_type?: string } }
        reactions.push({ messageId: parameters.message_id ?? '', emoji: data.reaction_type?.emoji_type ?? '' })
      }
      return { exitCode: 0, stdout: JSON.stringify({ code: 0, data: { message_id: 'om_bot_reply' } }), stderr: '' }
    },
    spawnConsume: (eventKey) => {
      const handle = new E2EConsumeHandle()
      handles[eventKey] = handle
      return handle
    },
  }
}

function makeFeishuMessage(
  messageId: string,
  text: string,
  options?: { rootId?: string, parentId?: string, threadId?: string },
): unknown {
  return {
    sender: { sender_id: { open_id: 'ou_human_1' }, sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: 'oc_v3_chat',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: `@_user_1 ${text}` }),
      mentions: [{ id: { open_id: 'ou_bot_1' }, key: '@_user_1', name: 'famlr' }],
      create_time: String(Date.now()),
      ...(options?.rootId !== undefined && { root_id: options.rootId }),
      ...(options?.parentId !== undefined && { parent_id: options.parentId }),
      ...(options?.threadId !== undefined && { thread_id: options.threadId }),
    },
  }
}
