import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  PaneInfo,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import type { WebServerHandle } from '../../src/web/index.ts'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { runCli } from '../../src/cli/run.ts'
import { resolveFamlrConfigPath } from '../../src/config/index.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import { threadKey } from '../../src/shared/ids.ts'
import { sleep } from '../../src/shared/runtime.ts'
import { listChatMessages } from '../../src/web/api-chat.ts'
import { defaultHerdrBridge } from '../../src/web/host-herdr.ts'
import { execCommand, readJsonBody, sendError } from '../../src/web/http-utilities.ts'
import {
  readWebLock,
  resolveWebLockPath,
  runWebCommand,
  runWebForeground,
  startWebServer,
  webRestartBackground,
  webStartBackground,
  webStatus,
  webStop,
} from '../../src/web/index.ts'
import {
  applyPaneDelta,
  buildPaneDelta,
  isPaneDeltaEfficient,
} from '../../src/web/pane-delta.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

class MockTerminalHost implements TerminalHost {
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
      cwd: spec.cwd ?? makeTemporaryDirectory('famlr-mock-cwd-'),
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
const runningWebServers: WebServerHandle[] = []
const backgroundHomes: string[] = []
const originalPath = process.env.PATH ?? ''

function makeTemporaryDirectory(prefix: string): string {
  const directory = createShortTestTemporaryDirectory(prefix)
  temporaryDirectories.push(directory)
  return directory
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

function createFakeHerdrBin(scriptBody: string): { binDirectory: string, stateFile: string } {
  const binDirectory = makeTemporaryDirectory('famlr-fake-herdr-')
  const stateFile = path.join(binDirectory, 'state.json')
  const herdrPath = path.join(binDirectory, 'herdr')
  const content = `#!/usr/bin/env node\nconst stateFile = ${JSON.stringify(stateFile)};\n${scriptBody}\n`
  fs.writeFileSync(herdrPath, content, { mode: 0o755 })
  return { binDirectory, stateFile }
}

async function readSseUntil(
  url: string,
  shouldStop: (accumulated: string) => boolean,
  timeoutMs = 5000,
): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort()
  }, timeoutMs)
  let accumulated = ''
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.body) {
      return accumulated
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        break
      }
      accumulated += decoder.decode(value, { stream: true })
      if (shouldStop(accumulated)) {
        controller.abort()
        break
      }
    }
  }
  catch {
    // Expected when AbortController cancels the stream
  }
  finally {
    clearTimeout(timer)
  }
  return accumulated
}

async function fetchStatusCode(url: string, init?: RequestInit): Promise<number> {
  const response = await fetch(url, init)
  await response.arrayBuffer()
  return response.status
}

async function fetchJsonStatus(
  url: string,
  init?: RequestInit,
): Promise<{ status: number, body: Record<string, unknown> }> {
  const response = await fetch(url, init)
  const text = await response.text()
  const body = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>)
  return { status: response.status, body }
}

async function rawHttpGetStatus(port: number, rawPath: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (response) => {
      response.resume()
      resolve(response.statusCode ?? 0)
    })
    request.on('error', reject)
    request.end()
  })
}

async function rawHttp10Get(port: number, rawPath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`GET ${rawPath} HTTP/1.0\r\n\r\n`)
    })
    const chunks: Buffer[] = []
    socket.on('data', (chunk) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    })
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    socket.on('error', reject)
  })
}

async function* yieldStringJsonChunks(): AsyncGenerator<string> {
  yield '{"ok":true}'
}

class CapturingServerResponse extends http.ServerResponse {
  capturedStatus = 0
  capturedBody = ''

  override writeHead(
    statusCode: number,
    statusMessage?: string | http.OutgoingHttpHeaders | http.OutgoingHttpHeader[],
    headers?: http.OutgoingHttpHeaders | http.OutgoingHttpHeader[],
  ): this {
    this.capturedStatus = statusCode
    if (this.writableEnded || this.headersSent) {
      return this
    }
    if (typeof statusMessage === 'string') {
      return super.writeHead(statusCode, statusMessage, headers)
    }
    return super.writeHead(statusCode, statusMessage)
  }

  override write(chunk: unknown): boolean {
    if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) {
      this.capturedBody += chunk.toString()
    }
    return true
  }

  override end(chunk?: unknown): this {
    if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) {
      this.capturedBody += chunk.toString()
    }
    return super.end()
  }
}

function createFakeResponse(url?: string): {
  request: http.IncomingMessage
  response: http.ServerResponse
  statusCode: () => number
  body: () => string
} {
  const socket = new net.Socket()
  const request = new http.IncomingMessage(socket)
  if (url !== undefined) {
    request.url = url
  }
  const response = new CapturingServerResponse(request)
  return {
    request,
    response,
    statusCode: () => response.capturedStatus || response.statusCode,
    body: () => response.capturedBody,
  }
}

function writeConfigWithTerminalInput(famlrHome: string, isTerminalInputAllowed: boolean): void {
  const configPath = resolveFamlrConfigPath(famlrHome)
  const raw = fs.existsSync(configPath)
    ? (JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>)
    : {}
  const web = (raw.web as Record<string, unknown> | undefined) ?? {}
  raw.web = { ...web, allowTerminalInput: isTerminalInputAllowed }
  fs.writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
}

function buildLocalUrl(host: string, port: number): string {
  return `http://${host}:${port}`
}

afterEach(async () => {
  process.env.PATH = originalPath
  for (const home of backgroundHomes.splice(0)) {
    try {
      await webStop(home)
    }
    catch {
      // ignore cleanup errors
    }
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

describe('e2e web cluster gap coverage', () => {
  it('covers pane-delta buildPaneDelta, isPaneDeltaEfficient, and applyPaneDelta', () => {
    expect(buildPaneDelta('', '')).toEqual([])
    expect(applyPaneDelta('', [])).toBe('')

    const baseLines = Array.from({ length: 30 }, (_, index) => `line-${index}-${'x'.repeat(20)}\n`).join('')
    const identicalDelta = buildPaneDelta(baseLines, baseLines)
    expect(identicalDelta).toEqual([{ copyStart: 0, copyLines: 30 }])
    expect(isPaneDeltaEfficient(identicalDelta, baseLines)).toBe(true)
    expect(applyPaneDelta(baseLines, identicalDelta)).toBe(baseLines)

    const appended = `${baseLines}extra-1\nextra-no-newline`
    const appendDelta = buildPaneDelta(baseLines, appended)
    expect(isPaneDeltaEfficient(appendDelta, appended)).toBe(true)
    expect(applyPaneDelta(baseLines, appendDelta)).toBe(appended)

    const prepended = `head-1\nhead-2\n${baseLines}`
    const prependDelta = buildPaneDelta(baseLines, prepended)
    expect(applyPaneDelta(baseLines, prependDelta)).toBe(prepended)

    const middleEdited = [
      `line-0-${'x'.repeat(20)}\n`,
      `line-1-${'x'.repeat(20)}\n`,
      `line-2-${'x'.repeat(20)}\n`,
      `line-3-${'x'.repeat(20)}\n`,
      'CHANGED-A\n',
      'CHANGED-B\n',
      `line-7-${'x'.repeat(20)}\n`,
      `line-8-${'x'.repeat(20)}\n`,
      `line-9-${'x'.repeat(20)}\n`,
      `line-10-${'x'.repeat(20)}\n`,
    ].join('')
    const middleDelta = buildPaneDelta(baseLines, middleEdited)
    expect(middleDelta.some(segment => segment.text === 'CHANGED-A\nCHANGED-B\n')).toBe(true)
    expect(applyPaneDelta(baseLines, middleDelta)).toBe(middleEdited)

    const shortPrevious = 'a\nb\n'
    const shortCurrent = 'c\nd\ne\nf\n'
    const shortDelta = buildPaneDelta(shortPrevious, shortCurrent)
    expect(isPaneDeltaEfficient(shortDelta, shortCurrent)).toBe(false)
    expect(applyPaneDelta(shortPrevious, shortDelta)).toBe(shortCurrent)

    const repeatedBlock = 'rep-1\nrep-2\nrep-3\n'
    const manyRepeats = `${repeatedBlock.repeat(70)}unique-tail\n`
    const targetWithTail = `${repeatedBlock}unique-tail\n`
    const candidateDelta = buildPaneDelta(manyRepeats, targetWithTail)
    expect(applyPaneDelta(manyRepeats, candidateDelta)).toBe(targetWithTail)

    expect(applyPaneDelta(baseLines, [{ copyStart: -1, copyLines: 2 }])).toBeUndefined()
    expect(applyPaneDelta(baseLines, [{ copyStart: 28, copyLines: 5 }])).toBeUndefined()
    expect(applyPaneDelta(baseLines, [{ copyLines: 2 }, { copyLines: 0, text: 'tail' }])).toBe(
      `line-0-${'x'.repeat(20)}\nline-1-${'x'.repeat(20)}\ntail`,
    )
  })

  it('covers herdr-socket bridge branches via fake herdr binary in PATH', async () => {
    const { binDirectory, stateFile } = createFakeHerdrBin(String.raw`
const fs = require('node:fs');
const args = process.argv.slice(2);
const mode = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
const sub = args.slice(2).join(' ');

if (sub.startsWith('pane list')) {
  if (mode.listMode === 'fail') { process.exit(2); }
  if (mode.listMode === 'empty') { process.stdout.write('   '); process.exit(0); }
  if (mode.listMode === 'malformed') { process.stdout.write('{not-json'); process.exit(0); }
  if (mode.listMode === 'primitive') { process.stdout.write('123'); process.exit(0); }
  if (mode.listMode === 'nonArray') { process.stdout.write(JSON.stringify({ panes: 'bad' })); process.exit(0); }
  if (mode.listMode === 'resultArray') {
    process.stdout.write(JSON.stringify({
      result: [
        null,
        { label: 'missing-id' },
        { id: 'p2', terminal_title_stripped: 'Term2', name: 'agent-2', status: 'busy', kind: 'codex' },
      ],
    }));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    result: {
      panes: [
        { pane_id: 'p1', title: 'Main', agent_name: 'agent-1', agent_status: 'idle', cwd: '/tmp', agent: 'claude' },
        { id: 'p3', terminal_title: 'Term3', state: 'waiting' },
      ],
    },
  }));
  process.exit(0);
}

if (sub.startsWith('pane read')) {
  if (mode.readMode === 'fail') { process.exit(1); }
  if (mode.readMode === 'text') { process.stdout.write(JSON.stringify({ result: { text: 'from-text' } })); process.exit(0); }
  if (mode.readMode === 'output') { process.stdout.write(JSON.stringify({ output: 'from-output' })); process.exit(0); }
  if (mode.readMode === 'jsonNoField') { process.stdout.write(JSON.stringify({ other: 1 })); process.exit(0); }
  process.stdout.write('raw-ansi-output\n');
  process.exit(0);
}

if (sub.startsWith('pane send-text')) {
  process.exit(args.includes('fail-send') || mode.sendTextFail ? 1 : 0);
}

if (sub.startsWith('pane send-keys')) {
  process.exit(args.includes('FailKey') || mode.sendKeysFail ? 1 : 0);
}
process.exit(0);
`)
    process.env.PATH = `${binDirectory}:${originalPath}`

    const setMode = (next: Record<string, unknown>): void => {
      fs.writeFileSync(stateFile, JSON.stringify(next), 'utf8')
    }

    setMode({ listMode: 'fail' })
    expect(await defaultHerdrBridge.listPanes('s1')).toEqual({ available: false, panes: [] })

    setMode({ listMode: 'empty' })
    expect(await defaultHerdrBridge.listPanes('s1')).toEqual({ available: true, panes: [] })

    setMode({ listMode: 'malformed' })
    expect(await defaultHerdrBridge.listPanes('s1')).toEqual({ available: true, panes: [] })

    setMode({ listMode: 'primitive' })
    expect(await defaultHerdrBridge.listPanes('s1')).toEqual({ available: true, panes: [] })

    setMode({ listMode: 'nonArray' })
    expect(await defaultHerdrBridge.listPanes('s1')).toEqual({ available: true, panes: [] })

    setMode({ listMode: 'resultArray' })
    const resultArrayList = await defaultHerdrBridge.listPanes('s1')
    expect(resultArrayList.panes).toEqual([
      { paneId: 'p2', title: 'Term2', agentName: 'agent-2', state: 'busy', cwd: undefined, kind: 'codex' },
    ])

    setMode({ listMode: 'ok' })
    const okList = await defaultHerdrBridge.listPanes('s1')
    expect(okList.panes).toHaveLength(2)
    expect(okList.panes[0]?.paneId).toBe('p1')
    expect(okList.panes[1]?.title).toBe('Term3')

    setMode({ readMode: 'fail' })
    expect(await defaultHerdrBridge.readPaneAnsi('p1', 's1')).toBeNull()

    setMode({ readMode: 'text' })
    expect(await defaultHerdrBridge.readPaneAnsi('p1', 's1')).toBe('from-text')

    setMode({ readMode: 'output' })
    expect(await defaultHerdrBridge.readPaneAnsi('p1', 's1')).toBe('from-output')

    setMode({ readMode: 'jsonNoField' })
    expect(await defaultHerdrBridge.readPaneAnsi('p1', 's1')).toBe('{"other":1}')

    setMode({ readMode: 'raw' })
    expect(await defaultHerdrBridge.readPaneAnsi('p1', 's1')).toBe('raw-ansi-output\n')

    setMode({ sendTextFail: true })
    expect(await defaultHerdrBridge.sendInput('p1', 'ls', 's1')).toBe(false)

    setMode({ sendKeysFail: true })
    expect(await defaultHerdrBridge.sendInput('p1', 'ls', 's1')).toBe(false)

    setMode({})
    expect(await defaultHerdrBridge.sendInput('p1', 'ls', 's1')).toBe(true)
    expect(await defaultHerdrBridge.sendKeys('p1', [], 's1')).toBe(true)
    expect(await defaultHerdrBridge.sendKeys('p1', ['Enter'], 's1')).toBe(true)

    setMode({ sendKeysFail: true })
    expect(await defaultHerdrBridge.sendKeys('p1', ['Enter'], 's1')).toBe(false)
  })

  it('covers web daemon lifecycle, lock validation, stale cleanup, foreground, and runWebCommand', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-web-daemon-')
    backgroundHomes.push(famlrHome)
    const cliEntry = path.resolve(process.cwd(), 'dist', 'cli', 'main.js')

    expect(readWebLock(famlrHome)).toBeUndefined()
    const initialStatus = await webStatus(famlrHome)
    expect(initialStatus.running).toBe(false)
    expect(await webStop(famlrHome)).toEqual({ stopped: false })

    const lockPath = resolveWebLockPath(famlrHome)
    fs.writeFileSync(lockPath, '{bad-json', 'utf8')
    expect(readWebLock(famlrHome)).toBeUndefined()
    const corruptStatus = await webStatus(famlrHome)
    expect(corruptStatus.running).toBe(false)
    expect(fs.existsSync(lockPath)).toBe(false)

    fs.writeFileSync(lockPath, JSON.stringify({ pid: -1, host: '127.0.0.1', port: 99_999, url: '' }), 'utf8')
    expect(readWebLock(famlrHome)).toBeUndefined()
    expect(await webStop(famlrHome)).toEqual({ stopped: false })
    expect(fs.existsSync(lockPath)).toBe(false)

    fs.writeFileSync(lockPath, 'null', 'utf8')
    expect(readWebLock(famlrHome)).toBeUndefined()

    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999_999, host: '0.0.0.0', port: 4399, url: buildLocalUrl('0.0.0.0', 4399) }),
      'utf8',
    )
    const staleStatus = await webStatus(famlrHome)
    expect(staleStatus.running).toBe(false)
    expect(fs.existsSync(lockPath)).toBe(false)

    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999_999, host: '127.0.0.1', port: 4399, url: buildLocalUrl('127.0.0.1', 4399) }),
      'utf8',
    )
    expect(await webStop(famlrHome)).toEqual({ stopped: false })
    expect(fs.existsSync(lockPath)).toBe(false)

    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, host: '0.0.0.0', port: 1, url: buildLocalUrl('0.0.0.0', 1) }),
      'utf8',
    )
    const unreachableStatus = await webStatus(famlrHome)
    expect(unreachableStatus.running).toBe(true)
    expect(unreachableStatus.reachable).toBe(false)
    fs.unlinkSync(lockPath)

    const startResult = await captureStdout(async () =>
      runWebCommand(famlrHome, ['start', '--host', '127.0.0.1', '--port', '0'], cliEntry),
    )
    expect(startResult.code).toBe(0)
    const started = JSON.parse(startResult.stdout) as { running: boolean, pid: number, port: number }
    expect(started.running).toBe(true)
    expect(started.pid).toBeGreaterThan(0)

    const secondStart = await webStartBackground(famlrHome, cliEntry, { host: '127.0.0.1', port: 0 })
    expect(secondStart.pid).toBe(started.pid)

    const statusResult = await captureStdout(async () => runWebCommand(famlrHome, ['status'], cliEntry))
    expect(statusResult.code).toBe(0)
    expect((JSON.parse(statusResult.stdout) as { reachable: boolean }).reachable).toBe(true)

    const restartResult = await captureStdout(async () =>
      runWebCommand(famlrHome, ['restart', '--host', '127.0.0.1', '--port', '0'], cliEntry),
    )
    expect(restartResult.code).toBe(0)
    const restarted = JSON.parse(restartResult.stdout) as { running: boolean, pid: number }
    expect(restarted.running).toBe(true)
    expect(restarted.pid).not.toBe(started.pid)

    const stopResult = await captureStdout(async () => runWebCommand(famlrHome, ['stop'], cliEntry))
    expect(stopResult.code).toBe(0)
    expect((JSON.parse(stopResult.stdout) as { stopped: boolean }).stopped).toBe(true)

    const restartedFresh = await webRestartBackground(famlrHome, cliEntry, { host: '127.0.0.1', port: 0 })
    expect(restartedFresh.running).toBe(true)
    await webStop(famlrHome)

    const fgPromise = captureStdout(async () => runWebForeground(famlrHome, { host: '127.0.0.1', port: 0 }))
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (readWebLock(famlrHome)) {
        break
      }
      await sleep(25)
    }
    expect(readWebLock(famlrHome)?.pid).toBe(process.pid)
    // Overwrite lock with different PID to cover removeWebLock expectedPid mismatch guard
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid + 1000, host: '127.0.0.1', port: 4399, url: buildLocalUrl('127.0.0.1', 4399) }),
      'utf8',
    )
    process.emit('SIGINT', 'SIGINT')
    process.emit('SIGINT', 'SIGINT')
    const fgResult = await fgPromise
    expect(fgResult.code).toBe(0)
    expect(fgResult.stdout).toContain('famlr web listening on')
    fs.unlinkSync(lockPath)

    const defaultFgPromise = captureStdout(async () => runWebCommand(famlrHome, ['--host', '127.0.0.1', '--port', '0'], cliEntry))
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (readWebLock(famlrHome)) {
        break
      }
      await sleep(25)
    }
    process.emit('SIGTERM', 'SIGTERM')
    const defaultFgResult = await defaultFgPromise
    expect(defaultFgResult.code).toBe(0)

    await expect(runWebCommand(famlrHome, ['status', '--extra'], cliEntry)).rejects.toThrow('Unknown web option')
    await expect(runWebCommand(famlrHome, ['stop', '--extra'], cliEntry)).rejects.toThrow('Unknown web option')
    await expect(runWebCommand(famlrHome, ['start', '--host'], cliEntry)).rejects.toThrow('Usage: famlr web')
    await expect(runWebCommand(famlrHome, ['start', '--port', 'bad'], cliEntry)).rejects.toThrow('Invalid --port value')
    await expect(runWebCommand(famlrHome, ['start', '--unknown'], cliEntry)).rejects.toThrow('Unknown web option')

    // Timeout case for webStartBackground using a no-op script
    const noopEntry = path.join(makeTemporaryDirectory('famlr-noop-cli-'), 'noop.mjs')
    fs.writeFileSync(noopEntry, 'process.exit(0)\n', 'utf8')
    await expect(webStartBackground(famlrHome, noopEntry, { host: '127.0.0.1', port: 0 })).rejects.toThrow(
      'Timed out waiting for famlr web to start',
    )

    // Default host/port options branches in webStartBackground and webRestartBackground (using fake CLI binding :0)
    const fakeCliHome = makeTemporaryDirectory('famlr-fake-web-cli-home-')
    backgroundHomes.push(fakeCliHome)
    const fakeCli = path.join(makeTemporaryDirectory('famlr-fake-web-cli-'), 'cli.mjs')
    fs.writeFileSync(
      fakeCli,
      `import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
const homeIndex = process.argv.indexOf('--home')
const home = process.argv[homeIndex + 1]
const server = http.createServer((_req, res) => { res.writeHead(200); res.end('{}') })
server.listen(0, '127.0.0.1', () => {
  const addr = server.address()
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, 'inherited-env.json'), JSON.stringify({
    busToken: process.env.FAMLR_BUS_TOKEN ?? null,
    role: process.env.FAMLR_ROLE ?? null,
    ticketId: process.env.FAMLR_TICKET_ID ?? null,
  }))
  fs.writeFileSync(path.join(home, 'web.lock'), JSON.stringify({
    pid: process.pid,
    host: '127.0.0.1',
    port: addr.port,
    url: 'http://127.0.0.1:' + addr.port,
  }))
})
process.on('SIGTERM', () => { server.close(() => process.exit(0)) })
`,
      'utf8',
    )
    const previousEnvironment = {
      FAMLR_BUS_TOKEN: process.env.FAMLR_BUS_TOKEN,
      FAMLR_ROLE: process.env.FAMLR_ROLE,
      FAMLR_TICKET_ID: process.env.FAMLR_TICKET_ID,
    }
    process.env.FAMLR_BUS_TOKEN = 'executor-leak-token'
    process.env.FAMLR_ROLE = 'executor'
    process.env.FAMLR_TICKET_ID = 'ticket_leak_test'
    try {
      const defaultStarted = await webStartBackground(fakeCliHome, fakeCli)
      expect(defaultStarted.running).toBe(true)
      const inherited = JSON.parse(
        fs.readFileSync(path.join(fakeCliHome, 'inherited-env.json'), 'utf8'),
      ) as { busToken: string | null, role: string | null, ticketId: string | null }
      expect(inherited).toEqual({ busToken: null, role: null, ticketId: null })
    }
    finally {
      for (const [key, value] of Object.entries(previousEnvironment)) {
        if (value === undefined) {
          delete process.env[key]
        }
        else {
          process.env[key] = value
        }
      }
    }
    const defaultRestarted = await webRestartBackground(fakeCliHome, fakeCli)
    expect(defaultRestarted.running).toBe(true)
    const firstStop = await webStop(fakeCliHome)
    expect(firstStop.stopped).toBe(true)
    const defaultFreshRestart = await webRestartBackground(fakeCliHome, fakeCli)
    expect(defaultFreshRestart.running).toBe(true)
    const secondStop = await webStop(fakeCliHome)
    expect(secondStop.stopped).toBe(true)
  }, 20_000)

  it('covers web server API error paths, SSE streams, herdr delta streaming, wiki git, and ticket/control branches', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-web-api-')
    await captureStdout(async () => runCli(['--home', famlrHome, 'init', '--owner-open-id', 'ou_e2e_gap_web']))

    const { binDirectory } = createFakeHerdrBin(String.raw`
const fs = require('node:fs');
const args = process.argv.slice(2);
const sub = args.slice(2).join(' ');
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { step: 0 };

if (sub.startsWith('agent read')) {
  if (args.some(arg => arg.includes('empty-term'))) {
    process.exit(1);
  }
  process.stdout.write('agent-terminal-line-1\n');
  process.exit(0);
}
if (sub.startsWith('pane send-text')) {
  process.exit(args.includes('fail-send') ? 1 : 0);
}
if (sub.startsWith('pane send-keys')) {
  process.exit(args.includes('FailKey') ? 1 : 0);
}
if (sub.startsWith('pane list')) {
  process.stdout.write(JSON.stringify({ panes: [{ pane_id: 'w1:p1', title: 'Worker 1', agent_name: 'worker-1', agent_status: 'idle' }] }));
  process.exit(0);
}
if (sub.startsWith('pane read')) {
  state.step = (state.step || 0) + 1;
  fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
  const base = Array.from({ length: 25 }, (_, i) => 'row-' + i + '-' + 'x'.repeat(20) + '\n').join('');
  if (state.step === 1) {
    process.stdout.write(JSON.stringify({ result: { text: base } }));
  } else if (state.step === 2) {
    process.stdout.write(JSON.stringify({ result: { text: base } }));
  } else if (state.step === 3) {
    process.stdout.write(JSON.stringify({ result: { text: base + 'appended-row\n' } }));
  } else {
    process.stdout.write(JSON.stringify({ result: { text: 'completely-different\n' } }));
  }
  process.exit(0);
}
process.exit(0);
`)
    process.env.PATH = `${binDirectory}:${originalPath}`

    const host = new MockTerminalHost()
    const daemon = new FamlrDaemon({ famlrHome, host, evalWindowMs: 10, passIntervalMs: 5000 })
    runningDaemons.push(daemon)
    await daemon.start()

    const client = new BusClient(daemon.socketPath)

    const noChannelTrigger = await client.submitTrigger({
      source: 'local',
      threads: [{ source: 'local', id: 'no-chan-thread' }],
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'No channel ticket',
    })
    const noChannelTicket = await client.rpc<{ ticketId: string }>({
      method: 'route',
      triggerId: noChannelTrigger.id,
      outcome: { kind: 'accept', title: 'No Channel', scope: 'Test note followup', slug: 'no-chan' },
    })

    const worktreePath = path.join(famlrHome, 'work', `${noChannelTicket.ticketId}-no-chan`)
    fs.mkdirSync(worktreePath, { recursive: true })
    execFileSync('/usr/bin/git', ['init'], { cwd: worktreePath })
    execFileSync('/usr/bin/git', ['config', 'user.email', 'test@famlr.local'], { cwd: worktreePath })
    execFileSync('/usr/bin/git', ['config', 'user.name', 'Test'], { cwd: worktreePath })
    fs.writeFileSync(path.join(worktreePath, 'file.txt'), 'hello\n', 'utf8')
    execFileSync('/usr/bin/git', ['add', 'file.txt'], { cwd: worktreePath })
    fs.writeFileSync(path.join(worktreePath, 'file.txt'), 'hello-unstaged\n', 'utf8')

    // Ticket with channel + committed git diff HEAD
    const chanTrigger = await client.submitTrigger({
      source: 'local',
      threads: [{ source: 'local', id: 'chan-thread' }],
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'Channel ticket',
      channel: { source: 'local', thread: { source: 'local', id: 'chan-thread' } },
    })
    const chanTicket = await client.rpc<{ ticketId: string }>({
      method: 'route',
      triggerId: chanTrigger.id,
      outcome: { kind: 'accept', title: 'Channel Ticket', scope: 'Test channel followup', slug: 'chan-t' },
    })
    const chanWorktree = path.join(famlrHome, 'work', `${chanTicket.ticketId}-chan-t`)
    fs.mkdirSync(chanWorktree, { recursive: true })
    execFileSync('/usr/bin/git', ['init'], { cwd: chanWorktree })
    execFileSync('/usr/bin/git', ['config', 'user.email', 'test@famlr.local'], { cwd: chanWorktree })
    execFileSync('/usr/bin/git', ['config', 'user.name', 'Test'], { cwd: chanWorktree })
    fs.writeFileSync(path.join(chanWorktree, 'a.txt'), 'v1\n', 'utf8')
    execFileSync('/usr/bin/git', ['add', 'a.txt'], { cwd: chanWorktree })
    execFileSync('/usr/bin/git', ['commit', '-m', 'init'], { cwd: chanWorktree })
    fs.writeFileSync(path.join(chanWorktree, 'a.txt'), 'v2\n', 'utf8')

    const endedTrigger = await client.submitTrigger({
      source: 'local',
      threads: [{ source: 'local', id: 'ended-thread' }],
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'Ended ticket',
    })
    const endedTicket = await client.rpc<{ ticketId: string }>({
      method: 'route',
      triggerId: endedTrigger.id,
      outcome: { kind: 'accept', title: 'Ended', scope: 'Will stop', slug: 'ended-t' },
    })
    await client.rpc({
      method: 'policyAction',
      action: 'stopTicket',
      ticketId: endedTicket.ticketId,
      actor: { source: 'local', id: 'web:owner' },
      reason: 'done',
    })

    const server = await startWebServer({
      famlrHome,
      host: '127.0.0.1',
      port: 0,
      herdrSession: 'famlr-e2e-gap-session',
    })
    runningWebServers.push(server)
    const base = server.url

    expect(await fetchStatusCode(`${base}/`)).toBe(200)
    expect(await rawHttpGetStatus(server.port, '/../package.json')).toBe(404)

    expect(await fetchStatusCode(`${base}/api/overview`)).toBe(200)
    expect(await fetchStatusCode(`${base}/api/plugins/panels`)).toBe(200)
    expect(await fetchStatusCode(`${base}/api/tickets`)).toBe(200)
    expect(await fetchStatusCode(`${base}/api/tickets/missing-id`)).toBe(404)

    for (const [method, endpoint] of [
      ['POST', `/api/tickets/${noChannelTicket.ticketId}/unknown`],
      ['DELETE', '/api/tickets'],
      ['DELETE', '/api/goals'],
      ['DELETE', '/api/policy'],
      ['DELETE', '/api/sources'],
      ['GET', '/api/unknown'],
      ['DELETE', '/api/hosts/sessions'],
    ] as const) {
      expect(await fetchStatusCode(`${base}${endpoint}`, { method })).toBe(404)
    }

    const hugeBody = JSON.stringify({ title: 'x'.repeat(1_100_000) })
    expect(await fetchStatusCode(`${base}/api/goals`, { method: 'POST', body: hugeBody })).toBe(413)
    expect(await fetchStatusCode(`${base}/api/goals`, { method: 'POST', body: '[1,2,3]' })).toBe(400)

    const detail = await fetchJsonStatus(`${base}/api/tickets/${noChannelTicket.ticketId}`)
    expect(detail.status).toBe(200)
    expect(detail.body.terminal).toBe('agent-terminal-line-1\n')
    expect(await fetchStatusCode(`${base}/api/tickets/${noChannelTicket.ticketId}/followup`, {
      method: 'POST',
      body: JSON.stringify({ text: ' ' }),
    })).toBe(400)
    expect(await fetchStatusCode(`${base}/api/tickets/${noChannelTicket.ticketId}/followup`, {
      method: 'POST',
      body: JSON.stringify({ text: 123 }),
    })).toBe(400)
    expect(await fetchStatusCode(`${base}/api/tickets/${noChannelTicket.ticketId}/followup`, {
      method: 'POST',
      body: JSON.stringify({ text: 'note text' }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/tickets/${noChannelTicket.ticketId}/stop`, {
      method: 'POST',
      body: JSON.stringify({ reason: ' ' }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/tickets/${noChannelTicket.ticketId}/retry`, { method: 'POST', body: '{}' })).toBe(409)

    const chanDetail = await fetchJsonStatus(`${base}/api/tickets/${chanTicket.ticketId}`)
    expect(chanDetail.status).toBe(200)
    expect(typeof chanDetail.body.diff).toBe('string')
    expect(await fetchStatusCode(`${base}/api/tickets/${chanTicket.ticketId}/followup`, {
      method: 'POST',
      body: JSON.stringify({ text: 'channel followup' }),
    })).toBe(200)

    expect(await fetchStatusCode(`${base}/api/goals`)).toBe(200)
    expect(await fetchStatusCode(`${base}/api/goals`, { method: 'POST', body: JSON.stringify({ title: '  ' }) })).toBe(400)
    expect(await fetchStatusCode(`${base}/api/goals`, {
      method: 'POST',
      body: JSON.stringify({ title: 'Minimal Goal' }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/goals`, {
      method: 'POST',
      body: JSON.stringify({ title: 'Gap Goal', slug: 'gap-goal', id: 'goal_gap_1' }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/goals/goal_gap_1/status`, {
      method: 'POST',
      body: JSON.stringify({ status: 'bad-status' }),
    })).toBe(400)
    expect(await fetchStatusCode(`${base}/api/goals/goal_gap_1/status`, {
      method: 'POST',
      body: JSON.stringify({ status: 'paused', reason: 'hold' }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/goals/goal_gap_1/status`, {
      method: 'POST',
      body: JSON.stringify({ status: 'active' }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/overview`)).toBe(200)

    expect(await fetchStatusCode(`${base}/api/policy`)).toBe(200)
    expect(await fetchStatusCode(`${base}/api/policy`, {
      method: 'POST',
      body: JSON.stringify({ maxWorkers: 5 }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/policy`, {
      method: 'POST',
      body: JSON.stringify({ policy: { maxWorkers: 4 } }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/policy/rollback`, {
      method: 'POST',
      body: JSON.stringify({ revision: 1 }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/policy/rollback`, {
      method: 'POST',
      body: JSON.stringify({ revision: 0 }),
    })).toBe(400)
    expect(await fetchStatusCode(`${base}/api/policy/rollback`, {
      method: 'POST',
      body: JSON.stringify({ revision: 99_999 }),
    })).toBe(404)

    expect(await fetchStatusCode(`${base}/api/sources`)).toBe(200)
    expect(await fetchStatusCode(`${base}/api/sources/cron/toggle`, { method: 'POST', body: '{}' })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/sources/cron/toggle`, {
      method: 'POST',
      body: JSON.stringify({ enabled: true }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/sources/missing-source/toggle`, { method: 'POST', body: '{}' })).toBe(404)

    expect(await fetchStatusCode(`${base}/api/chat`, {
      method: 'POST',
      body: JSON.stringify({ text: 'hello', thread: 'custom-t1', wait: false }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/chat`, {
      method: 'POST',
      body: JSON.stringify({ text: 'hello default thread', wait: false }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/chat`, { method: 'POST', body: '{bad-json' })).toBe(400)

    expect(await fetchStatusCode(`${base}/api/hosts/sessions`)).toBe(200)
    expect(await fetchStatusCode(`${base}/api/hosts/sessions/w1:p1/input`, {
      method: 'POST',
      body: JSON.stringify({ text: 'echo hi', keys: ['Enter'] }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/hosts/sessions/w1:p1/input`, {
      method: 'POST',
      body: JSON.stringify({ keys: ['Enter'] }),
    })).toBe(200)
    expect(await fetchStatusCode(`${base}/api/hosts/sessions/w1:p1/input`, {
      method: 'POST',
      body: JSON.stringify({ text: 'fail-send' }),
    })).toBe(502)
    expect(await fetchStatusCode(`${base}/api/hosts/sessions/w1:p1/input`, {
      method: 'POST',
      body: JSON.stringify({ keys: ['FailKey'] }),
    })).toBe(502)
    expect(await fetchStatusCode(`${base}/api/hosts/sessions/w1:p1/input`, {
      method: 'POST',
      body: JSON.stringify({}),
    })).toBe(400)

    writeConfigWithTerminalInput(famlrHome, false)
    expect(await fetchStatusCode(`${base}/api/hosts/sessions/w1:p1/input`, {
      method: 'POST',
      body: JSON.stringify({ text: 'blocked' }),
    })).toBe(403)

    const herdrSse = await readSseUntil(
      `${base}/api/hosts/sessions/w1:p1/stream`,
      text => text.includes('event: delta') && text.lastIndexOf('event: snapshot') > text.indexOf('event: delta'),
      6000,
    )
    expect(herdrSse).toContain('event: snapshot')
    expect(herdrSse).toContain('event: delta')

    const wikiDirectory = path.join(famlrHome, 'wiki')
    fs.rmSync(wikiDirectory, { recursive: true, force: true })
    const emptyWiki = await fetchJsonStatus(`${base}/api/wiki`)
    expect(emptyWiki.body).toEqual({ files: [] })

    fs.mkdirSync(wikiDirectory, { recursive: true })
    execFileSync('/usr/bin/git', ['init'], { cwd: wikiDirectory })
    execFileSync('/usr/bin/git', ['config', 'user.email', 'test@famlr.local'], { cwd: wikiDirectory })
    execFileSync('/usr/bin/git', ['config', 'user.name', 'Test'], { cwd: wikiDirectory })
    const wikiWrite = await fetchJsonStatus(`${base}/api/wiki/file`, {
      method: 'PUT',
      body: JSON.stringify({ path: 'notes/sub.md', content: '# Sub\n' }),
    })
    expect(wikiWrite.body).toEqual({ ok: true, path: 'notes/sub.md', committed: true })
    const wikiDuplicateWrite = await fetchJsonStatus(`${base}/api/wiki/file`, {
      method: 'PUT',
      body: JSON.stringify({ path: 'notes/sub.md', content: '# Sub\n' }),
    })
    expect(wikiDuplicateWrite.body).toEqual({ ok: true, path: 'notes/sub.md', committed: false })
    const wikiList = await fetchJsonStatus(`${base}/api/wiki`)
    expect(wikiList.body).toEqual({ files: ['notes/sub.md'] })

    const wikiRead = await fetchJsonStatus(`${base}/api/wiki/file?path=notes/sub.md`)
    expect(wikiRead.status).toBe(200)
    expect(wikiRead.body.content).toBe('# Sub\n')

    expect(await fetchStatusCode(`${base}/api/wiki/file?path=`)).toBe(400)
    expect(await fetchStatusCode(`${base}/api/wiki/file?path=../outside.md`)).toBe(400)
    expect(await fetchStatusCode(`${base}/api/wiki/file?path=/etc/passwd`)).toBe(400)
    expect(await fetchStatusCode(`${base}/api/wiki/file?path=.git/config`)).toBe(400)
    expect(await fetchStatusCode(`${base}/api/wiki/file?path=missing.md`)).toBe(404)
    expect(await fetchStatusCode(`${base}/api/wiki/file`, {
      method: 'PUT',
      body: JSON.stringify({ path: 'a.md', content: 123 }),
    })).toBe(400)

    expect(await fetchStatusCode(`${base}/api/logs`)).toBe(200)
    expect(await fetchStatusCode(`${base}/api/logs?target=daemon&lines=10`)).toBe(200)
    expect(await fetchStatusCode(`${base}/api/logs?target=invalid`)).toBe(400)
    expect(await fetchStatusCode(`${base}/api/logs?target=daemon&lines=0`)).toBe(400)

    const overviewSse = await readSseUntil(
      `${base}/api/events`,
      text => text.split('event: overview').length >= 3,
      4500,
    )
    expect(overviewSse).toContain(': connected')
    expect(overviewSse).toContain('event: overview')

    await daemon.stop()
    const errorSse = await readSseUntil(
      `${base}/api/events`,
      text => text.includes('event: error'),
      3000,
    )
    expect(errorSse).toContain('event: error')

    const activeRequest = http.get(`${base}/api/events`)
    activeRequest.on('error', () => {})
    await sleep(50)
    await server.close()
    runningWebServers.pop()
    await expect(server.close()).rejects.toThrow()
    activeRequest.destroy()
  }, 20_000)

  it('covers remaining branches in api-tickets, api-wiki-logs, http-utilities, server, and daemon', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-web-branches-')
    await captureStdout(async () => runCli(['--home', famlrHome, 'init', '--owner-open-id', 'ou_e2e_branches']))

    // 1. http-utilities edge branches: ENOENT, non-zero exit with string stdout/stderr, non-Error sendError, string chunk readJsonBody
    const missingBin = await execCommand('nonexistent-famlr-binary-xyz', [])
    expect(missingBin.exitCode).toBe(1)
    const exitWithOutput = await execCommand(process.execPath, [
      '-e',
      'process.stdout.write("out"); process.stderr.write("err"); process.exit(2)',
    ])
    expect(exitWithOutput).toEqual({ stdout: 'out', stderr: 'err', exitCode: 2 })

    const fakeError = createFakeResponse()
    sendError(fakeError.response, 'string-error')
    expect(fakeError.statusCode()).toBe(500)
    expect(fakeError.body()).toContain('Internal server error')

    const parsedFromString = await readJsonBody(yieldStringJsonChunks())
    expect(parsedFromString).toEqual({ ok: true })

    // 2. isValidWebLock partial invalid fields
    const lockPath = resolveWebLockPath(famlrHome)
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 1.5, host: '127.0.0.1', port: 4310, url: 'u' }), 'utf8')
    expect(readWebLock(famlrHome)).toBeUndefined()
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 123, host: '', port: 4310, url: 'u' }), 'utf8')
    expect(readWebLock(famlrHome)).toBeUndefined()
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 123, host: '127.0.0.1', port: 65_536, url: 'u' }), 'utf8')
    expect(readWebLock(famlrHome)).toBeUndefined()
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 123, host: '127.0.0.1', port: 4310, url: '' }), 'utf8')
    expect(readWebLock(famlrHome)).toBeUndefined()
    fs.unlinkSync(lockPath)

    // 3. Fake herdr that fails agent read and pane read
    const { binDirectory } = createFakeHerdrBin(`
const args = process.argv.slice(2);
const sub = args.slice(2).join(' ');
if (sub.startsWith('agent read') || sub.startsWith('pane read')) {
  process.exit(1);
}
process.exit(0);
`)
    process.env.PATH = `${binDirectory}:${originalPath}`

    const host = new MockTerminalHost()
    const daemon = new FamlrDaemon({ famlrHome, host, evalWindowMs: 10, passIntervalMs: 5000 })
    runningDaemons.push(daemon)
    await daemon.start()

    const client = new BusClient(daemon.socketPath)
    const trigger = await client.submitTrigger({
      source: 'local',
      threads: [{ source: 'local', id: 'branch-t1' }],
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'Branch ticket',
    })
    const accepted = await client.rpc<{ ticketId: string }>({
      method: 'route',
      triggerId: trigger.id,
      outcome: { kind: 'accept', title: 'Branch Ticket', scope: 'Cover branches', slug: 'branch-t' },
    })

    // Report progress (non-inbox) then blocked (inbox) so isInboxTicket covers both includes() branches
    await client.rpc({
      method: 'report',
      ticketId: accepted.ticketId,
      report: { state: 'progress', summary: 'Working', at: new Date().toISOString() },
    })

    // Create static webDir with directory & unknown extension to cover isStaticAssetServed branches
    const webDirectory = makeTemporaryDirectory('famlr-web-assets-')
    fs.mkdirSync(path.join(webDirectory, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(webDirectory, 'index.html'), '<html></html>', 'utf8')
    fs.writeFileSync(path.join(webDirectory, 'style.css'), 'body{}', 'utf8')
    fs.writeFileSync(path.join(webDirectory, 'notes.txt'), 'plain', 'utf8')

    const server = await startWebServer({
      famlrHome,
      host: '127.0.0.1',
      port: 0,
      herdrSession: 'famlr-e2e-branch-session',
      webDir: webDirectory,
    })
    runningWebServers.push(server)
    const base = server.url

    expect(await fetchStatusCode(`${base}/style.css`)).toBe(200)
    expect(await fetchStatusCode(`${base}/`, { method: 'POST' })).toBe(404)
    expect(await fetchStatusCode(`${base}/assets`)).toBe(404)
    expect(await fetchStatusCode(`${base}/notes.txt`)).toBe(404)
    expect(await fetchStatusCode(`${base}/api/overview`, { method: 'POST' })).toBe(404)
    expect(await fetchStatusCode(`${base}/api/tickets`, { method: 'POST' })).toBe(404)
    expect(await fetchStatusCode(`${base}/api/tickets/${accepted.ticketId}/stop`, { method: 'GET' })).toBe(404)
    expect(await fetchStatusCode(`${base}/api/goals/${accepted.ticketId}/status`, { method: 'GET' })).toBe(404)
    expect(await fetchStatusCode(`${base}/api/policy/rollback`, { method: 'GET' })).toBe(404)
    expect(await fetchStatusCode(`${base}/api/sources/cron/toggle`, { method: 'GET' })).toBe(404)
    expect(await fetchStatusCode(`${base}/api/wiki`, { method: 'POST' })).toBe(404)
    expect(await fetchStatusCode(`${base}/api/logs`, { method: 'POST' })).toBe(404)
    expect(await fetchStatusCode(`${base}/api/chat`, { method: 'GET' })).toBe(404)
    expect(await fetchStatusCode(`${base}/api/hosts/sessions`, { method: 'POST' })).toBe(404)
    expect(await fetchStatusCode(`${base}/api/hosts/sessions/p1/input`, { method: 'GET' })).toBe(404)
    expect(await fetchStatusCode(`${base}/api/overview`)).toBe(200)

    await client.rpc({
      method: 'report',
      ticketId: accepted.ticketId,
      report: { state: 'blocked', summary: 'Need owner input', at: new Date().toISOString() },
    })
    expect(await fetchStatusCode(`${base}/api/overview`)).toBe(200)

    // Raw HTTP/1.0 without Host header + server.emit with undefined method/url
    const http10 = await rawHttp10Get(server.port, '/api/overview')
    expect(http10).toContain('200 OK')
    for (const fakeUrl of [
      undefined,
      '/api/events',
      '/api/tickets',
      '/api/goals',
      '/api/policy',
      '/api/sources',
      '/api/wiki',
      '/api/hosts/sessions',
    ]) {
      const fakeExchange = createFakeResponse(fakeUrl)
      if (fakeUrl === '/api/events') {
        fakeExchange.response.end()
      }
      server.server.emit('request', fakeExchange.request, fakeExchange.response)
      await sleep(10)
    }

    // Ticket detail when work/ does not exist, then empty work/
    fs.rmSync(path.join(famlrHome, 'work'), { recursive: true, force: true })
    const noWorkDetail = await fetchJsonStatus(`${base}/api/tickets/${accepted.ticketId}`)
    expect(noWorkDetail.status).toBe(200)
    expect(noWorkDetail.body.terminal).toBeNull()
    expect(noWorkDetail.body.worktreePath).toBeNull()
    expect(noWorkDetail.body.diff).toBeNull()

    fs.mkdirSync(path.join(famlrHome, 'work'), { recursive: true })
    const emptyWorkDetail = await fetchJsonStatus(`${base}/api/tickets/${accepted.ticketId}`)
    expect(emptyWorkDetail.body.worktreePath).toBeNull()

    // Clean git worktree (no diff) -> diff: null, worktreePath: string
    const cleanWorktree = path.join(famlrHome, 'work', `${accepted.ticketId}-branch-t`)
    fs.mkdirSync(cleanWorktree, { recursive: true })
    execFileSync('/usr/bin/git', ['init'], { cwd: cleanWorktree })
    execFileSync('/usr/bin/git', ['config', 'user.email', 'test@famlr.local'], { cwd: cleanWorktree })
    execFileSync('/usr/bin/git', ['config', 'user.name', 'Test'], { cwd: cleanWorktree })
    fs.writeFileSync(path.join(cleanWorktree, 'clean.txt'), 'ok\n', 'utf8')
    execFileSync('/usr/bin/git', ['add', 'clean.txt'], { cwd: cleanWorktree })
    execFileSync('/usr/bin/git', ['commit', '-m', 'init'], { cwd: cleanWorktree })
    const cleanDetail = await fetchJsonStatus(`${base}/api/tickets/${accepted.ticketId}`)
    expect(cleanDetail.body.diff).toBeNull()
    expect(cleanDetail.body.worktreePath).toBe(cleanWorktree)

    // Wiki: non-.md file skipped, write without .git -> committed: false, write over directory -> 500 internalError
    const wikiDirectory = path.join(famlrHome, 'wiki')
    fs.rmSync(wikiDirectory, { recursive: true, force: true })
    fs.mkdirSync(wikiDirectory, { recursive: true })
    fs.writeFileSync(path.join(wikiDirectory, 'ignore.png'), 'png', 'utf8')
    fs.mkdirSync(path.join(wikiDirectory, 'folder-as-file.md'), { recursive: true })
    const noGitWrite = await fetchJsonStatus(`${base}/api/wiki/file`, {
      method: 'PUT',
      body: JSON.stringify({ path: 'plain.md', content: '# Plain\n' }),
    })
    expect(noGitWrite.body).toEqual({ ok: true, path: 'plain.md', committed: false })
    const wikiFilesResult = await fetchJsonStatus(`${base}/api/wiki`)
    expect(wikiFilesResult.body).toEqual({ files: ['plain.md'] })
    expect(await fetchStatusCode(`${base}/api/wiki/file`, {
      method: 'PUT',
      body: JSON.stringify({ content: 'missing path' }),
    })).toBe(400)
    expect(await fetchStatusCode(`${base}/api/wiki/file`, {
      method: 'PUT',
      body: JSON.stringify({ path: 'folder-as-file.md', content: 'boom' }),
    })).toBe(500)

    // Logs invalid NaN lines
    expect(await fetchStatusCode(`${base}/api/logs?target=daemon&lines=abc`)).toBe(400)

    // Herdr pane stream when readPaneAnsi returns null
    const controller = new AbortController()
    const streamResponse = await fetch(`${base}/api/hosts/sessions/p1/stream`, { signal: controller.signal })
    expect(streamResponse.status).toBe(200)
    await sleep(100)
    controller.abort()
  }, 20_000)

  it('covers api-chat compareChatMessages tie-breakers', async () => {
    const sameTime = '2026-11-29T00:00:00.000Z'
    const key = threadKey({ source: 'local', id: 'web-main' })
    const stubClient: Parameters<typeof listChatMessages>[0] = {
      claimOutbox: async () => [],
      settleOutbox: async () => {},
      rpc: async <T = unknown>(request: Record<string, unknown>): Promise<T> => {
        if (request.target === 'triggers') {
          return {
            items: [
              {
                id: 'trg_b',
                source: 'local',
                threads: [{ source: 'local', id: 'web-main' }],
                text: 'second user',
                at: sameTime,
              },
              {
                id: 'trg_a',
                source: 'local',
                threads: [{ source: 'local', id: 'web-main' }],
                text: 'first user',
                at: sameTime,
              },
            ],
            total: 2,
          } as T
        }
        return {
          items: [
            {
              id: 'out_1',
              channelKey: key,
              status: 'sent',
              kind: 'direct_reply',
              createdAt: sameTime,
              message: { text: 'assistant reply' },
            },
          ],
          total: 1,
        } as T
      },
    }

    const result = await listChatMessages(stubClient, 'web-main')
    expect(result.messages.map(message => message.id)).toEqual(['trg_a', 'trg_b', 'out_1'])
  })
})
