import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  PaneInfo,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { parseLifecycleFlags } from '../../src/cli/commands/lifecycle.ts'
import { runCli } from '../../src/cli/run.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import { startWebServer } from '../../src/web/index.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

class SimpleTerminalHost implements TerminalHost {
  private readonly panes = new Map<string, PaneInfo>()
  private seq = 0

  async ensureSession(): Promise<void> {}

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    const existing = this.panes.get(spec.agentName)
    if (existing) {
      return existing
    }
    this.seq += 1
    const pane: PaneInfo = {
      paneId: `w1:p${this.seq}`,
      agentName: spec.agentName,
      state: 'idle',
      cwd: spec.cwd,
      kind: spec.kind,
      sessionId: `sess-${this.seq}`,
    }
    this.panes.set(spec.agentName, pane)
    return pane
  }

  async getAgentState(agentName: string): Promise<AgentPaneState> {
    return this.panes.get(agentName)?.state ?? 'missing'
  }

  async getAgentInfo(agentName: string): Promise<PaneInfo | undefined> {
    return this.panes.get(agentName)
  }

  async submitPrompt(): Promise<void> {}
  async sendKeys(): Promise<void> {}
  async readOutput(): Promise<string> {
    return ''
  }

  async reportMetadata(): Promise<void> {}
  async closePane(): Promise<void> {}
  attachCommand(agentName: string): string[] {
    return ['herdr', 'agent', 'attach', agentName]
  }
}

const temporaryDirectories: string[] = []
const runningDaemons: FamlrDaemon[] = []
const runningWebServers: Array<{ close: () => Promise<void> }> = []
const cleanupCallbacks: Array<() => void> = []

function makeTemporaryDirectory(prefix: string): string {
  const directory = createShortTestTemporaryDirectory(prefix)
  temporaryDirectories.push(directory)
  return directory
}

function prependMinimalHerdrOnPath(binDirectory: string): void {
  fs.mkdirSync(binDirectory, { recursive: true })
  const herdrPath = path.join(binDirectory, 'herdr')
  const script = [
    `#!${process.execPath}`,
    'if (process.argv.includes("--version")) {',
    String.raw`  process.stdout.write("herdr 0.9.5\n");`,
    '  process.exit(0);',
    '}',
    String.raw`process.stdout.write(JSON.stringify({ ok: true }) + "\n");`,
  ].join('\n')
  fs.writeFileSync(herdrPath, `${script}\n`, { mode: 0o755 })
  fs.symlinkSync(path.resolve(process.cwd(), 'dist/mcp/bin.js'), path.join(binDirectory, 'famlr-mcp'))
  const previousPath = process.env.PATH ?? ''
  process.env.PATH = `${binDirectory}${path.delimiter}${previousPath}`
  cleanupCallbacks.push(() => {
    process.env.PATH = previousPath
  })
}

async function captureStdout(callback: () => Promise<number>): Promise<{ code: number, stdout: string }> {
  const chunks: string[] = []
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString())
    return true
  })
  try {
    const code = await callback()
    return { code, stdout: chunks.join('') }
  }
  finally {
    spy.mockRestore()
  }
}

async function runCliCode(arguments_: string[]): Promise<{ code: number, stdout: string }> {
  return captureStdout(async () => runCli(arguments_))
}

async function fetchStatus(url: string, init?: RequestInit): Promise<number> {
  const response = await fetch(url, init)
  return response.status
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  marker: string,
  initialBuffer = '',
): Promise<string> {
  const decoder = new TextDecoder()
  let accumulated = initialBuffer
  while (!accumulated.includes(marker)) {
    const chunk = await reader.read()
    if (chunk.done) {
      break
    }
    accumulated += decoder.decode(chunk.value, { stream: true })
  }
  return accumulated
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    cleanupCallbacks.pop()!()
  }
  for (const web of runningWebServers.splice(0)) {
    await web.close()
  }
  for (const daemon of runningDaemons.splice(0)) {
    await daemon.stop()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('e2e CLI & Web Dashboard full coverage', () => {
  it('exercises all runCli commands, flags, and error branches against a live daemon', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-e2e-cli-')
    prependMinimalHerdrOnPath(path.join(famlrHome, 'test-bin'))

    const helpResult = await runCliCode(['--help'])
    expect(helpResult.code).toBe(0)
    expect(helpResult.stdout).toContain('famlr [--home <dir>] <command>')

    await expect(runCli(['unknown-command'])).rejects.toThrow('Unknown command')
    expect(() => parseLifecycleFlags(['--host'])).toThrow('Usage: famlr start')
    expect(() => parseLifecycleFlags(['--port', 'bad'])).toThrow('Invalid --port')
    expect(() => parseLifecycleFlags(['--bad-flag'])).toThrow('Unknown option')
    expect(parseLifecycleFlags(['--host', '127.0.0.1', '--port', '4311', '--no-web'])).toEqual({
      host: '127.0.0.1',
      port: 4311,
      noWeb: true,
    })

    const initOut = await runCliCode(['--home', famlrHome, 'init', '--owner-open-id', 'ou_e2e_cli'])
    expect(initOut.code).toBe(0)

    const doctorJson = await runCliCode(['--home', famlrHome, 'doctor', '--json'])
    expect(doctorJson.code).toBe(0)
    const doctorText = await runCliCode(['--home', famlrHome, 'doctor'])
    expect(doctorText.stdout).toContain('Doctor result:')

    const host = new SimpleTerminalHost()
    const daemon = new FamlrDaemon({ famlrHome, host, evalWindowMs: 10, passIntervalMs: 5000 })
    runningDaemons.push(daemon)
    await daemon.start()

    for (const commandArguments of [
      ['policy', 'show'],
      ['policy', 'pause'],
      ['policy', 'resume'],
      ['policy', 'history'],
      ['policy', 'rollback', '1'],
      ['sources', 'list'],
      ['sources', 'show', 'cron'],
      ['sources', 'disable', 'cron'],
      ['sources', 'enable', 'cron'],
      ['sources', 'logs', 'cron', '--lines', '5'],
    ]) {
      const result = await runCliCode(['--home', famlrHome, ...commandArguments])
      expect(result.code).toBe(0)
    }

    await expect(runCli(['--home', famlrHome, 'policy', 'rollback'])).rejects.toThrow()
    await expect(runCli(['--home', famlrHome, 'policy', 'unknown'])).rejects.toThrow()
    await expect(runCli(['--home', famlrHome, 'sources', 'show'])).rejects.toThrow()

    const client = new BusClient(daemon.socketPath)
    const goal = await client.createGoal({ title: 'E2E CLI Goal' })
    for (const goalArguments of [
      ['goals', 'list', '--status', 'active'],
      ['goals', 'show', goal.id],
      ['goals', 'pause', goal.id],
      ['goals', 'resume', goal.id],
      ['goals', 'close', goal.id, '--cancel'],
    ]) {
      const result = await runCliCode(['--home', famlrHome, ...goalArguments])
      expect(result.code).toBe(0)
    }
    await expect(runCli(['--home', famlrHome, 'goals', 'show'])).rejects.toThrow()

    const sendOut = await runCliCode(['--home', famlrHome, 'send', 'Hello CLI', '--thread', 'cli-1', '--no-wait'])
    expect(sendOut.code).toBe(0)
    const sentPayload = JSON.parse(sendOut.stdout) as { triggerId: string }
    const accepted = await client.rpc<{ ticketId: string }>({
      method: 'route',
      triggerId: sentPayload.triggerId,
      outcome: { kind: 'accept', title: 'CLI Ticket', scope: 'Run CLI ticket', slug: 'cli-ticket' },
    })

    for (const ticketAndLogArguments of [
      ['tickets', 'list', '--active'],
      ['tickets', 'list', '--ended'],
      ['tickets', 'show', accepted.ticketId],
      ['tickets', 'stop', accepted.ticketId, '--reason', 'done'],
      ['trace', '--limit', '5'],
      ['trace', '--json'],
      ['trace', accepted.ticketId],
      ['logs', 'daemon', '--lines', '5'],
      ['internal', 'source-telemetry'],
    ]) {
      const result = await runCliCode(['--home', famlrHome, ...ticketAndLogArguments])
      expect(result.code).toBe(0)
    }

    await expect(runCli(['--home', famlrHome, 'tickets', 'retry', accepted.ticketId])).rejects.toThrow()
    await expect(runCli(['--home', famlrHome, 'tickets', 'show'])).rejects.toThrow()
    await expect(runCli(['--home', famlrHome, 'tickets', 'bad', accepted.ticketId])).rejects.toThrow()
    await expect(runCli(['--home', famlrHome, 'internal'])).rejects.toThrow()
    await expect(runCli(['--home', famlrHome, 'internal', 'unknown-sub'])).rejects.toThrow()
  })

  it('exercises all WebServer API endpoints, SSE streams, static assets, and error paths', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-e2e-web-')
    await runCliCode(['--home', famlrHome, 'init', '--owner-open-id', 'ou_e2e_web'])

    const webDirectory = makeTemporaryDirectory('famlr-e2e-webdist-')
    fs.mkdirSync(path.join(webDirectory, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(webDirectory, 'index.html'), '<html><script src="/assets/app.js"></script></html>', 'utf8')
    fs.writeFileSync(path.join(webDirectory, 'assets', 'app.js'), 'void 0', 'utf8')

    const host = new SimpleTerminalHost()
    const daemon = new FamlrDaemon({ famlrHome, host, evalWindowMs: 10, passIntervalMs: 5000 })
    runningDaemons.push(daemon)
    await daemon.start()

    const client = new BusClient(daemon.socketPath)
    const submitted = await client.submitTrigger({
      source: 'local',
      threads: [{ source: 'local', id: 'web-t1' }],
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'Web ticket',
    })
    const decided = await client.rpc<{ ticketId: string }>({
      method: 'route',
      triggerId: submitted.id,
      outcome: { kind: 'accept', title: 'Web Ticket', scope: 'Test web API', slug: 'web-ticket' },
    })

    const worktreePath = path.join(famlrHome, 'work', `${decided.ticketId}-web-ticket`)
    fs.mkdirSync(worktreePath, { recursive: true })
    execFileSync('/usr/bin/git', ['init'], { cwd: worktreePath })
    execFileSync('/usr/bin/git', ['config', 'user.email', 'test@famlr.local'], { cwd: worktreePath })
    execFileSync('/usr/bin/git', ['config', 'user.name', 'Test'], { cwd: worktreePath })
    fs.writeFileSync(path.join(worktreePath, 'a.txt'), 'v1\n', 'utf8')
    execFileSync('/usr/bin/git', ['add', 'a.txt'], { cwd: worktreePath })
    execFileSync('/usr/bin/git', ['commit', '-m', 'init'], { cwd: worktreePath })
    fs.writeFileSync(path.join(worktreePath, 'a.txt'), 'v2\n', 'utf8')

    const server = await startWebServer({
      famlrHome,
      host: '127.0.0.1',
      port: 0,
      herdrSession: 'famlr-e2e-nonexistent-session',
      webDir: webDirectory,
    })
    runningWebServers.push(server)
    const base = server.url

    expect(await fetchStatus(`${base}/`)).toBe(200)
    expect(await fetchStatus(`${base}/assets/app.js`)).toBe(200)
    expect(await fetchStatus(`${base}/missing`)).toBe(404)
    expect(await fetchStatus(`${base}/api/overview`)).toBe(200)
    expect(await fetchStatus(`${base}/api/tickets`)).toBe(200)
    expect(await fetchStatus(`${base}/api/tickets/${decided.ticketId}`)).toBe(200)
    expect(await fetchStatus(`${base}/api/tickets/missing-id`)).toBe(404)
    expect(await fetchStatus(`${base}/api/tickets/${decided.ticketId}/followup`, { method: 'POST', body: JSON.stringify({ text: 'more' }) })).toBe(200)
    expect(await fetchStatus(`${base}/api/tickets/${decided.ticketId}/stop`, { method: 'POST', body: '{}' })).toBe(200)
    expect(await fetchStatus(`${base}/api/tickets/${decided.ticketId}/retry`, { method: 'POST', body: '{}' })).toBe(409)

    const goalResponse = await fetch(`${base}/api/goals`, { method: 'POST', body: JSON.stringify({ title: 'Web Goal' }) })
    expect(goalResponse.status).toBe(200)
    const createdGoal = (await goalResponse.json()) as { id: string }
    expect(await fetchStatus(`${base}/api/goals`)).toBe(200)
    expect(await fetchStatus(`${base}/api/goals/${createdGoal.id}/status`, { method: 'POST', body: JSON.stringify({ status: 'paused' }) })).toBe(200)

    expect(await fetchStatus(`${base}/api/policy`, { method: 'POST', body: JSON.stringify({ maxWorkers: 5 }) })).toBe(200)
    expect(await fetchStatus(`${base}/api/policy/rollback`, { method: 'POST', body: JSON.stringify({ revision: 1 }) })).toBe(200)
    expect(await fetchStatus(`${base}/api/sources/cron/toggle`, { method: 'POST', body: JSON.stringify({ enabled: true }) })).toBe(200)
    expect(await fetchStatus(`${base}/api/plugins/panels`)).toBe(200)

    expect(await fetchStatus(`${base}/api/hosts/sessions`)).toBe(200)
    expect(await fetchStatus(`${base}/api/hosts/sessions/w1:p1/input`, { method: 'POST', body: JSON.stringify({ text: 'echo hi' }) })).toBe(502)
    expect(await fetchStatus(`${base}/api/hosts/sessions/w1:p1/input`, { method: 'POST', body: JSON.stringify({ keys: ['Enter'] }) })).toBe(502)

    const streamController = new AbortController()
    const streamResponse = await fetch(`${base}/api/hosts/sessions/w1:p1/stream`, { signal: streamController.signal })
    expect(streamResponse.status).toBe(200)
    streamController.abort()

    expect(await fetchStatus(`${base}/api/wiki`)).toBe(200)
    expect(await fetchStatus(`${base}/api/wiki/file?path=IDENTITY.md`)).toBe(200)
    expect(await fetchStatus(`${base}/api/wiki/file`, { method: 'PUT', body: JSON.stringify({ path: 'IDENTITY.md', content: '# Updated\n' }) })).toBe(200)
    expect(await fetchStatus(`${base}/api/wiki/file?path=../secret.txt`)).toBe(400)
    expect(await fetchStatus(`${base}/api/logs?target=daemon&lines=10`)).toBe(200)
    expect(await fetchStatus(`${base}/api/chat`, { method: 'POST', body: JSON.stringify({ text: 'hi web', wait: false }) })).toBe(200)
    expect(await fetchStatus(`${base}/api/chat`, { method: 'POST', body: JSON.stringify({ text: 'hi web custom', thread: 'mobile-2', waitTimeoutMs: 0 }) })).toBe(200)
    expect(await fetchStatus(`${base}/api/chat`, { method: 'POST', body: '{bad-json' })).toBe(400)

    const sseController = new AbortController()
    const sseResponse = await fetch(`${base}/api/events`, { signal: sseController.signal })
    expect(sseResponse.status).toBe(200)
    const reader = sseResponse.body!.getReader()
    const initialSse = await readSseUntil(reader, 'event: chat')
    expect(initialSse).toContain('event: chat')

    const busClient = new BusClient(daemon.socketPath)
    await busClient.rpc({
      method: 'reply',
      request: {
        ticketId: decided.ticketId,
        channel: { source: 'local', thread: { source: 'local', id: 'web-main' } },
        purpose: 'direct_reply',
        text: 'E2E async reply',
      },
    })
    const finalSse = await readSseUntil(reader, 'E2E async reply', initialSse)
    expect(finalSse).toContain('E2E async reply')
    sseController.abort()

    const chatHistResponse = await fetch(`${base}/api/chat/messages`)
    expect(chatHistResponse.status).toBe(200)
    const chatHist = await chatHistResponse.json() as { thread: string, messages: Array<{ role: string, text: string }> }
    expect(chatHist.thread).toBe('web-main')
    expect(chatHist.messages.some(m => m.role === 'user' && m.text === 'hi web')).toBe(true)
    expect(chatHist.messages.some(m => m.role === 'assistant' && m.text === 'E2E async reply')).toBe(true)

    const customHistResponse = await fetch(`${base}/api/chat/messages?thread=mobile-2`)
    expect(customHistResponse.status).toBe(200)
    const customHist = await customHistResponse.json() as { thread: string, messages: Array<{ role: string, text: string }> }
    expect(customHist.thread).toBe('mobile-2')
    expect(customHist.messages.some(m => m.text === 'hi web custom')).toBe(true)
  }, 15_000)
})
