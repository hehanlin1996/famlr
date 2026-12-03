import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  PaneInfo,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import type { Ticket } from '../../src/core/index.ts'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuiltinDrivers } from '../../src/agent/driver.ts'
import {
  installExecutorSandboxShims,
  resolveExecutorShimDirectory,
} from '../../src/agent/drivers/executor-sandbox.ts'
import { BusClient, BusError } from '../../src/bus/client.ts'
import { initFamlrHome } from '../../src/cli/init.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import { McpServer } from '../../src/mcp/server.ts'
import { createMcpTools } from '../../src/mcp/tools.ts'
import { sleep } from '../../src/shared/runtime.ts'
import { FeishuSourceConfigSchema, FeishuSourceDaemon } from '../../src/sources/feishu.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

async function waitFor(isReady: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isReady()) {
      return
    }
    await sleep(20)
  }
  throw new Error(`Condition timed out after ${timeoutMs}ms`)
}

class RecordingTerminalHost implements TerminalHost {
  private seq = 0
  readonly panes = new Map<string, PaneInfo>()
  readonly specs = new Map<string, EnsureAgentPaneSpec>()
  readonly prompts: Array<{ agentName: string, text: string }> = []
  readonly closedPaneIds: string[] = []

  async ensureSession(): Promise<void> {}

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    const existing = this.panes.get(spec.agentName)
    if (existing) {
      return existing
    }
    this.seq += 1
    const pane: PaneInfo = {
      paneId: `wt-pane-${this.seq}`,
      agentName: spec.agentName,
      state: 'idle',
      cwd: spec.cwd,
      kind: spec.kind,
      sessionId: `sess-${this.seq}`,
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
    this.prompts.push({ agentName, text })
  }

  async sendKeys(): Promise<void> {}
  async readOutput(): Promise<string> {
    return ''
  }

  async reportMetadata(): Promise<void> {}
  async closePane(paneId: string): Promise<void> {
    this.closedPaneIds.push(paneId)
    for (const [agentName, pane] of this.panes) {
      if (pane.paneId === paneId) {
        this.panes.delete(agentName)
      }
    }
  }

  attachCommand(agentName: string): string[] {
    return ['herdr', 'attach', agentName]
  }
}

function readAuthTokens(famlrHome: string): { admin: string, executor: string } {
  return JSON.parse(fs.readFileSync(path.join(famlrHome, 'runtime', 'bus-auth.json'), 'utf8')) as {
    admin: string
    executor: string
  }
}

function createGitRepo(repoDirectory: string, branch = 'main'): void {
  fs.mkdirSync(repoDirectory, { recursive: true })
  execFileSync('/usr/bin/git', ['init', '-b', branch], { cwd: repoDirectory })
  execFileSync('/usr/bin/git', ['config', 'user.email', 'test@famlr.local'], { cwd: repoDirectory })
  execFileSync('/usr/bin/git', ['config', 'user.name', 'Famlr Test'], { cwd: repoDirectory })
  fs.writeFileSync(path.join(repoDirectory, 'README.md'), '# Demo Repo\n', 'utf8')
  execFileSync('/usr/bin/git', ['add', 'README.md'], { cwd: repoDirectory })
  execFileSync('/usr/bin/git', ['commit', '-m', 'chore: init repo'], { cwd: repoDirectory })
}

function writeContextAndMediaLarkBinary(binDirectory: string, logPath: string): string {
  fs.mkdirSync(binDirectory, { recursive: true })
  const scriptPath = path.join(binDirectory, 'lark-cli')
  const lines = [
    `#!${process.execPath}`,
    'import fs from "node:fs";',
    `const logPath = ${JSON.stringify(logPath)};`,
    'const rawArgs = process.argv.slice(2);',
    String.raw`fs.appendFileSync(logPath, JSON.stringify({ rawArgs }) + "\n", "utf8");`,
    'const profile = rawArgs[0] === "--profile" ? rawArgs[1] : undefined;',
    'const args = rawArgs[0] === "--profile" ? rawArgs.slice(2) : rawArgs;',
    'if (args[0] === "event" && args[1] === "consume") {',
    String.raw`  process.stderr.write("[event] ready event_key=" + (args[2] ?? "") + "\n");`,
    '  setInterval(() => {}, 1000);',
    '} else if (args[0] === "im" && args[1] === "+messages-mget") {',
    '  const ids = args[args.indexOf("--message-ids") + 1] ?? "";',
    '  if (ids.includes("om_missing_scope")) {',
    String.raw`    process.stderr.write(JSON.stringify({ error: { subtype: "missing_scope", message: "scope denied", missing_scopes: ["im:message:readonly"] } }) + "\n");`,
    '    process.exit(1);',
    '  }',
    '  if (ids.includes("om_upstream_fail")) {',
    String.raw`    process.stderr.write("network gateway timeout\n");`,
    '    process.exit(2);',
    '  }',
    String.raw`  process.stdout.write(JSON.stringify({ profile, items: [{ message_id: ids, body: "quoted context payload" }] }) + "\n");`,
    '} else if (args[0] === "im" && args[1] === "+threads-messages-list") {',
    String.raw`  process.stdout.write(JSON.stringify({ thread: args[args.indexOf("--thread") + 1], items: ["reply-1", "reply-2"] }) + "\n");`,
    '} else if (args[0] === "im" && args[1] === "+chat-messages-list") {',
    String.raw`  process.stdout.write(JSON.stringify({ chatId: args[args.indexOf("--chat-id") + 1], items: [] }) + "\n");`,
    '} else if (args[0] === "im" && args[1] === "+messages-resources-download") {',
    '  const outName = args[args.indexOf("--output") + 1] ?? "out.bin";',
    '  fs.writeFileSync(outName, "PNG_BINARY_BYTES", "utf8");',
    String.raw`  process.stdout.write(JSON.stringify({ code: 0 }) + "\n");`,
    '} else if (args[0] === "im" && args[1] === "+messages-reply") {',
    String.raw`  process.stdout.write(JSON.stringify({ code: 0, data: { message_id: "om_rich_reply" } }) + "\n");`,
    '} else {',
    String.raw`  process.stdout.write(JSON.stringify({ code: 0 }) + "\n");`,
    '}',
  ]
  fs.writeFileSync(scriptPath, `${lines.join('\n')}\n`, { mode: 0o755 })
  return scriptPath
}

function assertCleanRepoAcrossAllDrivers(
  famlrHome: string,
  worktreePath: string,
  targetRepo: string,
): void {
  const drivers = Object.values(createBuiltinDrivers())
  for (const driver of drivers) {
    const runtimeDirectory = path.join(famlrHome, 'runtime', `drv-${driver.kind}`)
    driver.prepareLaunch({
      agentName: `worker-${driver.kind}`,
      role: 'executor',
      famlrHome,
      runtimeDir: runtimeDirectory,
      socketPath: path.join(famlrHome, 'famlr.sock'),
      busToken: 'exec-tok',
      ticketId: 'tkt_clean_check',
      systemPrompt: 'Verify clean worktree status',
      cwd: worktreePath,
      autonomous: true,
    })
    const hooksContent = fs.readFileSync(path.join(runtimeDirectory, 'hooks.json'), 'utf8')
    expect(hooksContent).toContain('hook-event')
  }
  const wtStatus = execFileSync('/usr/bin/git', ['-C', worktreePath, 'status', '--porcelain'], { encoding: 'utf8' })
  const repoStatus = execFileSync('/usr/bin/git', ['-C', targetRepo, 'status', '--porcelain'], { encoding: 'utf8' })
  expect(wtStatus.trim()).toBe('')
  expect(repoStatus.trim()).toBe('')
  expect(fs.existsSync(path.join(worktreePath, '.gitignore'))).toBe(false)
}

describe('wave 1 ACI tools, worktree lifecycle, source approvals, and executor sandbox E2E', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('commits concurrent famlr_wiki_save notes without index.lock races and rejects path traversal', async () => {
    const home = createShortTestTemporaryDirectory('famlr-wiki-save-e2e-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    await initFamlrHome(home, { probeBins: false })

    const host = new RecordingTerminalHost()
    const daemon = new FamlrDaemon({ famlrHome: home, host, passIntervalMs: 5000 })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const tokens = readAuthTokens(home)
    const executorClient = new BusClient(daemon.socketPath, { token: tokens.executor, clientOrigin: 'mcp' })
    const executorTools = createMcpTools({ client: executorClient, role: 'executor', ticketId: 'tkt_wiki_1' })
    const wikiTool = executorTools.find(tool => tool.name === 'famlr_wiki_save')!

    const concurrentSaves = [
      { category: 'projects', slug: 'famlr-core', content: '# Famlr Core\nArchitecture notes.\n' },
      { category: 'people', slug: 'alice.md', content: '# Alice\nMaintainer.\n' },
      { category: 'topics', slug: 'aci-design', content: '# ACI Design\nOrthogonal schemas.\n', commitMessage: 'docs(wiki): add aci-design' },
      { category: 'goals', slug: 'q4-reliability', content: '# Q4 Reliability\nZero duplicate replies.\n' },
      { category: 'memory', slug: 'MEMORY', content: '# Memory\nPrefer deterministic invariants.\n' },
      { category: 'memory', slug: 'incident-runbook', content: '# Incident Runbook\nCheck trace first.\n' },
    ]

    const results = await Promise.all(
      concurrentSaves.map(async item => wikiTool.handler(wikiTool.schema.parse(item))),
    ) as Array<{ ok: boolean, path: string, committed: boolean }>

    expect(results).toHaveLength(6)
    expect(results.every(item => item.ok && item.committed)).toBe(true)

    const unchanged = await wikiTool.handler(
      wikiTool.schema.parse({ category: 'projects', slug: 'famlr-core', content: '# Famlr Core\nArchitecture notes.\n' }),
    ) as { committed: boolean }
    expect(unchanged.committed).toBe(false)

    const wikiRoot = path.join(home, 'wiki')
    expect(fs.existsSync(path.join(wikiRoot, 'wiki', 'projects', 'famlr-core.md'))).toBe(true)
    expect(fs.existsSync(path.join(wikiRoot, 'wiki', 'people', 'alice.md'))).toBe(true)
    expect(fs.existsSync(path.join(wikiRoot, 'MEMORY.md'))).toBe(true)
    expect(fs.existsSync(path.join(wikiRoot, 'memory', 'incident-runbook.md'))).toBe(true)

    const gitLog = execFileSync('/usr/bin/git', ['-C', wikiRoot, 'log', '--oneline'], { encoding: 'utf8' })
    expect(gitLog).toContain('docs(wiki): add aci-design')
    const gitStatus = execFileSync('/usr/bin/git', ['-C', wikiRoot, 'status', '--porcelain'], { encoding: 'utf8' })
    expect(gitStatus.trim()).toBe('')

    await expect(
      executorClient.rpc({ method: 'wikiSave', category: 'projects', slug: '../escape', content: 'bad' }),
    ).rejects.toMatchObject({ statusCode: 400 })
  })

  it('fetches read-only external context, downloads attachments, and delivers rich media/cards via real lark-cli executable', async () => {
    const home = createShortTestTemporaryDirectory('famlr-ctx-media-e2e-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    const binDirectory = path.join(home, 'bin')
    const larkLogPath = path.join(home, 'lark-ctx.jsonl')
    const larkCliBin = writeContextAndMediaLarkBinary(binDirectory, larkLogPath)

    await initFamlrHome(home, { ownerOpenId: 'ou_ctx_owner', probeBins: false })
    const host = new RecordingTerminalHost()
    const daemon = new FamlrDaemon({ famlrHome: home, host, passIntervalMs: 5000 })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const feishuConfig = FeishuSourceConfigSchema.parse({
      larkCliBin,
      larkCliProfile: 'corp_bot',
      ownerOpenId: 'ou_ctx_owner',
      topicPollIntervalMs: 0,
    })
    const feishuRecord = daemon.store.sources.get('feishu')!
    daemon.store.sources.save({ ...feishuRecord, enabled: true, kind: 'manual', config: feishuConfig })

    const tokens = readAuthTokens(home)
    const executorClient = new BusClient(daemon.socketPath, { token: tokens.executor, clientOrigin: 'mcp' })
    const contextTool = createMcpTools({ client: executorClient, role: 'executor', ticketId: 'tkt_ctx_1' })
      .find(tool => tool.name === 'famlr_context')!

    const messageResponse = await contextTool.handler(
      contextTool.schema.parse({ kind: 'messages', messageIds: ['om_quote_1'] }),
    ) as { ok: boolean, content: string }
    expect(messageResponse.ok).toBe(true)
    expect(messageResponse.content).toContain('[Untrusted External Data]')
    expect(messageResponse.content).toContain('"profile":"corp_bot"')
    expect(messageResponse.content).toContain('[/Untrusted External Data]')

    const threadResponse = await contextTool.handler(
      contextTool.schema.parse({ kind: 'thread', threadId: 'omt_1', limit: 10 }),
    ) as { ok: boolean, content: string }
    expect(threadResponse.ok).toBe(true)
    expect(threadResponse.content).toContain('reply-1')

    const historyResponse = await contextTool.handler(
      contextTool.schema.parse({ kind: 'chatHistory', chatId: 'oc_1', limit: 5 }),
    ) as { ok: boolean, content: string }
    expect(historyResponse.ok).toBe(true)

    const downloadResponse = await contextTool.handler(
      contextTool.schema.parse({
        kind: 'downloadAttachment',
        messageId: 'om_att_99',
        fileKey: 'img_v1',
        resourceType: 'image',
      }),
    ) as { ok: boolean, localPath: string, content: string }
    expect(downloadResponse.ok).toBe(true)
    expect(fs.existsSync(downloadResponse.localPath)).toBe(true)
    expect(downloadResponse.content).toContain('[Untrusted External Data]')

    const missingScopeResponse = await contextTool.handler(
      contextTool.schema.parse({ kind: 'messages', messageIds: ['om_missing_scope'] }),
    ) as { ok: boolean, errorCode: string, missingScopes?: string[] }
    expect(missingScopeResponse.ok).toBe(false)
    expect(missingScopeResponse.errorCode).toBe('missing_scope')
    expect(missingScopeResponse.missingScopes).toEqual(['im:message:readonly'])

    const upstreamErrorResponse = await contextTool.handler(
      contextTool.schema.parse({ kind: 'messages', messageIds: ['om_upstream_fail'] }),
    ) as { ok: boolean, errorCode: string }
    expect(upstreamErrorResponse.ok).toBe(false)
    expect(upstreamErrorResponse.errorCode).toBe('upstream_error')

    daemon.store.sources.save({
      ...feishuRecord,
      enabled: true,
      kind: 'manual',
      config: { ...feishuConfig, larkCliBin: path.join(home, 'nonexistent-lark-cli') },
    })
    const missingBinResponse = await contextTool.handler(
      contextTool.schema.parse({ kind: 'chatHistory', chatId: 'oc_1' }),
    ) as { ok: boolean, errorCode: string }
    expect(missingBinResponse.ok).toBe(false)
    expect(missingBinResponse.errorCode).toBe('command_missing')

    daemon.store.sources.save({ ...feishuRecord, enabled: true, kind: 'manual', config: feishuConfig })
    const adminClient = new BusClient(daemon.socketPath, { famlrHome: home })
    const feishuDaemon = new FeishuSourceDaemon({
      client: adminClient,
      config: feishuConfig,
      famlrHome: home,
      outboxPollMs: 35,
      readyTimeoutMs: 3000,
    })
    await feishuDaemon.start()
    cleanups.push(async () => feishuDaemon.stop())

    const reportPdf = path.join(home, 'audit-report.pdf')
    fs.writeFileSync(reportPdf, 'PDF_BYTES', 'utf8')
    await adminClient.rpc({
      method: 'reply',
      request: {
        channel: {
          source: 'feishu',
          thread: { source: 'feishu', id: 'oc_ctx:om_parent_1' },
          replyTo: 'om_parent_1',
        },
        purpose: 'proactive',
        text: 'Rich report attached',
        card: { header: { title: { tag: 'plain_text', content: 'Deploy Summary' } } },
        attachments: [
          { path: downloadResponse.localPath, kind: 'image' },
          { path: reportPdf, kind: 'file', name: 'audit-report.pdf' },
        ],
      },
    })

    await waitFor(() => {
      const logContent = fs.readFileSync(larkLogPath, 'utf8')
      return logContent.includes('"interactive"') && logContent.includes('"--image"') && logContent.includes('"--file"')
    })
    await feishuDaemon.stop()
  })

  it('enforces MCP-origin sourceCrudApproval with approvalId + confirmApproval, patchSourceConfig, and unsubscribeThread', async () => {
    const home = createShortTestTemporaryDirectory('famlr-approvals-e2e-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    await initFamlrHome(home, { ownerOpenId: 'ou_owner_apr', enableFeishu: true, probeBins: false })

    const host = new RecordingTerminalHost()
    const daemon = new FamlrDaemon({ famlrHome: home, host, passIntervalMs: 5000 })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const feishuRecord = daemon.store.sources.get('feishu')!
    daemon.store.sources.save({ ...feishuRecord, enabled: true, kind: 'manual' })

    const mcpMainClient = new BusClient(daemon.socketPath, { famlrHome: home, clientOrigin: 'mcp' })
    const configureTool = createMcpTools({ client: mcpMainClient, role: 'main' })
      .find(tool => tool.name === 'famlr_configure')!

    const blockedCreate = await configureTool.handler(
      configureTool.schema.parse({
        action: 'upsertSource',
        source: { id: 'gh-probe', title: 'GitHub Probe', kind: 'manual', command: '' },
      }),
    ) as { ok: boolean, approvalRequired: boolean, approvalId: string }
    expect(blockedCreate.ok).toBe(false)
    expect(blockedCreate.approvalRequired).toBe(true)
    expect(blockedCreate.approvalId).toMatch(/^apr-/)

    const duplicateBlocked = await configureTool.handler(
      configureTool.schema.parse({
        action: 'upsertSource',
        source: { id: 'gh-probe', title: 'GitHub Probe', kind: 'manual', command: '' },
      }),
    ) as { approvalId: string }
    expect(duplicateBlocked.approvalId).toBe(blockedCreate.approvalId)

    const outboxPage = await mcpMainClient.rpc<{ items: Array<{ message: { text: string } }> }>({
      method: 'query',
      target: 'outbox',
      limit: 10,
    })
    expect(outboxPage.items.filter(row => row.message.text.includes(blockedCreate.approvalId))).toHaveLength(1)

    await expect(
      configureTool.handler(
        configureTool.schema.parse({
          action: 'upsertSource',
          source: { id: 'gh-probe', kind: 'manual' },
          approvalId: 'apr-bogus',
        }),
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: 'invalidApproval' })

    const confirmedCreate = await configureTool.handler(
      configureTool.schema.parse({
        action: 'confirmApproval',
        approvalId: blockedCreate.approvalId,
        reason: 'Owner approved via chat',
      }),
    ) as { ok: boolean, approved: boolean }
    expect(confirmedCreate.ok).toBe(true)
    expect(confirmedCreate.approved).toBe(true)
    expect(daemon.store.sources.get('gh-probe')).toBeDefined()

    const patched = await configureTool.handler(
      configureTool.schema.parse({
        action: 'patchSourceConfig',
        sourceId: 'gh-probe',
        configPatch: { repo: 'hehanlin1996/famlr', nested: { a: 1, b: 2 } },
        title: 'GitHub Probe Patched',
        enabled: false,
      }),
    ) as { ok: boolean, source: { title: string, enabled: boolean, config: Record<string, unknown> } }
    expect(patched.ok).toBe(true)
    expect(patched.source.title).toBe('GitHub Probe Patched')
    expect(patched.source.enabled).toBe(false)
    expect(patched.source.config.repo).toBe('hehanlin1996/famlr')

    const patchedDeleteKey = await configureTool.handler(
      configureTool.schema.parse({
        action: 'patchSourceConfig',
        sourceId: 'gh-probe',
        configPatch: { nested: null },
      }),
    ) as { source: { config: Record<string, unknown> } }
    expect(patchedDeleteKey.source.config.nested).toBeUndefined()
    expect(patchedDeleteKey.source.config.repo).toBe('hehanlin1996/famlr')

    const blockedDelete = await configureTool.handler(
      configureTool.schema.parse({ action: 'deleteSource', sourceId: 'gh-probe' }),
    ) as { approvalRequired: boolean, approvalId: string }
    expect(blockedDelete.approvalRequired).toBe(true)

    const approvedDelete = await configureTool.handler(
      configureTool.schema.parse({
        action: 'deleteSource',
        sourceId: 'gh-probe',
        approvalId: blockedDelete.approvalId,
      }),
    ) as { deleted: boolean }
    expect(approvedDelete.deleted).toBe(true)
    expect(daemon.store.sources.get('gh-probe')).toBeUndefined()

    const unsubResponse = await configureTool.handler(
      configureTool.schema.parse({ action: 'unsubscribeThread', threadKey: 'thread_nonexistent' }),
    ) as { unsubscribed: boolean }
    expect(unsubResponse.unsubscribed).toBe(false)
  })

  it('handles famlr_handback (handback_to_main and ignore_unrelated), candidate attach reopen, and stale evalId 409', async () => {
    const home = createShortTestTemporaryDirectory('famlr-handback-e2e-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    await initFamlrHome(home, { probeBins: false })

    const host = new RecordingTerminalHost()
    const daemon = new FamlrDaemon({ famlrHome: home, host, evalWindowMs: 5, passIntervalMs: 5000 })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const mainClient = new BusClient(daemon.socketPath, { famlrHome: home, clientOrigin: 'mcp' })
    const mainTools = createMcpTools({ client: mainClient, role: 'main' })
    const decideTool = mainTools.find(tool => tool.name === 'famlr_decide_candidate')!

    const trig1 = await mainClient.submitTrigger({
      id: 'trg_hb_1',
      source: 'local',
      threads: [{ source: 'local', id: 'th-hb' }],
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'Fix auth bug',
    })
    await sleep(15)
    await daemon.runPass()

    const firstPrompt = host.prompts.find(p => p.agentName === 'famlr-main')!
    const evalId1 = /^evalId:\s*(\S+)/m.exec(firstPrompt.text)![1]

    await expect(
      decideTool.handler(
        decideTool.schema.parse({
          evalId: 'eval_stale_mismatch',
          triggerId: trig1.id,
          decision: { kind: 'ignore' },
        }),
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'noActiveCandidate' })

    const accepted = await decideTool.handler(
      decideTool.schema.parse({
        evalId: evalId1,
        triggerId: trig1.id,
        decision: { kind: 'accept', title: 'Auth Bug', scope: 'Fix token refresh', slug: 'auth-bug' },
      }),
    ) as { ticketId: string }
    await daemon.runPass()

    const trig2 = await mainClient.submitTrigger({
      id: 'trg_hb_2',
      source: 'local',
      threads: [{ source: 'local', id: 'th-hb' }],
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'Book flight to Tokyo',
    })
    await daemon.runPass()

    const ticketAfterFollowup = daemon.store.tickets.get(accepted.ticketId)!
    const secondInput = ticketAfterFollowup.inputs.find(item => item.triggerId === trig2.id)!

    const tokens = readAuthTokens(home)
    const executorClient = new BusClient(daemon.socketPath, { token: tokens.executor, clientOrigin: 'mcp' })
    const executorTools = createMcpTools({
      client: executorClient,
      role: 'executor',
      ticketId: accepted.ticketId,
    })
    const handbackTool = executorTools.find(tool => tool.name === 'famlr_handback')!
    const completeTool = executorTools.find(tool => tool.name === 'famlr_complete')!

    const handbackResponse = await handbackTool.handler(
      handbackTool.schema.parse({
        inputId: secondInput.id,
        reason: 'Travel booking is unrelated to auth bug',
        scopeRelation: 'handback_to_main',
      }),
    ) as { handedBack: boolean, triggerId?: string }
    expect(handbackResponse).toEqual({ handedBack: true, triggerId: trig2.id })

    await sleep(15)
    await daemon.runPass()
    expect(host.prompts.some(p => p.agentName === 'famlr-main' && p.text.includes('trg_hb_2'))).toBe(true)

    daemon.engine.followForContext(accepted.ticketId, { source: 'local', id: 'th-hb-noise' })
    const trig4 = await mainClient.submitTrigger({
      id: 'trg_hb_4',
      source: 'local',
      threads: [{ source: 'local', id: 'th-hb-noise' }],
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'More side chatter',
    })
    const noiseInput = daemon.store.tickets.get(accepted.ticketId)!.inputs.find(entry => entry.triggerId === trig4.id)!
    const ignoreUnrelatedResponse = await handbackTool.handler(
      handbackTool.schema.parse({
        inputId: noiseInput.id,
        reason: 'Mute side chatter thread',
        scopeRelation: 'ignore_unrelated',
      }),
    ) as { handedBack: boolean, triggerId?: string }
    expect(ignoreUnrelatedResponse).toEqual({ handedBack: false, triggerId: trig4.id })

    await expect(
      handbackTool.handler(handbackTool.schema.parse({ inputId: 'inp_missing', reason: 'missing' })),
    ).rejects.toMatchObject({ statusCode: 404, code: 'unknownInput' })

    const activeThreads = daemon.store.query.threads({ limit: 20 }).items
    for (const threadEntry of activeThreads) {
      if (threadEntry.context?.includes(accepted.ticketId) === true) {
        daemon.engine.unsubscribe(threadEntry.key)
      }
    }
    await completeTool.handler(completeTool.schema.parse({ outcome: 'ready', summary: 'Auth bug fixed' }))
    expect(daemon.store.tickets.get(accepted.ticketId)?.ended?.reason).toBe('ready')

    const trigReopen = await mainClient.submitTrigger({
      id: 'trg_hb_reopen',
      source: 'local',
      threads: [{ source: 'local', id: 'th-reopen-new' }],
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'Add regression test to auth bug fix',
    })
    await sleep(15)
    await daemon.runPass()
    const reopenPrompt = host.prompts.findLast(p => p.agentName === 'famlr-main' && p.text.includes('trg_hb_reopen'))!
    expect(reopenPrompt.text).toContain(accepted.ticketId)
    const reopenEvalId = /^evalId:\s*(\S+)/m.exec(reopenPrompt.text)![1]

    const attached = await decideTool.handler(
      decideTool.schema.parse({
        evalId: reopenEvalId,
        triggerId: trigReopen.id,
        decision: { kind: 'attach', ticketId: accepted.ticketId, note: 'Reopen for regression test' },
      }),
    ) as Ticket
    expect(attached.id).toBe(accepted.ticketId)
    expect(daemon.store.tickets.get(accepted.ticketId)?.ended).toBeUndefined()
  })

  it('provisions isolated git worktrees from USER.md aliases, keeps git status clean across all 6 drivers, and cleans up only clean worktrees', async () => {
    const home = createShortTestTemporaryDirectory('famlr-worktree-e2e-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    await initFamlrHome(home, { probeBins: false })

    const targetRepo = path.join(home, 'repos', 'demo-service')
    createGitRepo(targetRepo, 'main')
    fs.appendFileSync(
      path.join(home, 'wiki', 'USER.md'),
      `\n- \`demo-service\`: \`${targetRepo}\` (base: \`main\`)\n`,
      'utf8',
    )

    const host = new RecordingTerminalHost()
    const daemon = new FamlrDaemon({ famlrHome: home, host, passIntervalMs: 5000 })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const mainClient = new BusClient(daemon.socketPath, { famlrHome: home, clientOrigin: 'mcp' })
    const dispatchTool = createMcpTools({ client: mainClient, role: 'main' })
      .find(tool => tool.name === 'famlr_dispatch_ticket')!

    const { ticket: cleanCreated } = await dispatchTool.handler(
      dispatchTool.schema.parse({
        title: 'Clean Repo Refactor',
        scope: 'Verify automatic worktree creation and cleanup',
        slug: 'clean-wt',
        repo: 'demo-service',
      }),
    ) as { ok: true, ticket: Ticket }
    await daemon.runPass()

    const cleanPersisted = daemon.store.tickets.get(cleanCreated.id)!
    const cleanWorktreePath = cleanPersisted.assignments[0]?.worktreePath ?? ''
    expect(cleanWorktreePath).toContain(path.join(home, 'worktrees'))
    expect(fs.existsSync(cleanWorktreePath)).toBe(true)
    expect(host.specs.get(`worker-${cleanCreated.id}`)?.cwd).toBe(cleanWorktreePath)

    assertCleanRepoAcrossAllDrivers(home, cleanWorktreePath, targetRepo)

    const tokens = readAuthTokens(home)
    const executorClient = new BusClient(daemon.socketPath, { token: tokens.executor, clientOrigin: 'mcp' })
    const cleanComplete = createMcpTools({
      client: executorClient,
      role: 'executor',
      ticketId: cleanCreated.id,
    }).find(tool => tool.name === 'famlr_complete')!

    await cleanComplete.handler(cleanComplete.schema.parse({ outcome: 'ready', summary: 'Clean worktree done' }))
    await daemon.runPass()
    expect(fs.existsSync(cleanWorktreePath)).toBe(false)

    const { ticket: dirtyCreated } = await dispatchTool.handler(
      dispatchTool.schema.parse({
        title: 'Dirty Repo Draft',
        scope: 'Keep uncommitted changes on close',
        slug: 'dirty-wt',
        repo: targetRepo,
      }),
    ) as { ok: true, ticket: Ticket }
    await daemon.runPass()

    const dirtyWorktreePath = daemon.store.tickets.get(dirtyCreated.id)!.assignments[0]?.worktreePath ?? ''
    expect(fs.existsSync(dirtyWorktreePath)).toBe(true)
    fs.writeFileSync(path.join(dirtyWorktreePath, 'uncommitted.txt'), 'draft WIP\n', 'utf8')

    const dirtyComplete = createMcpTools({
      client: executorClient,
      role: 'executor',
      ticketId: dirtyCreated.id,
    }).find(tool => tool.name === 'famlr_complete')!
    await dirtyComplete.handler(dirtyComplete.schema.parse({ outcome: 'ready', summary: 'Finished with local draft' }))
    await daemon.runPass()
    expect(fs.existsSync(dirtyWorktreePath)).toBe(true)
  })

  it('enforces executor shell read-only sandbox shims, noexec shim fallback, and BusClient token isolation', async () => {
    const home = createShortTestTemporaryDirectory('famlr-sandbox-e2e-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    await initFamlrHome(home, { probeBins: false })

    const hostBin = path.join(home, 'host-bin')
    const larkLog = path.join(home, 'sandbox-lark.jsonl')
    writeContextAndMediaLarkBinary(hostBin, larkLog)

    const host = new RecordingTerminalHost()
    const daemon = new FamlrDaemon({ famlrHome: home, host, passIntervalMs: 5000 })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const fallbackDirectory = resolveExecutorShimDirectory(path.join(home, 'noexec-runtime'), {
      homeDir: home,
      isExecutableDir: () => false,
    })
    expect(fallbackDirectory).toContain(path.join(home, '.cache', 'famlr-exec-shims'))

    const cliMainPath = path.resolve(process.cwd(), 'dist/cli/main.js')
    const { shimBinDir, pathEnv } = installExecutorSandboxShims({
      runtimeDir: path.join(home, 'exec-runtime'),
      homeDir: home,
      famlrInvocation: [process.execPath, cliMainPath],
      basePath: `${hostBin}${path.delimiter}${process.env.PATH ?? ''}`,
    })
    const tokens = readAuthTokens(home)
    const sandboxEnvironment = {
      ...process.env,
      PATH: pathEnv,
      FAMLR_HOME: home,
      FAMLR_SOCKET: daemon.socketPath,
      FAMLR_BUS_TOKEN: tokens.executor,
      FAMLR_ROLE: 'executor',
    }

    const forbiddenReply = spawnSync(
      path.join(shimBinDir, 'lark-cli'),
      ['im', '+messages-reply', '--message-id', 'om_1', '--markdown', 'bypass'],
      { env: sandboxEnvironment, encoding: 'utf8' },
    )
    expect(forbiddenReply.status).toBe(126)
    expect(forbiddenReply.stderr).toContain('[famlr-sandbox] Direct lark-cli write commands are forbidden')

    const allowedRead = spawnSync(
      path.join(shimBinDir, 'lark-cli'),
      ['--profile', 'bot1', 'im', '+messages-mget', '--message-ids', 'om_allowed_1'],
      { env: sandboxEnvironment, encoding: 'utf8' },
    )
    expect(allowedRead.status).toBe(0)
    expect(allowedRead.stdout).toContain('quoted context payload')

    const forbiddenFamlr = spawnSync(
      path.join(shimBinDir, 'famlr'),
      ['--home', home, 'send', 'bypass attempt'],
      { env: sandboxEnvironment, encoding: 'utf8' },
    )
    expect(forbiddenFamlr.status).toBe(126)
    expect(forbiddenFamlr.stderr).toContain('only internal hook-event is permitted')

    const allowedHookResult = await new Promise<{ code: number | null, stderr: string }>((resolve, reject) => {
      let stderr = ''
      const child = spawn(
        path.join(shimBinDir, 'famlr'),
        ['internal', 'hook-event', '--home', home, '--agent', 'worker-t1', '--event', 'stop', '{}'],
        { env: sandboxEnvironment, stdio: ['ignore', 'pipe', 'pipe'] },
      )
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk)
      })
      child.on('error', reject)
      child.on('close', code => resolve({ code, stderr }))
    })
    expect(allowedHookResult).toEqual({ code: 0, stderr: '' })

    const previousRole = process.env.FAMLR_ROLE
    const previousBusToken = process.env.FAMLR_BUS_TOKEN
    process.env.FAMLR_ROLE = 'executor'
    delete process.env.FAMLR_BUS_TOKEN
    cleanups.push(() => {
      if (previousRole === undefined) {
        delete process.env.FAMLR_ROLE
      }
      else {
        process.env.FAMLR_ROLE = previousRole
      }
      if (previousBusToken !== undefined) {
        process.env.FAMLR_BUS_TOKEN = previousBusToken
      }
    })

    const unauthExecutorClient = new BusClient(daemon.socketPath, { famlrHome: home })
    let caughtError: unknown
    try {
      await unauthExecutorClient.rpc({ method: 'daemonStatus' })
    }
    catch (error) {
      caughtError = error
    }
    expect(caughtError).toBeInstanceOf(BusError)
    expect((caughtError as BusError).statusCode).toBe(401)

    const mcpInput = new PassThrough()
    const mcpOutput = new PassThrough()
    const pinnedServer = new McpServer({
      tools: createMcpTools({
        client: new BusClient(daemon.socketPath, { token: tokens.executor, clientOrigin: 'mcp' }),
        role: 'executor',
        ticketId: 'tkt_pinned_real',
      }),
      input: mcpInput,
      output: mcpOutput,
    })
    let rawOut = ''
    mcpOutput.setEncoding('utf8')
    mcpOutput.on('data', (chunk: string) => {
      rawOut += chunk
    })
    pinnedServer.start()
    cleanups.push(() => pinnedServer.close())

    mcpInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'famlr_complete', arguments: { ticketId: 'tkt_spoof', outcome: 'ready', summary: 'spoof' } } })}\n`)
    mcpInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'famlr_handback', arguments: { ticketId: 'tkt_spoof', inputId: 'inp_1', reason: 'spoof' } } })}\n`)
    await waitFor(() => rawOut.includes('"id":2'))
    const responses = rawOut.trim().split('\n').map(line => JSON.parse(line) as { result?: { isError?: boolean } })
    expect(responses[0]?.result?.isError).toBe(true)
    expect(responses[1]?.result?.isError).toBe(true)
  })
})
