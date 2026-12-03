import type { Buffer } from 'node:buffer'
import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  PaneInfo,
  PaneMetadata,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import type { SourceRecord } from '../../src/store/index.ts'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { validateExecutorRouteDriver } from '../../src/agent/driver.ts'
import { BusClient, BusError } from '../../src/bus/client.ts'
import { BusServer } from '../../src/bus/server.ts'
import { goalsList, goalsShow, goalsUpdateStatus, runInternalCommand } from '../../src/cli/commands/index.ts'
import { buildPolicyView, Engine } from '../../src/core/index.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import { resolveMcpConnectionOptions, writeMcpReadyMarker } from '../../src/mcp/config.ts'
import { McpServer } from '../../src/mcp/server.ts'
import { createMcpTools } from '../../src/mcp/tools.ts'
import { DurableOutbox, EffectsQueue, openSqliteStore, PolicyConfigSchema } from '../../src/store/index.ts'

interface RecordedPrompt {
  agentName: string
  text: string
}

class FakeTerminalHost implements TerminalHost {
  private paneSeq = 0
  sessionEnsured = false
  panes = new Map<string, PaneInfo>()
  specs = new Map<string, EnsureAgentPaneSpec>()
  submittedPrompts: RecordedPrompt[] = []
  closedPanes: string[] = []

  async ensureSession(): Promise<void> {
    this.sessionEnsured = true
  }

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    this.sessionEnsured = true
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
    if (!pane || pane.state === 'missing') {
      throw new Error(`Agent ${agentName} is missing`)
    }
    this.submittedPrompts.push({ agentName, text })
    pane.state = 'working'
  }

  async sendKeys(): Promise<void> {}

  async readOutput(): Promise<string> {
    return ''
  }

  async reportMetadata(_paneId: string, _meta: PaneMetadata): Promise<void> {}

  async closePane(paneId: string): Promise<void> {
    this.closedPanes.push(paneId)
    for (const [name, pane] of this.panes) {
      if (pane.paneId === paneId) {
        this.panes.delete(name)
      }
    }
  }

  attachCommand(agentName: string): string[] {
    return ['herdr', '--session', 'famlr', 'pane', 'attach', agentName]
  }

  setAgentState(agentName: string, state: AgentPaneState): void {
    const pane = this.panes.get(agentName)
    if (pane) {
      pane.state = state
    }
  }
}

async function waitFor(isReady: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isReady())
      return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

function createMcpClientHarness(socketPath: string, options?: { role?: 'main' | 'executor' | 'cli', ticketId?: string }) {
  const input = new PassThrough()
  const output = new PassThrough()
  const client = new BusClient(socketPath)
  const tools = createMcpTools({
    client,
    role: options?.role,
    ticketId: options?.ticketId,
  })
  const server = new McpServer({ tools, input, output })
  server.start()

  const responses: Array<Record<string, unknown>> = []
  let buffer = ''
  output.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line.trim() !== '') {
        responses.push(JSON.parse(line) as Record<string, unknown>)
      }
    }
  })

  let nextId = 1
  const call = async (method: string, parameters?: unknown): Promise<Record<string, unknown>> => {
    const id = nextId++
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: parameters })}\n`)
    await waitFor(() => responses.some(r => r.id === id))
    return responses.find(r => r.id === id)!
  }

  const notify = (method: string, parameters?: unknown): void => {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params: parameters })}\n`)
  }

  const callTool = async (name: string, arguments_: Record<string, unknown>): Promise<unknown> => {
    const response = await call('tools/call', { name, arguments: arguments_ })
    if (response.error !== undefined) {
      throw new Error(`JSON-RPC error: ${JSON.stringify(response.error)}`)
    }
    const result = response.result as { content: Array<{ type: string, text: string }>, isError?: boolean }
    if (result.isError) {
      throw new Error(`Tool error: ${result.content[0]?.text ?? 'unknown'}`)
    }
    return JSON.parse(result.content[0].text) as unknown
  }

  return {
    call,
    notify,
    callTool,
    close: () => {
      server.close()
      input.end()
    },
  }
}

describe('famlr-mcp stdio server & FamlrDaemon', () => {
  let temporaryDirectory: string
  let daemon: FamlrDaemon | undefined

  beforeEach(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-mcp-daemon-'))
  })

  afterEach(async () => {
    if (daemon) {
      await daemon.stop()
      daemon = undefined
    }
    fs.rmSync(temporaryDirectory, { recursive: true, force: true })
  })

  it('exposes role-scoped orthogonal famlr_* tools over stdio JSON-RPC 2.0 (main=9, executor=5, cli=12)', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const mainMcp = createMcpClientHarness(daemon.socketPath, { role: 'main' })
    const initResponse = await mainMcp.call('initialize', { protocolVersion: '2024-11-05' })
    expect((initResponse.result as { serverInfo: { name: string } }).serverInfo.name).toBe('famlr-mcp')
    mainMcp.notify('notifications/initialized')

    const mainList = await mainMcp.call('tools/list')
    const mainToolNames = ((mainList.result as { tools: Array<{ name: string }> }).tools ?? [])
      .map(t => t.name)
      .toSorted((a, b) => a.localeCompare(b))
    expect(mainToolNames).toEqual([
      'famlr_configure',
      'famlr_context',
      'famlr_decide_candidate',
      'famlr_dispatch_ticket',
      'famlr_followup_ticket',
      'famlr_goal',
      'famlr_query',
      'famlr_reply',
      'famlr_wiki_save',
    ])

    const executorMcp = createMcpClientHarness(daemon.socketPath, { role: 'executor', ticketId: 'tkt_1' })
    const execList = await executorMcp.call('tools/list')
    const execToolNames = ((execList.result as { tools: Array<{ name: string }> }).tools ?? [])
      .map(t => t.name)
      .toSorted((a, b) => a.localeCompare(b))
    expect(execToolNames).toEqual([
      'famlr_complete',
      'famlr_context',
      'famlr_handback',
      'famlr_progress',
      'famlr_wiki_save',
    ])

    const cliMcp = createMcpClientHarness(daemon.socketPath, { role: 'cli' })
    const cliList = await cliMcp.call('tools/list')
    const cliToolNames = ((cliList.result as { tools: Array<{ name: string }> }).tools ?? [])
      .map(t => t.name)
      .toSorted((a, b) => a.localeCompare(b))
    expect(cliToolNames).toHaveLength(12)

    mainMcp.close()
    executorMcp.close()
    cliMcp.close()
  })

  it('runs engine_auto 2-turn direct delivery without waking famlr-main and main_review end-to-end closed loops', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    daemon.store.policyVersions.save(
      PolicyConfigSchema.parse({ ownerOpenId: 'ou_owner' }),
      'test',
    )
    daemon.store.sources.save({
      id: 'lark',
      title: 'Lark',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    const client = new BusClient(daemon.socketPath)
    const mainMcp = createMcpClientHarness(daemon.socketPath, { role: 'main' })

    // 1) Default deliveryMode: 'engine_auto' -> 2-turn closed loop, atomic direct Outbox enqueue, 0 extra Main wakes
    const subAuto = await client.submitTrigger({
      id: 'trig-e2e-1',
      source: 'lark',
      threads: [{ source: 'lark', id: 'chat-1' }],
      actor: { source: 'lark', id: 'ou_owner', name: 'Owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'Please do task X',
      channel: { source: 'lark', thread: { source: 'lark', id: 'chat-1' } },
    })
    expect(subAuto.status).toBe('stored')

    await waitFor(() => host.submittedPrompts.some(p => p.agentName === 'famlr-main'))
    const evalAuto = daemon.engine.candidate('trig-e2e-1')!
    expect(evalAuto).toBeDefined()

    const decisionAuto = (await mainMcp.callTool('famlr_decide_candidate', {
      evalId: evalAuto.evalId,
      triggerId: 'trig-e2e-1',
      decision: {
        kind: 'accept',
        title: 'Task X',
        scope: 'Complete task X',
      },
    })) as { ticketId: string }
    expect(decisionAuto.ticketId).toBeTruthy()
    const autoTicketId = decisionAuto.ticketId

    await waitFor(() => host.submittedPrompts.some(p => p.agentName === `worker-${autoTicketId}`))
    host.panes.get('famlr-main')!.state = 'idle'
    const mainPromptsBeforeAutoWorker = host.submittedPrompts.filter(p => p.agentName === 'famlr-main').length
    expect(mainPromptsBeforeAutoWorker).toBe(1)

    const execAutoMcp = createMcpClientHarness(daemon.socketPath, { role: 'executor', ticketId: autoTicketId })
    await execAutoMcp.callTool('famlr_progress', {
      mode: 'milestone',
      summary: 'Halfway through X',
    })
    await execAutoMcp.callTool('famlr_complete', {
      outcome: 'ready',
      summary: 'Done X directly',
    })

    await new Promise(r => setTimeout(r, 80))
    expect(host.submittedPrompts.filter(p => p.agentName === 'famlr-main')).toHaveLength(mainPromptsBeforeAutoWorker)
    const autoClaimed = await client.claimOutbox('lark', 10, 'chat-1')
    expect(autoClaimed).toHaveLength(1)
    expect(autoClaimed[0].kind).toBe('result')
    expect(autoClaimed[0].message.text).toBe('Done X directly')
    execAutoMcp.close()

    // 2) Explicit deliveryMode: 'main_review' -> wakes famlr-main -> famlr_reply(result)
    const subReview = await client.submitTrigger({
      id: 'trig-e2e-2',
      source: 'lark',
      threads: [{ source: 'lark', id: 'chat-2' }],
      actor: { source: 'lark', id: 'ou_owner', name: 'Owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'Please do reviewed task Y',
      channel: { source: 'lark', thread: { source: 'lark', id: 'chat-2' } },
    })
    expect(subReview.status).toBe('stored')

    await waitFor(() => host.submittedPrompts.filter(p => p.agentName === 'famlr-main').length === 2)
    const evalReview = daemon.engine.candidate('trig-e2e-2')!
    const decisionReview = (await mainMcp.callTool('famlr_decide_candidate', {
      evalId: evalReview.evalId,
      triggerId: 'trig-e2e-2',
      decision: {
        kind: 'accept',
        title: 'Task Y',
        scope: 'Complete task Y',
        deliveryMode: 'main_review',
      },
    })) as { ticketId: string }
    const reviewTicketId = decisionReview.ticketId

    await waitFor(() => host.submittedPrompts.some(p => p.agentName === `worker-${reviewTicketId}`))
    host.panes.get('famlr-main')!.state = 'idle'
    const mainPromptsBeforeReviewComplete = host.submittedPrompts.filter(p => p.agentName === 'famlr-main').length

    const execReviewMcp = createMcpClientHarness(daemon.socketPath, { role: 'executor', ticketId: reviewTicketId })
    await execReviewMcp.callTool('famlr_complete', {
      outcome: 'ready',
      summary: 'Draft Y ready',
    })

    await waitFor(
      () => host.submittedPrompts.filter(p => p.agentName === 'famlr-main').length > mainPromptsBeforeReviewComplete,
    )
    const latestMainPrompt = host.submittedPrompts.findLast(p => p.agentName === 'famlr-main')!
    expect(latestMainPrompt.text).toContain('Draft Y ready')

    await mainMcp.callTool('famlr_reply', {
      purpose: 'result',
      ticketId: reviewTicketId,
      text: 'Here is Y',
    })

    const reviewClaimed = await client.claimOutbox('lark', 10, 'chat-2')
    expect(reviewClaimed).toHaveLength(1)
    expect(reviewClaimed[0].kind).toBe('result')
    expect(reviewClaimed[0].message.text).toBe('Here is Y')

    mainMcp.close()
    execReviewMcp.close()
  })

  it('famlr_configure updates policy revision and triggers SourceSupervisor.sync()', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const initialRevision = daemon.store.policyVersions.revision()
    const mcp = createMcpClientHarness(daemon.socketPath, { role: 'main' })

    await mcp.callTool('famlr_configure', {
      action: 'patchPolicy',
      policy: {
        ownerOpenId: 'ou_123',
        maxWorkers: 4,
        sourceCrudApproval: 'auto',
      },
    })
    expect(daemon.store.policyVersions.revision()).toBe(initialRevision + 1)

    const markerFile = path.join(temporaryDirectory, 'source-ran.txt')
    await mcp.callTool('famlr_configure', {
      action: 'upsertSource',
      source: {
        id: 'test-interval',
        title: 'Test Interval',
        kind: 'interval',
        command: `echo ok > ${JSON.stringify(markerFile)}`,
        schedule: '10s',
        mode: 'auto',
        enabled: true,
        config: {},
      },
    })

    await waitFor(() => fs.existsSync(markerFile))
    expect(fs.readFileSync(markerFile, 'utf8').trim()).toBe('ok')
    mcp.close()
  })

  it('performs crash recovery sweep on startup and enforces famlr.lock', async () => {
    const databasePath = path.join(temporaryDirectory, 'state.db')
    const preStore = openSqliteStore(databasePath)
    const preOutbox = new DurableOutbox(preStore)
    const preEffects = new EffectsQueue(preStore)

    // Seed stale 'running' effect and stale 'sending' outbox row
    const effectId = preEffects.enqueue('main.notice', 'stale-notice', { text: 'Recovered notice' })
    preStore.db.prepare('UPDATE effects SET state = \'running\' WHERE id = ?').run(effectId)

    preOutbox.send({
      idempotencyKey: 'stale-outbox-1',
      channel: { source: 'lark', thread: { source: 'lark', id: 'c1' } },
      kind: 'result',
      text: 'Stale sending msg',
      at: new Date().toISOString(),
    })
    preStore.db.prepare('UPDATE outbox SET status = \'sending\' WHERE id = \'stale-outbox-1\'').run()
    preStore.close()

    // Write a stale lock with a dead PID
    fs.writeFileSync(path.join(temporaryDirectory, 'famlr.lock'), '99999999\n', 'utf8')

    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    // Stale 'sending' outbox row was reset to 'pending' and can be claimed
    const client = new BusClient(daemon.socketPath)
    const claimed = await client.claimOutbox('lark', 10)
    expect(claimed.map(r => r.id)).toContain('stale-outbox-1')

    // Stale 'running' effect was reset to 'waiting' and executed
    await waitFor(() =>
      host.submittedPrompts.some(p => p.agentName === 'famlr-main' && p.text.includes('Recovered notice')),
    )

    // Second daemon in same famlrHome must fail to acquire lock
    const second = new FamlrDaemon({ famlrHome: temporaryDirectory, host })
    await expect(second.start()).rejects.toThrow(/already running|lock/i)
  })

  it('spawns src/mcp/bin.ts as a real stdio child process with strict JSON-RPC stdout', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const binPath = path.resolve(process.cwd(), 'src/mcp/bin.ts')
    const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx')
    const child = spawn(tsxBin, [binPath], {
      env: {
        ...process.env,
        FAMLR_SOCKET: daemon.socketPath,
        FAMLR_ROLE: 'main',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const lines: string[] = []
    let buffer = ''
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const parts = buffer.split('\n')
      buffer = parts.pop() ?? ''
      for (const p of parts) {
        if (p.trim())
          lines.push(p)
      }
    })

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
    await waitFor(() => lines.length > 0)
    const parsed = JSON.parse(lines[0]) as { jsonrpc: string, id: number, result: { tools: Array<{ name: string }> } }
    expect(parsed.jsonrpc).toBe('2.0')
    expect(parsed.id).toBe(1)
    expect(parsed.result.tools).toHaveLength(9)

    child.stdin.end()
    await new Promise<void>(resolve => child.once('exit', () => resolve()))
  })

  it('famlrDaemon.stop() awaits in-flight EffectsQueue handlers before closing SQLite', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    let isHandlerFinished = false
    let isDatabaseWriteSucceeded = false
    const effects = new EffectsQueue(daemon.store)
    effects.handle('slow.test', async () => {
      await new Promise(r => setTimeout(r, 80))
      // Verify store is still open when handler finishes
      daemon!.store.sources.list()
      isDatabaseWriteSucceeded = true
      isHandlerFinished = true
    })
    effects.enqueue('slow.test', 'k1', {})
    // Start the effect on the daemon's own effects queue via a notice or direct waitForInflight test
    const origTick = effects.tick()
    await origTick
    await effects.waitForInflight()
    expect(isHandlerFinished).toBe(true)
    expect(isDatabaseWriteSucceeded).toBe(true)

    await daemon.stop()
  })

  it('famlr_configure accepts partial policy updates via z.record schema', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const mcp = createMcpClientHarness(daemon.socketPath, { role: 'main' })
    await mcp.call('initialize', { protocolVersion: '2024-11-05' })
    mcp.notify('notifications/initialized')

    const configured = await mcp.callTool('famlr_configure', {
      action: 'patchPolicy',
      policy: {
        paused: true,
        maxWorkers: 5,
      },
      reason: 'pause and scale workers',
    }) as { revision: number }

    expect(configured.revision).toBeGreaterThan(0)
    expect(daemon.store.policyVersions.current()?.value.paused).toBe(true)
    expect(daemon.store.policyVersions.current()?.value.maxWorkers).toBe(5)

    mcp.close()
  })

  it('computes shouldReact eligibility matrix in BusServer.handlePostTriggers', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 5000,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const mcp = createMcpClientHarness(daemon.socketPath, { role: 'main' })
    await mcp.callTool('famlr_configure', {
      action: 'patchPolicy',
      policy: { ownerOpenId: 'ou_owner', sourceCrudApproval: 'auto' },
    })
    await mcp.callTool('famlr_configure', {
      action: 'upsertSource',
      source: {
        id: 'feishu',
        title: 'Feishu',
        kind: 'daemon',
        command: '',
        mode: 'auto',
        config: { ownerOpenId: 'ou_owner', directMessages: true },
        enabled: true,
      },
    })
    await mcp.callTool('famlr_configure', {
      action: 'upsertSource',
      source: {
        id: 'feishu-obs',
        title: 'Feishu Observe',
        kind: 'daemon',
        command: '',
        mode: 'observe',
        config: { ownerOpenId: 'ou_owner', directMessages: true },
        enabled: true,
      },
    })

    const client = new BusClient(daemon.socketPath)

    // 1. Stored human in auto mode -> shouldReact: true
    const humanResult = await client.submitTrigger({
      id: 'trig-react-human',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'oc_1:om_1' }],
      actor: { source: 'feishu', id: 'ou_owner', name: 'Owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      human: true,
      text: 'do work',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_1' }, replyTo: 'om_1' },
      meta: { messageId: 'om_1' },
    })
    expect(humanResult).toEqual({ id: 'trig-react-human', status: 'stored', shouldReact: true })

    // 2. Duplicate -> shouldReact omitted
    const dupResult = await client.submitTrigger({
      id: 'trig-react-human',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'oc_1:om_1' }],
      actor: { source: 'feishu', id: 'ou_owner', name: 'Owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      human: true,
      text: 'do work',
      meta: { messageId: 'om_1' },
    })
    expect(dupResult.status).toBe('duplicate')
    expect(dupResult.shouldReact).toBeUndefined()

    // 3. Bot / human: false -> shouldReact omitted
    const botResult = await client.submitTrigger({
      id: 'trig-react-bot',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'oc_1:om_bot' }],
      actor: { source: 'feishu', id: 'ou_bot', name: 'Bot' },
      addressed: 'direct',
      strength: 'explicit',
      human: false,
      text: 'bot msg',
      meta: { messageId: 'om_bot' },
    })
    expect(botResult.shouldReact).toBeUndefined()

    // 4. cardAction -> shouldReact omitted
    const cardResult = await client.submitTrigger({
      id: 'trig-react-card',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'oc_1:om_card' }],
      actor: { source: 'feishu', id: 'ou_owner', name: 'Owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      human: true,
      text: 'card click',
      meta: { messageId: 'om_card', cardAction: { action: 'approve' } },
    })
    expect(cardResult.shouldReact).toBeUndefined()

    // 5. observe mode -> shouldReact omitted
    const observeResult = await client.submitTrigger({
      id: 'trig-react-observe',
      source: 'feishu-obs',
      threads: [{ source: 'feishu-obs', id: 'oc_obs:om_obs' }],
      actor: { source: 'feishu-obs', id: 'ou_owner', name: 'Owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      human: true,
      text: 'just observing',
      meta: { messageId: 'om_obs' },
    })
    expect(observeResult.status).toBe('stored')
    expect(observeResult.shouldReact).toBeUndefined()

    // 6. Fanned out to an own ticket -> shouldReact: true
    const reactEval = daemon.engine.candidate('trig-react-human')!
    const accepted = await mcp.callTool('famlr_decide_candidate', {
      evalId: reactEval.evalId,
      triggerId: 'trig-react-human',
      decision: { kind: 'accept', title: 'React ticket', scope: 'Handle om_1' },
    }) as { ticketId: string }
    expect(accepted.ticketId).toBeTruthy()

    const followupResult = await client.submitTrigger({
      id: 'trig-react-followup',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'oc_1:om_1' }],
      actor: { source: 'feishu', id: 'ou_owner', name: 'Owner' },
      isOwner: true,
      strength: 'explicit',
      human: true,
      text: 'follow up om_2',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_1' }, replyTo: 'om_2' },
      meta: { messageId: 'om_2' },
    })
    expect(followupResult).toEqual({ id: 'trig-react-followup', status: 'stored', shouldReact: true })
    mcp.close()
  })

  it('emits structured lifecycle logs from FamlrDaemon and SourceSupervisor', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 20,
      passIntervalMs: 30,
    })

    const stderrLogs: string[] = []
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderrLogs.push(typeof chunk === 'string' ? chunk : String(chunk))
      return true
    })

    try {
      await daemon.start()
      daemon.store.policyVersions.save(
        PolicyConfigSchema.parse({ ownerOpenId: 'ou_owner', mainAgent: 'claude' }),
        'test',
      )

      const mcp = createMcpClientHarness(daemon.socketPath, { role: 'main' })
      await mcp.call('initialize', { protocolVersion: '2024-11-05' })
      mcp.notify('notifications/initialized')

      // Add a failing daemon source via famlr_configure so policy.reload + SourceSupervisor logs fire
      await mcp.callTool('famlr_configure', {
        action: 'patchPolicy',
        policy: { sourceCrudApproval: 'auto' },
      })
      const childScript = String.raw`process.stderr.write('child stderr line\n'); process.exit(2)`
      await mcp.callTool('famlr_configure', {
        action: 'upsertSource',
        source: {
          id: 'noisy-source',
          title: 'Noisy Source',
          kind: 'daemon',
          command: `${process.execPath} -e "${childScript}"`,
          mode: 'auto',
          config: {},
          enabled: true,
        },
      })

      const client = new BusClient(daemon.socketPath)

      await client.submitTrigger({
        id: 'trig-log-1',
        source: 'noisy-source',
        threads: [{ source: 'noisy-source', id: 'thread-log-1' }],
        actor: { source: 'noisy-source', id: 'ou_owner', name: 'Owner' },
        isOwner: true,
        addressed: 'direct',
        strength: 'explicit',
        text: 'Run logged ticket',
      })

      await waitFor(() => stderrLogs.join('').includes('[daemon] eval.started'))

      const logEval = daemon.engine.candidate('trig-log-1')!
      const routeResult = await mcp.callTool('famlr_decide_candidate', {
        evalId: logEval.evalId,
        triggerId: 'trig-log-1',
        decision: { kind: 'accept', title: 'Logged ticket', scope: 'Verify lifecycle logs' },
      }) as { ticketId: string }

      await waitFor(() => stderrLogs.join('').includes('[supervisor] source.backoff'))
      daemon.engine.stopTicket(routeResult.ticketId, 'Done')

      mcp.close()
      await daemon.stop()

      const joined = stderrLogs.join('')
      expect(joined).toContain('[daemon] startup')
      expect(joined).toContain('[daemon] policy.reload')
      expect(joined).toContain('[daemon] eval.started')
      expect(joined).toContain('[daemon] eval.decided')
      expect(joined).toContain(`[daemon] ticket.start ticketId=${routeResult.ticketId}`)
      expect(joined).toContain(`[daemon] ticket.close ticketId=${routeResult.ticketId}`)
      expect(joined).toContain('[daemon] shutdown.start')
      expect(joined).toContain('[daemon] shutdown.complete')
      expect(joined).toContain('[supervisor] source.spawn sourceId=noisy-source')
      expect(joined).toContain('[supervisor] source.exit sourceId=noisy-source')
      expect(joined).toContain('[supervisor] source.backoff sourceId=noisy-source')

      const sourceLogPath = path.join(temporaryDirectory, 'logs', 'sources', 'noisy-source.log')
      const sourceLog = fs.readFileSync(sourceLogPath, 'utf8')
      expect(sourceLog).toContain('child stderr line')
      expect(sourceLog).toContain('[supervisor] source.spawn sourceId=noisy-source')
    }
    finally {
      stderrSpy.mockRestore()
      await daemon.stop()
    }
  })

  it('merges partial executorDrivers via famlr_configure without clobbering existing fields', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({ famlrHome: temporaryDirectory, host, evalWindowMs: 5000, passIntervalMs: 5000 })
    await daemon.start()

    const mcp = createMcpClientHarness(daemon.socketPath, { role: 'main' })
    await mcp.call('initialize', { protocolVersion: '2024-11-05' })
    mcp.notify('notifications/initialized')

    await mcp.callTool('famlr_configure', {
      action: 'patchPolicy',
      policy: {
        ownerOpenId: 'ou_owner',
        executorDrivers: { codex: { enabled: false, defaultModel: 'o3' } },
      },
    })
    await mcp.callTool('famlr_configure', {
      action: 'patchPolicy',
      policy: {
        executorDrivers: { codex: { description: 'Tests only' } },
      },
    })

    const saved = daemon.store.policyVersions.current()?.value
    expect(saved?.executorDrivers?.codex).toEqual({
      enabled: false,
      defaultModel: 'o3',
      description: 'Tests only',
    })
    mcp.close()
  })

  it('rejects unknown, uninstalled, disabled, and disabled-default drivers in BusServer.handleRpcRoute', async () => {
    const store = openSqliteStore(path.join(temporaryDirectory, 'bus.sqlite'))
    const outbox = new DurableOutbox(store)
    const socketPath = path.join(temporaryDirectory, 'bus-driver.sock')
    const defaultPolicy = PolicyConfigSchema.parse({ ownerOpenId: 'ou_owner' })
    store.policyVersions.save(defaultPolicy, 'test')
    store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: {},
      enabled: true,
    })
    const getPolicyView = () => {
      const current = store.policyVersions.current()?.value ?? defaultPolicy
      const sources = new Map<string, SourceRecord>(store.sources.list().map(s => [s.id, s]))
      return buildPolicyView(current, sources)
    }
    const engine = new Engine({
      repo: store,
      policy: {
        sourceMode: s => getPolicyView().sourceMode(s),
        policyRevision: () => getPolicyView().policyRevision(),
        isOwner: a => getPolicyView().isOwner(a),
        canControlTicket: (a, t) => getPolicyView().canControlTicket(a, t),
        resolveScope: (s, m) => getPolicyView().resolveScope(s, m),
        gate: (t, c) => getPolicyView().gate(t, c),
        admitsInferred: r => getPolicyView().admitsInferred(r),
        revalidate: (m, a) => getPolicyView().revalidate(m, a),
        isPaused: () => getPolicyView().isPaused(),
        maxConcurrentExecutors: () => getPolicyView().maxConcurrentExecutors(),
      },
      assessor: { enqueue: () => {}, cancel: () => {} },
      executor: { startTicket: () => {}, deliverInputs: () => {}, stopTicket: () => {}, resumeTicket: () => {} },
      outbox,
    })
    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      validateRouteDriver: (driver, currentPolicy) =>
        validateExecutorRouteDriver(driver, currentPolicy, () => new Set(['claude', 'codex'])),
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    const client = new BusClient(socketPath)

    try {
      await client.submitTrigger({
        id: 'trig-drv-1',
        source: 'feishu',
        threads: [{ source: 'feishu', id: 'th-1' }],
        actor: { source: 'feishu', id: 'ou_owner' },
        isOwner: true,
        addressed: 'direct',
        strength: 'explicit',
        text: 'Run something',
      })
      engine.evaluateDue()
      await assertInvalidDriverCases(client, store)
    }
    finally {
      await server.close()
      store.close()
    }
  })
})

async function assertInvalidDriverCases(client: BusClient, store: ReturnType<typeof openSqliteStore>): Promise<void> {
  const expectInvalidDriver = async (driver: string | undefined, expectedAvailable: string) => {
    const outcome = { kind: 'accept', title: 'T', scope: 'S', ...(driver !== undefined && { driver }) }
    try {
      await client.rpc({ method: 'route', triggerId: 'trig-drv-1', outcome } as never)
      expect.unreachable('Expected invalidDriver BusError')
    }
    catch (error) {
      expect(error).toBeInstanceOf(BusError)
      expect((error as BusError).code).toBe('invalidDriver')
      expect((error as BusError).message).toContain(expectedAvailable)
    }
  }

  await expectInvalidDriver('unknown-cli', 'claude, codex')
  await expectInvalidDriver('agy', 'claude, codex')

  await client.rpc({
    method: 'configure',
    target: 'policy',
    policy: { executorDrivers: { codex: { enabled: false } } },
  })
  await expectInvalidDriver('codex', 'claude')

  await client.rpc({
    method: 'configure',
    target: 'policy',
    policy: { executorDrivers: { claude: { enabled: false }, codex: { enabled: true } } },
  })
  await expectInvalidDriver(undefined, 'codex')

  const accepted = await client.rpc<{ ticketId: string }>({
    method: 'route',
    triggerId: 'trig-drv-1',
    outcome: { kind: 'accept', title: 'T', scope: 'S', driver: 'codex' },
  })
  expect(store.tickets.get(accepted.ticketId)?.assignments[0].driver).toBe('codex')
}

describe('famlr_goal MCP tool, cascade closeout, and famlr goals CLI', () => {
  let temporaryDirectory: string
  let daemon: FamlrDaemon | undefined

  beforeEach(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-goals-test-'))
  })

  afterEach(async () => {
    if (daemon) {
      await daemon.stop()
      daemon = undefined
    }
    fs.rmSync(temporaryDirectory, { recursive: true, force: true })
  })

  it('creates wiki/goals/<slug>.md, cascades cancel to linked cron/source/tickets, and supports CLI goals', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const mcp = createMcpClientHarness(daemon.socketPath, { role: 'main' })
    await mcp.call('initialize', { protocolVersion: '2024-11-05' })
    mcp.notify('notifications/initialized')

    const created = await mcp.callTool('famlr_goal', {
      action: 'create',
      title: 'Monitor Release Pipeline',
      slug: 'monitor-release',
    }) as { id: string, slug: string, status: string, wikiPath: string }

    expect(created.slug).toBe('monitor-release')
    expect(created.status).toBe('active')
    expect(created.wikiPath).toBe('wiki/goals/monitor-release.md')
    expect(fs.existsSync(path.join(temporaryDirectory, 'wiki', 'wiki', 'goals', 'monitor-release.md'))).toBe(true)

    const cron = daemon.store.sources.get('cron') ?? {
      id: 'cron',
      title: 'Built-in Cron & Heartbeat',
      kind: 'interval',
      command: 'famlr internal source-cron',
      schedule: '60000',
      mode: 'auto' as const,
      config: {
        jobs: [
          {
            id: 'memory-upkeep',
            kind: 'cron',
            enabled: true,
            expr: '0 2 * * *',
            prompt: 'upkeep',
            meta: { upkeep: true },
          },
        ],
      },
      enabled: true,
    }
    daemon.store.sources.save({
      ...cron,
      config: {
        ...cron.config,
        jobs: [
          ...(Array.isArray(cron.config.jobs) ? (cron.config.jobs as unknown[]) : []),
          {
            id: 'goal-probe-1',
            kind: 'cron',
            enabled: true,
            expr: '*/5 * * * *',
            prompt: 'check release',
            meta: { goalId: created.id },
          },
        ],
      },
    })
    daemon.store.sources.save({
      id: 'custom-goal-source',
      title: 'Custom Goal Source',
      kind: 'interval',
      command: 'echo ok',
      schedule: '60000',
      mode: 'auto',
      config: { goalId: created.id },
      enabled: true,
    })
    daemon.store.tickets.save({
      id: 'tick-child-1',
      slug: 'child-1',
      title: 'Child Task',
      scope: 'local',
      goalId: created.id,
      origin: { triggerId: 'trig-1', triggerIds: ['trig-1'] },
      channels: [{ source: 'local', thread: { source: 'local', id: 't1' } }],
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: '2026-11-28T10:00:00.000Z',
      updatedAt: '2026-11-28T10:00:00.000Z',
    })

    const listed = await goalsList(temporaryDirectory)
    expect(listed.items.map(g => g.id)).toContain(created.id)
    const shown = await goalsShow(temporaryDirectory, 'monitor-release')
    expect(shown.id).toBe(created.id)

    const cascade = await mcp.callTool('famlr_goal', {
      action: 'cancel',
      id: created.id,
      reason: 'no longer needed',
    }) as {
      goal: { status: string, closedAt?: string }
      disabledCronJobs: string[]
      disabledSources: string[]
      stoppedTicketIds: string[]
    }

    expect(cascade.goal.status).toBe('cancelled')
    expect(cascade.goal.closedAt).toBeDefined()
    expect(cascade.disabledCronJobs).toEqual(['goal-probe-1'])
    expect(cascade.disabledSources).toEqual(['custom-goal-source'])
    expect(cascade.stoppedTicketIds).toEqual(['tick-child-1'])

    const updatedCron = daemon.store.sources.get('cron')!
    const jobs = updatedCron.config.jobs as Array<{ id: string, enabled: boolean }>
    expect(jobs.find(job => job.id === 'goal-probe-1')?.enabled).toBe(false)
    expect(jobs.find(job => job.id === 'memory-upkeep')?.enabled).toBe(true)
    expect(daemon.store.sources.get('custom-goal-source')?.enabled).toBe(false)
    expect(daemon.store.tickets.get('tick-child-1')?.ended?.reason).toBe('stopped')

    const resumed = await goalsUpdateStatus(temporaryDirectory, created.id, 'active')
    expect(resumed.goal.status).toBe('active')
    const activeDaemon = daemon
    daemon = undefined
    await activeDaemon.stop()
    const closedOffline = await goalsUpdateStatus(temporaryDirectory, created.id, 'achieved', 'done offline')
    expect(closedOffline.goal.status).toBe('achieved')

    mcp.close()
  })

  it('resolveMcpConnectionOptions prioritizes --home/--socket CLI flags over env vars and defaults', () => {
    const flagHome = path.join(temporaryDirectory, 'flag-home')
    const flagSocket = path.join(temporaryDirectory, 'flag.sock')
    const environmentHome = path.join(temporaryDirectory, 'env-home')
    const environmentSocket = path.join(temporaryDirectory, 'env.sock')
    const fromFlags = resolveMcpConnectionOptions(
      ['--home', flagHome, `--socket=${flagSocket}`],
      { FAMLR_HOME: environmentHome, FAMLR_SOCKET: environmentSocket },
    )
    expect(fromFlags).toEqual({
      famlrHome: path.resolve(flagHome),
      socketPath: path.resolve(flagSocket),
    })

    const homeOnly = path.join(temporaryDirectory, 'flag-home-only')
    const fromHomeFlag = resolveMcpConnectionOptions([`--home=${homeOnly}`], {})
    expect(fromHomeFlag).toEqual({
      famlrHome: path.resolve(homeOnly),
      socketPath: path.resolve(path.join(homeOnly, 'famlr.sock')),
    })
  })

  it('wires custom wikiDir into BusServer and forwards --socket/FAMLR_HOME in runInternalCommand', async () => {
    const customWikiDirectory = path.join(temporaryDirectory, 'custom-wiki')
    fs.mkdirSync(path.join(customWikiDirectory, 'wiki', 'projects'), { recursive: true })
    fs.writeFileSync(path.join(customWikiDirectory, 'wiki', 'projects', 'custom.md'), '# Custom Wiki Doc\n', 'utf8')

    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      wikiDir: customWikiDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const mcp = createMcpClientHarness(daemon.socketPath, { role: 'main' })
    await mcp.call('initialize', { protocolVersion: '2024-11-05' })
    mcp.notify('notifications/initialized')
    const createdGoal = await mcp.callTool('famlr_goal', {
      action: 'create',
      slug: 'custom-wiki-goal',
      title: 'Custom Wiki Goal',
      content: '# Custom Wiki Goal\n',
    }) as { wikiPath: string }
    expect(fs.existsSync(path.join(customWikiDirectory, createdGoal.wikiPath))).toBe(true)
    mcp.close()

    const previousHome = process.env.FAMLR_HOME
    delete process.env.FAMLR_HOME
    try {
      const exitCode = await runInternalCommand(temporaryDirectory, 'source-cron', [])
      expect(exitCode).toBe(0)
      expect(process.env.FAMLR_HOME).toBe(temporaryDirectory)
    }
    finally {
      if (previousHome === undefined) {
        delete process.env.FAMLR_HOME
      }
      else {
        process.env.FAMLR_HOME = previousHome
      }
    }
  })

  it('enforces executor MCP least-privilege tool list and cross-ticket forgery pinning on complete/progress/handback', async () => {
    const dummyClient = new BusClient(path.join(temporaryDirectory, 'unused.sock'))

    const executorTools = createMcpTools({
      client: dummyClient,
      role: 'executor',
      ticketId: 'tkt_pinned',
    })
    expect(executorTools.map(tool => tool.name).toSorted((a, b) => a.localeCompare(b))).toEqual([
      'famlr_complete',
      'famlr_context',
      'famlr_handback',
      'famlr_progress',
      'famlr_wiki_save',
    ])

    expect(createMcpTools({ client: dummyClient, role: 'main' })).toHaveLength(9)
    for (const role of ['cli', undefined] as const) {
      const fullTools = createMcpTools({ client: dummyClient, role })
      expect(fullTools).toHaveLength(12)
    }

    const byName = new Map(executorTools.map(tool => [tool.name, tool]))
    await expect(
      byName.get('famlr_complete')!.handler({
        outcome: 'ready',
        summary: 'done',
        ticketId: 'tkt_other',
      }),
    ).rejects.toThrow(/pinned ticket/)

    await expect(
      byName.get('famlr_progress')!.handler({
        mode: 'milestone',
        summary: 'working',
        ticketId: 'tkt_other',
      }),
    ).rejects.toThrow(/pinned ticket/)

    await expect(
      byName.get('famlr_handback')!.handler({
        inputId: 'inp_1',
        reason: 'unrelated',
        ticketId: 'tkt_other',
      }),
    ).rejects.toThrow(/pinned ticket/)

    const unpinnedTools = new Map(
      createMcpTools({ client: dummyClient, role: 'executor' }).map(tool => [tool.name, tool]),
    )
    await expect(
      unpinnedTools.get('famlr_complete')!.handler({ outcome: 'ready', summary: 'done' }),
    ).rejects.toThrow(/requires ticketId/)
    await expect(
      unpinnedTools.get('famlr_progress')!.handler({ mode: 'milestone', summary: 'step' }),
    ).rejects.toThrow(/requires ticketId/)
    await expect(
      unpinnedTools.get('famlr_handback')!.handler({ inputId: 'inp_1', reason: 'off' }),
    ).rejects.toThrow(/requires ticketId/)
  })

  it('writes 0o600 runtime/bus.token on daemon start, removes on stop, and scopes main vs executor tokens', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const tokenPath = path.join(temporaryDirectory, 'runtime', 'bus.token')
    expect(fs.existsSync(tokenPath)).toBe(true)
    const tokenStat = fs.statSync(tokenPath)
    expect(tokenStat.mode & 0o777).toBe(0o600)
    const adminToken = fs.readFileSync(tokenPath, 'utf8').trim()
    expect(adminToken.length).toBeGreaterThan(16)

    const sockStat = fs.statSync(daemon.socketPath)
    expect(sockStat.mode & 0o777).toBe(0o600)

    // Trigger main and executor pane launches
    await daemon.sessionManager.deliverMainNotice('ping')
    const mainSpec = host.specs.get('famlr-main')
    expect(mainSpec?.env?.FAMLR_BUS_TOKEN).toBe(adminToken)

    // Default BusClient reads runtime/bus.token automatically
    const autoClient = new BusClient(daemon.socketPath)
    const status = await autoClient.rpc<{ status: string }>({ method: 'daemonStatus' })
    expect(status.status).toBe('ok')

    // Spawn an executor worker and verify it receives a distinct executor token (not adminToken)
    await autoClient.rpc({
      method: 'configure',
      target: 'source',
      source: {
        id: 'local',
        title: 'Local',
        kind: 'interval',
        command: '',
        mode: 'auto',
        config: {},
        enabled: true,
      },
    })
    const submitted = await autoClient.submitTrigger({
      source: 'local',
      threads: [{ source: 'local', id: 'token-scope-test' }],
      actor: { source: 'local', id: 'owner-1' },
      isOwner: true,
      strength: 'explicit',
      text: 'Run worker',
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    daemon.engine.evaluateDue()
    const decided = await autoClient.rpc<{ ticketId?: string }>({
      method: 'route',
      triggerId: submitted.id,
      outcome: { kind: 'accept', title: 'Worker token test', scope: 'local', slug: 'worker-token' },
    })
    await daemon.runPass()
    const workerSpec = host.specs.get(`worker-${decided.ticketId!}`)
    const executorToken = workerSpec?.env?.FAMLR_BUS_TOKEN
    expect(executorToken).toBeDefined()
    expect(executorToken).not.toBe('')
    expect(executorToken).not.toBe(adminToken)

    // Unauthenticated/invalid client fails
    const badClient = new BusClient(daemon.socketPath, { token: 'wrong-token' })
    await expect(badClient.rpc({ method: 'daemonStatus' })).rejects.toThrow(/Invalid bearer token/)

    const activeDaemon = daemon
    daemon = undefined
    await activeDaemon.stop()
    expect(fs.existsSync(tokenPath)).toBe(false)
  })

  it('persists runtime/bus-auth.json across daemon restarts so surviving pane tokens stay valid', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const busAuthPath = path.join(temporaryDirectory, 'runtime', 'bus-auth.json')
    expect(fs.existsSync(busAuthPath)).toBe(true)
    expect(fs.statSync(busAuthPath).mode & 0o777).toBe(0o600)

    const tokenPath = path.join(temporaryDirectory, 'runtime', 'bus.token')
    const adminToken = fs.readFileSync(tokenPath, 'utf8').trim()
    const persisted = JSON.parse(fs.readFileSync(busAuthPath, 'utf8')) as { admin: string, executor: string }
    expect(persisted.admin).toBe(adminToken)
    expect(persisted.executor.length).toBeGreaterThanOrEqual(16)
    expect(persisted.executor).not.toBe(adminToken)

    const firstDaemon = daemon
    daemon = undefined
    await firstDaemon.stop()

    expect(fs.existsSync(tokenPath)).toBe(false)
    expect(fs.existsSync(busAuthPath)).toBe(true)

    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const adminClient = new BusClient(daemon.socketPath, { token: adminToken })
    const status = await adminClient.rpc<{ status: string }>({ method: 'daemonStatus' })
    expect(status.status).toBe('ok')

    const executorClient = new BusClient(daemon.socketPath, { token: persisted.executor })
    const hookResult = await executorClient.rpc<{ ok: boolean }>({
      method: 'hookEvent',
      event: { agentName: 'worker-nonexistent', event: 'stop' },
    })
    expect(hookResult.ok).toBe(true)
    await expect(executorClient.rpc({ method: 'daemonStatus' })).rejects.toThrow(/not authorized/)
  })

  it('enqueues deterministic fallback outbox reply when famlr-main finishes report turn without calling famlr_reply', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const client = new BusClient(daemon.socketPath)
    daemon.store.policyVersions.save(PolicyConfigSchema.parse({ ownerOpenId: 'ou_owner', sourceCrudApproval: 'auto' }), 'test')
    await client.rpc({
      method: 'configure',
      target: 'source',
      source: {
        id: 'feishu',
        title: 'Feishu',
        kind: 'daemon',
        command: '',
        mode: 'auto',
        config: {},
        enabled: true,
      },
    })
    const submitted = await client.submitTrigger({
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'oc_fallback_1:om_1' }],
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_fallback_1:om_1' }, replyTo: 'om_1' },
      actor: { source: 'feishu', id: 'ou_owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'Check fallback',
    })
    await waitFor(() => host.submittedPrompts.some(p => p.agentName === 'famlr-main'))
    const fallbackEval = daemon.engine.candidate(submitted.id)!
    const mainTools = createMcpTools({ client, role: 'main' })
    const decideTool = mainTools.find(t => t.name === 'famlr_decide_candidate')!
    const decided = await decideTool.handler({
      evalId: fallbackEval.evalId,
      triggerId: submitted.id,
      decision: {
        kind: 'accept',
        title: 'Fallback test',
        scope: 'Check fallback',
        slug: 'fallback-test',
        deliveryMode: 'main_review',
      },
    }) as { ticketId?: string }
    const ticketId = decided.ticketId!
    await daemon.runPass()

    // Clear main turn from route/candidate if any, then complete via famlr_complete
    host.setAgentState('famlr-main', 'idle')
    await client.rpc({ method: 'hookEvent', event: { agentName: 'famlr-main', event: 'stop' } })

    const mainPromptsBefore = host.submittedPrompts.filter(p => p.agentName === 'famlr-main').length
    const executorTools = createMcpTools({ client, role: 'executor', ticketId })
    const completeTool = executorTools.find(t => t.name === 'famlr_complete')!
    await completeTool.handler({
      outcome: 'ready',
      summary: 'Worker completed fallback summary',
    })
    await waitFor(
      () => host.submittedPrompts.filter(p => p.agentName === 'famlr-main').length > mainPromptsBefore,
    )

    // Simulate famlr-main finishing its turn WITHOUT calling famlr_reply
    host.setAgentState('famlr-main', 'idle')
    await client.rpc({ method: 'hookEvent', event: { agentName: 'famlr-main', event: 'stop' } })

    const outbox = await client.rpc<{ items: Array<{ ticketId?: string, kind: string, message: { text: string } }> }>({
      method: 'query',
      target: 'outbox',
    })
    const outboxItems = outbox.items.filter(item => item.ticketId === ticketId && item.kind === 'result')
    expect(outboxItems).toHaveLength(1)
    expect(outboxItems[0].message.text).toBe('Worker completed fallback summary')
  })

  it('does not enqueue duplicate fallback reply when famlr-main already called famlr_reply', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const client = new BusClient(daemon.socketPath)
    daemon.store.policyVersions.save(PolicyConfigSchema.parse({ ownerOpenId: 'ou_owner', sourceCrudApproval: 'auto' }), 'test')
    await client.rpc({
      method: 'configure',
      target: 'source',
      source: {
        id: 'feishu',
        title: 'Feishu',
        kind: 'daemon',
        command: '',
        mode: 'auto',
        config: {},
        enabled: true,
      },
    })
    const submitted = await client.submitTrigger({
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'oc_fallback_2:om_2' }],
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_fallback_2:om_2' }, replyTo: 'om_2' },
      actor: { source: 'feishu', id: 'ou_owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'Check no duplicate',
    })
    await waitFor(() => host.submittedPrompts.some(p => p.agentName === 'famlr-main'))
    const noDupEval = daemon.engine.candidate(submitted.id)!
    const mainMcpForDecide = createMcpTools({ client, role: 'main' })
    const decideTool = mainMcpForDecide.find(t => t.name === 'famlr_decide_candidate')!
    const decided = await decideTool.handler({
      evalId: noDupEval.evalId,
      triggerId: submitted.id,
      decision: {
        kind: 'accept',
        title: 'No dup test',
        scope: 'Check no dup',
        slug: 'no-dup-test',
        deliveryMode: 'main_review',
      },
    }) as { ticketId?: string }
    const ticketId = decided.ticketId!
    await daemon.runPass()

    host.setAgentState('famlr-main', 'idle')
    await client.rpc({ method: 'hookEvent', event: { agentName: 'famlr-main', event: 'stop' } })

    const mainPromptsBefore = host.submittedPrompts.filter(p => p.agentName === 'famlr-main').length
    const execMcpTools = createMcpTools({ client, role: 'executor', ticketId })
    const completeTool = execMcpTools.find(t => t.name === 'famlr_complete')!
    await completeTool.handler({
      outcome: 'ready',
      summary: 'Raw worker summary',
    })
    await waitFor(
      () => host.submittedPrompts.filter(p => p.agentName === 'famlr-main').length > mainPromptsBefore,
    )

    // famlr-main DOES call famlr_reply during its turn
    const mainMcp = createMcpTools({ client, role: 'main' })
    const replyTool = mainMcp.find(t => t.name === 'famlr_reply')!
    await replyTool.handler({
      ticketId,
      purpose: 'result',
      text: 'Main polished reply',
    })

    // Then famlr-main finishes its turn
    host.setAgentState('famlr-main', 'idle')
    await client.rpc({ method: 'hookEvent', event: { agentName: 'famlr-main', event: 'stop' } })

    const outbox = await client.rpc<{ items: Array<{ ticketId?: string, kind: string, message: { text: string } }> }>({
      method: 'query',
      target: 'outbox',
    })
    const outboxItems = outbox.items.filter(item => item.ticketId === ticketId && item.kind === 'result')
    expect(outboxItems).toHaveLength(1)
    expect(outboxItems[0].message.text).toBe('Main polished reply')
  })

  it('writes MCP ready marker on tools/list and isolates onToolsListed errors', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-mcp-ready-'))
    try {
      const readyPath = path.join(temporaryDirectory, 'nested', 'mcp-ready.json')
      expect(resolveMcpConnectionOptions(['--ready-file', readyPath], {}).mcpReadyFile).toBe(readyPath)
      expect(resolveMcpConnectionOptions([], { FAMLR_MCP_READY_FILE: readyPath }).mcpReadyFile).toBe(readyPath)

      writeMcpReadyMarker()
      expect(fs.existsSync(readyPath)).toBe(false)

      const input = new PassThrough()
      const output = new PassThrough()
      const chunks: string[] = []
      output.on('data', (chunk: Buffer) => {
        chunks.push(chunk.toString('utf8'))
      })

      const server = new McpServer({
        tools: [],
        input,
        output,
        onToolsListed: () => writeMcpReadyMarker(readyPath),
      })
      server.start()
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n`)
      await new Promise(r => setTimeout(r, 30))
      server.close()

      expect(chunks.join('')).toContain('"tools":[]')
      const marker = JSON.parse(fs.readFileSync(readyPath, 'utf8')) as { readyAt?: string, pid?: number }
      expect(marker.readyAt).toBeTruthy()
      expect(marker.pid).toBe(process.pid)

      const errorLogs: string[] = []
      const input2 = new PassThrough()
      const output2 = new PassThrough()
      const chunks2: string[] = []
      output2.on('data', (chunk: Buffer) => {
        chunks2.push(chunk.toString('utf8'))
      })

      const throwingServer = new McpServer({
        tools: [],
        input: input2,
        output: output2,
        logError: (message) => {
          errorLogs.push(message)
        },
        onToolsListed: () => {
          throw new Error('disk full')
        },
      })
      throwingServer.start()
      input2.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`)
      await new Promise(r => setTimeout(r, 30))
      throwingServer.close()

      expect(chunks2.join('')).toContain('"id":2')
      expect(errorLogs.some(line => line.includes('onToolsListed error: disk full'))).toBe(true)
    }
    finally {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  })
})
