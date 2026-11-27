import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  PaneInfo,
  PaneMetadata,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import {
  policyPause,
  policyResume,
  policyRollback,
  policyShow,
  runSendCommand,
} from '../../src/cli/commands.ts'
import { initFamlrHome } from '../../src/cli/init.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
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
        'await new Promise((resolve, reject) => {',
        '  const req = http.request({ socketPath: sock, path: \'/v1/triggers\', method: \'POST\', headers: { \'content-type\': \'application/json\', \'content-length\': Buffer.byteLength(payload) } }, (res) => { res.resume(); res.on(\'end\', resolve); });',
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
})
