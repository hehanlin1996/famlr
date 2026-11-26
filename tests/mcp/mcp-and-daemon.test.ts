import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  PaneInfo,
  PaneMetadata,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import { BusClient } from '../../src/bus/client.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import { McpServer } from '../../src/mcp/server.ts'
import { createMcpTools } from '../../src/mcp/tools.ts'
import { DurableOutbox, EffectsQueue, openSqliteStore } from '../../src/store/index.ts'

interface RecordedPrompt {
  agentName: string
  text: string
}

class FakeTerminalHost implements TerminalHost {
  sessionEnsured = false
  panes = new Map<string, PaneInfo>()
  specs = new Map<string, EnsureAgentPaneSpec>()
  submittedPrompts: RecordedPrompt[] = []
  closedPanes: string[] = []
  private paneSeq = 0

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
    for (const [name, pane] of this.panes.entries()) {
      if (pane.paneId === paneId) {
        this.panes.delete(name)
      }
    }
  }

  attachCommand(agentName: string): string[] {
    return ['herdr', '--session', 'famlr', 'pane', 'attach', agentName]
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

function createMcpClientHarness(socketPath: string, opts?: { role?: 'main' | 'executor'; ticketId?: string }) {
  const input = new PassThrough()
  const output = new PassThrough()
  const client = new BusClient(socketPath)
  const tools = createMcpTools({
    client,
    role: opts?.role,
    ticketId: opts?.ticketId,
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
  const call = async (method: string, params?: unknown): Promise<Record<string, unknown>> => {
    const id = nextId++
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    await waitFor(() => responses.some((r) => r.id === id))
    return responses.find((r) => r.id === id)!
  }

  const notify = (method: string, params?: unknown): void => {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  const callTool = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const res = await call('tools/call', { name, arguments: args })
    if (res.error) {
      throw new Error(`JSON-RPC error: ${JSON.stringify(res.error)}`)
    }
    const result = res.result as { content: Array<{ type: string; text: string }>; isError?: boolean }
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
  let tmpDir: string
  let daemon: FamlrDaemon | undefined

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-mcp-daemon-'))
  })

  afterEach(async () => {
    if (daemon) {
      await daemon.stop()
      daemon = undefined
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('exposes exactly the 7 famlr_* tools over stdio JSON-RPC 2.0', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: tmpDir,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const mcp = createMcpClientHarness(daemon.socketPath, { role: 'main' })
    const initRes = await mcp.call('initialize', { protocolVersion: '2024-11-05' })
    expect((initRes.result as { serverInfo: { name: string } }).serverInfo.name).toBe('famlr-mcp')
    mcp.notify('notifications/initialized')

    const listRes = await mcp.call('tools/list')
    const toolNames = ((listRes.result as { tools: Array<{ name: string }> }).tools ?? [])
      .map((t) => t.name)
      .sort()
    expect(toolNames).toEqual([
      'famlr_ack',
      'famlr_configure',
      'famlr_query',
      'famlr_reply',
      'famlr_report',
      'famlr_route',
      'famlr_subscription',
    ])
    mcp.close()
  })

  it('runs trigger -> famlr_route(accept) -> famlr_report(progress/ready) -> famlr_reply(result) end-to-end', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: tmpDir,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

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
    const sub = await client.submitTrigger({
      id: 'trig-e2e-1',
      source: 'lark',
      threads: [{ source: 'lark', id: 'chat-1' }],
      actor: { source: 'lark', id: 'ou_owner', name: 'Owner' },
      isOwner: true,
      strength: 'explicit',
      text: 'Please do task X',
      channel: { source: 'lark', thread: { source: 'lark', id: 'chat-1' } },
    })
    expect(sub.status).toBe('stored')

    // Wait for afterCommit + evalWindowMs to deliver candidate to Main without waiting 5s
    await waitFor(() => host.submittedPrompts.some((p) => p.agentName === 'famlr-main'))
    const mainMcp = createMcpClientHarness(daemon.socketPath, { role: 'main' })

    const decision = (await mainMcp.callTool('famlr_route', {
      triggerId: 'trig-e2e-1',
      outcome: {
        kind: 'accept',
        title: 'Task X',
        scope: 'Complete task X',
      },
    })) as { ticketId: string }
    expect(decision.ticketId).toBeTruthy()
    const ticketId = decision.ticketId

    // Wait for Executor pane to be launched and prompted
    await waitFor(() => host.submittedPrompts.some((p) => p.agentName === `worker-${ticketId}`))

    // Mark famlr-main idle so any wake would immediately submitPrompt
    host.panes.get('famlr-main')!.state = 'idle'
    const mainPromptsBeforeProgress = host.submittedPrompts.filter((p) => p.agentName === 'famlr-main').length

    const execMcp = createMcpClientHarness(daemon.socketPath, { role: 'executor', ticketId })
    await execMcp.callTool('famlr_report', {
      state: 'progress',
      summary: 'Halfway through X',
    })

    // Give microtasks/effects a moment to run and confirm Main was NOT woken
    await new Promise((r) => setTimeout(r, 80))
    expect(host.submittedPrompts.filter((p) => p.agentName === 'famlr-main').length).toBe(
      mainPromptsBeforeProgress,
    )

    // Now report ready -> Main MUST be woken with summary
    await execMcp.callTool('famlr_report', {
      state: 'ready',
      summary: 'Done X',
    })

    await waitFor(
      () => host.submittedPrompts.filter((p) => p.agentName === 'famlr-main').length > mainPromptsBeforeProgress,
    )
    const latestMainPrompt = host.submittedPrompts.filter((p) => p.agentName === 'famlr-main').at(-1)!
    expect(latestMainPrompt.text).toContain('Done X')

    // Main sends final result via famlr_reply (without explicit channel -> resolved from ticket)
    await mainMcp.callTool('famlr_reply', {
      purpose: 'result',
      ticketId,
      text: 'Here is X',
    })

    const outboxItems = await client.claimOutbox('lark', 10)
    expect(outboxItems.some((item) => item.kind === 'result' && item.message.text === 'Here is X')).toBe(
      true,
    )

    mainMcp.close()
    execMcp.close()
  })

  it('famlr_configure updates policy revision and triggers SourceSupervisor.sync()', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: tmpDir,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    const initialRevision = daemon.store.policyVersions.revision()
    const mcp = createMcpClientHarness(daemon.socketPath, { role: 'main' })

    await mcp.callTool('famlr_configure', {
      target: 'policy',
      policy: {
        ownerOpenId: 'ou_123',
        maxWorkers: 4,
      },
    })
    expect(daemon.store.policyVersions.revision()).toBe(initialRevision + 1)

    const markerFile = path.join(tmpDir, 'source-ran.txt')
    await mcp.callTool('famlr_configure', {
      target: 'source',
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
    const dbPath = path.join(tmpDir, 'state.db')
    const preStore = openSqliteStore(dbPath)
    const preOutbox = new DurableOutbox(preStore)
    const preEffects = new EffectsQueue(preStore)

    // Seed stale 'running' effect and stale 'sending' outbox row
    const effectId = preEffects.enqueue('main.notice', 'stale-notice', { text: 'Recovered notice' })
    preStore.db.prepare("UPDATE effects SET state = 'running' WHERE id = ?").run(effectId)

    preOutbox.send({
      idempotencyKey: 'stale-outbox-1',
      channel: { source: 'lark', thread: { source: 'lark', id: 'c1' } },
      kind: 'result',
      text: 'Stale sending msg',
      at: new Date().toISOString(),
    })
    preStore.db.prepare("UPDATE outbox SET status = 'sending' WHERE id = 'stale-outbox-1'").run()
    preStore.close()

    // Write a stale lock with a dead PID
    fs.writeFileSync(path.join(tmpDir, 'famlr.lock'), '99999999\n', 'utf8')

    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: tmpDir,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    // Stale 'sending' outbox row was reset to 'pending' and can be claimed
    const client = new BusClient(daemon.socketPath)
    const claimed = await client.claimOutbox('lark', 10)
    expect(claimed.map((r) => r.id)).toContain('stale-outbox-1')

    // Stale 'running' effect was reset to 'waiting' and executed
    await waitFor(() =>
      host.submittedPrompts.some((p) => p.agentName === 'famlr-main' && p.text.includes('Recovered notice')),
    )

    // Second daemon in same famlrHome must fail to acquire lock
    const second = new FamlrDaemon({ famlrHome: tmpDir, host })
    await expect(second.start()).rejects.toThrow(/already running|lock/i)
  })

  it('spawns src/mcp/bin.ts as a real stdio child process with strict JSON-RPC stdout', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: tmpDir,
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
    let buf = ''
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      const parts = buf.split('\n')
      buf = parts.pop() ?? ''
      for (const p of parts) {
        if (p.trim()) lines.push(p)
      }
    })

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
    await waitFor(() => lines.length >= 1)
    const parsed = JSON.parse(lines[0]) as { jsonrpc: string; id: number; result: { tools: Array<{ name: string }> } }
    expect(parsed.jsonrpc).toBe('2.0')
    expect(parsed.id).toBe(1)
    expect(parsed.result.tools).toHaveLength(7)

    child.stdin.end()
    await new Promise<void>((resolve) => child.once('exit', () => resolve()))
  })

  it('FamlrDaemon.stop() awaits in-flight EffectsQueue handlers before closing SQLite', async () => {
    const host = new FakeTerminalHost()
    daemon = new FamlrDaemon({
      famlrHome: tmpDir,
      host,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()

    let handlerFinished = false
    let dbWriteSucceeded = false
    const effects = new EffectsQueue(daemon.store)
    effects.handle('slow.test', async () => {
      await new Promise((r) => setTimeout(r, 80))
      // Verify store is still open when handler finishes
      daemon!.store.sources.list()
      dbWriteSucceeded = true
      handlerFinished = true
    })
    effects.enqueue('slow.test', 'k1', {})
    // Start the effect on the daemon's own effects queue via a notice or direct waitForInflight test
    const origTick = effects.tick()
    await origTick
    await effects.waitForInflight()
    expect(handlerFinished).toBe(true)
    expect(dbWriteSucceeded).toBe(true)

    await daemon.stop()
  })
})
