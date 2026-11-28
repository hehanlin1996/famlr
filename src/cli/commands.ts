import type { Goal, GoalStatus, Ticket } from '../core/index.ts'
import type { GoalCascadeResult, PageResult, PolicyConfig, SourceRecord, VersionEntry } from '../store/index.ts'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { resolveHerdrSessionName } from '../agent/terminal-host.ts'
import { BusClient } from '../bus/client.ts'
import { FamlrDaemon } from '../daemon/daemon.ts'
import { runCronSourceCli } from '../sources/cron.ts'
import { runFeishuSourceCli } from '../sources/feishu.ts'
import { sendLocalMessage } from '../sources/local.ts'
import {
  openSqliteStore,
  resolveGoalOrThrow,
  updateGoalStatusOffline,
} from '../store/index.ts'

export function resolveFamlrHome(homeDirectory?: string): string {
  return path.resolve(homeDirectory ?? process.env.FAMLR_HOME ?? path.join(os.homedir(), '.famlr'))
}

export function resolveSocketPath(famlrHome: string): string {
  return process.env.FAMLR_SOCKET ?? path.join(famlrHome, 'famlr.sock')
}

async function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0)
    return false
  try {
    process.kill(pid, 0)
    return true
  }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function resolveExecutable(command: string): string | undefined {
  const pathValue = process.env.PATH ?? ''
  for (const directory of pathValue.split(path.delimiter)) {
    if (directory === '') {
      continue
    }
    const candidate = path.join(directory, command)
    if (fs.existsSync(candidate)) {
      return candidate
    }
  }
  return undefined
}

async function tryBusRpc<T>(famlrHome: string, request: Parameters<BusClient['rpc']>[0]): Promise<T | undefined> {
  const socketPath = resolveSocketPath(famlrHome)
  if (!fs.existsSync(socketPath))
    return undefined
  const client = new BusClient(socketPath)
  try {
    return await client.rpc<T>(request)
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ECONNREFUSED') {
      return undefined
    }
    throw error
  }
}

function withStore<T>(famlrHome: string, function_: (store: ReturnType<typeof openSqliteStore>) => T): T {
  const databasePath = path.join(famlrHome, 'state.db')
  const store = openSqliteStore(databasePath)
  try {
    return function_(store)
  }
  finally {
    store.close()
  }
}

export async function runSendCommand(options: {
  famlrHome: string
  text: string
  threadId?: string
  wait?: boolean
  timeoutMs?: number
}): Promise<{ triggerId: string, replies: string[] }> {
  const client = new BusClient(resolveSocketPath(options.famlrHome))
  return sendLocalMessage(client, options.text, {
    threadId: options.threadId,
    waitTimeoutMs: options.wait === false ? 0 : (options.timeoutMs ?? 60_000),
  })
}

export async function ticketsList(famlrHome: string, isEnded?: boolean): Promise<PageResult<Ticket>> {
  const rpcResponse = await tryBusRpc<PageResult<Ticket>>(famlrHome, {
    method: 'query',
    target: 'tickets',
    ...((isEnded !== undefined) && { ended: isEnded }),
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, store => store.query.tickets({ ended: isEnded }))
}

export async function ticketsShow(famlrHome: string, id: string): Promise<Ticket> {
  const rpcResponse = await tryBusRpc<Ticket>(famlrHome, {
    method: 'query',
    target: 'ticket',
    id,
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, (store) => {
    const ticket = store.tickets.get(id)
    if (!ticket)
      throw new Error(`Unknown ticket: ${id}`)
    return ticket
  })
}

export async function ticketsStop(famlrHome: string, id: string, reason?: string): Promise<unknown> {
  const client = new BusClient(resolveSocketPath(famlrHome))
  return client.rpc({
    method: 'policyAction',
    action: 'stopTicket',
    ticketId: id,
    actor: { source: 'local', id: 'cli:owner' },
    reason,
  })
}

export async function ticketsRetry(famlrHome: string, id: string): Promise<unknown> {
  const client = new BusClient(resolveSocketPath(famlrHome))
  return client.rpc({
    method: 'policyAction',
    action: 'retryTicket',
    ticketId: id,
    actor: { source: 'local', id: 'cli:owner' },
  })
}

export async function goalsList(famlrHome: string, status?: GoalStatus): Promise<{ items: Goal[] }> {
  const rpcResponse = await tryBusRpc<{ items: Goal[] }>(famlrHome, {
    method: 'goals',
    action: 'list',
    ...((status !== undefined) && { status }),
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, store => ({ items: store.goals.list(status === undefined ? undefined : { status }) }))
}

export async function goalsShow(famlrHome: string, idOrSlug: string): Promise<Goal> {
  const rpcResponse = await tryBusRpc<Goal>(famlrHome, {
    method: 'goals',
    action: 'get',
    id: idOrSlug,
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, store => resolveGoalOrThrow(store, idOrSlug))
}

export async function goalsUpdateStatus(
  famlrHome: string,
  idOrSlug: string,
  ...rest: [status: GoalStatus, reason?: string]
): Promise<GoalCascadeResult> {
  const [status, reason] = rest
  const rpcResponse = await tryBusRpc<GoalCascadeResult>(famlrHome, {
    method: 'goals',
    action: 'updateStatus',
    id: idOrSlug,
    status,
    ...((reason !== undefined) && { reason }),
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, store => updateGoalStatusOffline({ store, idOrSlug, status, reason }))
}

export async function sourcesList(famlrHome: string): Promise<SourceRecord[]> {
  const rpcResponse = await tryBusRpc<{ items: SourceRecord[] }>(famlrHome, {
    method: 'query',
    target: 'sources',
  })
  if (rpcResponse)
    return rpcResponse.items
  return withStore(famlrHome, store => store.sources.list())
}

export async function sourcesShow(famlrHome: string, id: string): Promise<SourceRecord> {
  const items = await sourcesList(famlrHome)
  const found = items.find(s => s.id === id)
  if (!found)
    throw new Error(`Unknown source: ${id}`)
  return found
}

export function readLastLogLines(logPath: string, lines = 100): string {
  if (!fs.existsSync(logPath)) {
    return ''
  }
  const safeLines = Math.max(1, Math.floor(lines))
  const content = fs.readFileSync(logPath, 'utf8')
  if (content === '') {
    return ''
  }
  const normalized = content.endsWith('\n') ? content.slice(0, -1) : content
  return normalized.split('\n').slice(-safeLines).join('\n')
}

export function resolveLogPath(famlrHome: string, target: string): string {
  if (target === 'daemon') {
    return path.join(famlrHome, 'logs', 'daemon.log')
  }
  return path.join(famlrHome, 'logs', 'sources', `${target}.log`)
}

function parsePositiveInteger(raw: string | undefined, flag: string): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flag} value: ${raw ?? ''}`)
  }
  return Math.floor(parsed)
}

export function parseLogsArguments(arguments_: string[]): {
  target: string
  lines: number
  follow: boolean
} {
  let target = 'daemon'
  let hasTarget = false
  let lines = 100
  let isFollow = false

  for (let index = 0; index < arguments_.length; index += 1) {
    const token = arguments_[index]
    if (token === '-f' || token === '--follow') {
      isFollow = true
      continue
    }
    if (token === '--lines' || token === '-n') {
      lines = parsePositiveInteger(arguments_.at(index + 1), token)
      index += 1
      continue
    }
    if (!hasTarget && !token.startsWith('-')) {
      target = token
      hasTarget = true
    }
  }

  return { target, lines, follow: isFollow }
}

function readNewLogBytes(logPath: string, offset: number): { chunk: string, nextOffset: number } {
  if (!fs.existsSync(logPath)) {
    return { chunk: '', nextOffset: 0 }
  }
  const stat = fs.statSync(logPath)
  const start = stat.size < offset ? 0 : offset
  if (stat.size <= start) {
    return { chunk: '', nextOffset: start }
  }
  const length = stat.size - start
  const buffer = Buffer.alloc(length)
  const fd = fs.openSync(logPath, 'r')
  try {
    fs.readSync(fd, buffer, 0, length, start)
  }
  finally {
    fs.closeSync(fd)
  }
  return { chunk: buffer.toString('utf8'), nextOffset: stat.size }
}

export async function followLogFile(
  logPath: string,
  options?: { lines?: number, signal?: AbortSignal, write?: (text: string) => void },
): Promise<void> {
  const write = options?.write ?? ((text: string) => process.stdout.write(text))
  const initial = readLastLogLines(logPath, options?.lines ?? 100)
  if (initial !== '') {
    write(`${initial}\n`)
  }
  let offset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0

  const flush = (): void => {
    const { chunk, nextOffset } = readNewLogBytes(logPath, offset)
    offset = nextOffset
    if (chunk !== '') {
      write(chunk)
    }
  }

  await new Promise<void>((resolve) => {
    const timer = setInterval(flush, 250)
    let watcher: fs.FSWatcher | undefined
    const logDirectory = path.dirname(logPath)
    if (fs.existsSync(logDirectory)) {
      watcher = fs.watch(logDirectory, (_eventType, filename) => {
        if (filename === null || filename === path.basename(logPath)) {
          flush()
        }
      })
    }

    const cleanup = (): void => {
      clearInterval(timer)
      watcher?.close()
      process.off('SIGINT', cleanup)
      options?.signal?.removeEventListener('abort', cleanup)
      resolve()
    }

    if (options?.signal?.aborted === true) {
      cleanup()
      return
    }
    process.once('SIGINT', cleanup)
    options?.signal?.addEventListener('abort', cleanup, { once: true })
  })
}

export async function runLogsCommand(famlrHome: string, arguments_: string[]): Promise<void> {
  const parsed = parseLogsArguments(arguments_)
  const logPath = resolveLogPath(famlrHome, parsed.target)
  if (parsed.follow) {
    await followLogFile(logPath, { lines: parsed.lines })
    return
  }
  const output = readLastLogLines(logPath, parsed.lines)
  if (output !== '') {
    process.stdout.write(`${output}\n`)
  }
}

export function sourcesLogs(famlrHome: string, id: string, lines = 100): string {
  return readLastLogLines(resolveLogPath(famlrHome, id), lines)
}

async function setSourceEnabled(famlrHome: string, id: string, isEnabled: boolean): Promise<SourceRecord> {
  const existing = await sourcesShow(famlrHome, id)
  const updated: SourceRecord = { ...existing, enabled: isEnabled }
  const rpcResponse = await tryBusRpc<{ ok: true, source: SourceRecord }>(famlrHome, {
    method: 'configure',
    target: 'source',
    source: updated,
  })
  if (rpcResponse)
    return rpcResponse.source
  return withStore(famlrHome, (store) => {
    store.sources.save(updated)
    return updated
  })
}

export async function sourcesEnable(famlrHome: string, id: string): Promise<SourceRecord> {
  return setSourceEnabled(famlrHome, id, true)
}

export async function sourcesDisable(famlrHome: string, id: string): Promise<SourceRecord> {
  return setSourceEnabled(famlrHome, id, false)
}

export async function policyShow(famlrHome: string): Promise<VersionEntry<PolicyConfig>> {
  const rpcResponse = await tryBusRpc<VersionEntry<PolicyConfig> | null>(famlrHome, {
    method: 'query',
    target: 'policy',
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, (store) => {
    const current = store.policyVersions.current()
    if (!current)
      throw new Error('Policy has not been initialized; run `famlr init` first.')
    return current
  })
}

export function policyHistory(famlrHome: string, limit = 20): VersionEntry<PolicyConfig>[] {
  return withStore(famlrHome, store => store.policyVersions.history(limit))
}

async function updatePolicy(
  famlrHome: string,
  updater: (previous: PolicyConfig) => PolicyConfig,
  actor: string,
): Promise<VersionEntry<PolicyConfig>> {
  const current = await policyShow(famlrHome)
  const next = updater(current.value)
  const rpcResponse = await tryBusRpc<VersionEntry<PolicyConfig>>(famlrHome, {
    method: 'configure',
    target: 'policy',
    policy: next,
    actor,
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, store => store.policyVersions.save(next, actor))
}

export async function policyPause(famlrHome: string): Promise<VersionEntry<PolicyConfig>> {
  return updatePolicy(famlrHome, previous => ({ ...previous, paused: true }), 'cli:pause')
}

export async function policyResume(famlrHome: string): Promise<VersionEntry<PolicyConfig>> {
  return updatePolicy(famlrHome, previous => ({ ...previous, paused: false }), 'cli:resume')
}

export async function policyRollback(famlrHome: string, revision: number): Promise<VersionEntry<PolicyConfig>> {
  const history = policyHistory(famlrHome, 500)
  const target = history.find(entry => entry.revision === revision)
  if (!target) {
    throw new Error(`Unknown policy revision: ${revision}`)
  }
  const rpcResponse = await tryBusRpc<VersionEntry<PolicyConfig>>(famlrHome, {
    method: 'configure',
    target: 'policy',
    policy: target.value,
    actor: `cli:rollback:${revision}`,
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, store => store.policyVersions.rollback(revision, `cli:rollback:${revision}`))
}

export async function daemonStatus(famlrHome: string): Promise<Record<string, unknown>> {
  const rpcResponse = await tryBusRpc<Record<string, unknown>>(famlrHome, { method: 'daemonStatus' })
  if (rpcResponse)
    return { running: true, ...rpcResponse }

  const lockPath = path.join(famlrHome, 'famlr.lock')
  let pid: number | undefined
  if (fs.existsSync(lockPath)) {
    const raw = Number(fs.readFileSync(lockPath, 'utf8').trim())
    if (isProcessAlive(raw))
      pid = raw
  }
  return {
    running: false,
    pid: pid ?? null,
    famlrHome,
    socketPath: resolveSocketPath(famlrHome),
  }
}

export async function daemonStartForeground(famlrHome: string): Promise<void> {
  const daemon = new FamlrDaemon({ famlrHome })
  await daemon.start()
  await new Promise<void>((resolve) => {
    let isStopping = false
    const shutdown = (): void => {
      if (isStopping)
        return
      isStopping = true
      void daemon.stop().finally(resolve)
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  })
}

export async function daemonStartBackground(famlrHome: string, cliEntryPath: string): Promise<Record<string, unknown>> {
  const current = await daemonStatus(famlrHome)
  if (current.running === true) {
    return current
  }

  fs.mkdirSync(path.join(famlrHome, 'logs'), { recursive: true })
  const logFd = fs.openSync(path.join(famlrHome, 'logs', 'daemon.log'), 'a')
  try {
    const child = spawn(
      process.execPath,
      [cliEntryPath, '--home', famlrHome, 'daemon', 'start', '--foreground'],
      {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: { ...process.env, FAMLR_HOME: famlrHome },
      },
    )
    child.unref()
  }
  finally {
    fs.closeSync(logFd)
  }

  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const status = await daemonStatus(famlrHome)
    if (status.running === true) {
      return status
    }
    await sleep(50)
  }
  throw new Error('Timed out waiting for famlr daemon to start')
}

export async function daemonStop(famlrHome: string): Promise<{ stopped: boolean, pid?: number }> {
  const lockPath = path.join(famlrHome, 'famlr.lock')
  if (!fs.existsSync(lockPath)) {
    return { stopped: false }
  }
  const pid = Number(fs.readFileSync(lockPath, 'utf8').trim())
  if (!isProcessAlive(pid)) {
    try {
      fs.unlinkSync(lockPath)
    }
    catch {
      // ignore
    }
    return { stopped: false }
  }
  process.kill(pid, 'SIGTERM')
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return { stopped: true, pid }
    }
    await sleep(50)
  }
  throw new Error(`Timed out waiting for daemon pid ${pid} to exit`)
}

export async function attachAgent(target = 'main', sessionName?: string): Promise<number> {
  const resolvedSession = resolveHerdrSessionName(sessionName)
  let agentName = `worker-${target}`
  if (target === 'main') {
    agentName = 'famlr-main'
  }
  else if (target.startsWith('worker-')) {
    agentName = target
  }
  const herdrBin = resolveExecutable('herdr')
  if (herdrBin === undefined) {
    throw new Error('herdr executable not found in PATH')
  }
  return new Promise<number>((resolve, reject) => {
    const child = spawn(herdrBin, ['--session', resolvedSession, 'agent', 'attach', agentName], {
      stdio: 'inherit',
    })
    child.once('error', reject)
    child.once('exit', code => resolve(code ?? 0))
  })
}

function extractSessionIdFromJson(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{'))
    return undefined
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const candidate = parsed.session_id
      ?? parsed.sessionId
      ?? parsed['thread-id']
      ?? parsed.threadId
      ?? parsed.conversationId
      ?? parsed.conversation_id
    return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined
  }
  catch {
    return undefined
  }
}

async function readOptionalStdin(timeoutMs = 50): Promise<string> {
  if (process.stdin.isTTY)
    return ''
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let isSettled = false
    let timer: NodeJS.Timeout | undefined

    const onData = (chunk: Buffer | string): void => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    }

    const finish = (): void => {
      if (isSettled)
        return
      isSettled = true
      if (timer) {
        clearTimeout(timer)
      }
      process.stdin.off('data', onData)
      process.stdin.off('end', finish)
      process.stdin.off('error', finish)
      resolve(Buffer.concat(chunks).toString('utf8'))
    }

    timer = setTimeout(finish, timeoutMs)
    process.stdin.on('data', onData)
    process.stdin.once('end', finish)
    process.stdin.once('error', finish)
    process.stdin.resume()
  })
}

const HOOK_EVENT_FLAGS = new Map<string, 'agentName' | 'event' | 'sessionId'>([
  ['--agent', 'agentName'],
  ['--event', 'event'],
  ['--session-id', 'sessionId'],
])

function parseHookEventArguments(arguments_: string[]): {
  agentName: string
  event: string
  sessionId?: string
  positional: string[]
} {
  const result: {
    agentName: string
    event: string
    sessionId?: string
    positional: string[]
  } = {
    agentName: 'famlr-main',
    event: 'stop',
    positional: [],
  }
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]
    const field = HOOK_EVENT_FLAGS.get(argument)
    const nextArgument = arguments_.at(index + 1)
    if (field !== undefined && nextArgument !== undefined && nextArgument !== '') {
      result[field] = nextArgument
      index += 1
    }
    else {
      result.positional.push(argument)
    }
  }
  return result
}

async function resolveHookSessionId(
  explicitSessionId: string | undefined,
  positional: string[],
): Promise<string | undefined> {
  if (explicitSessionId !== undefined && explicitSessionId !== '') {
    return explicitSessionId
  }
  for (const argument of positional) {
    const extracted = extractSessionIdFromJson(argument)
    if (extracted !== undefined && extracted !== '') {
      return extracted
    }
  }
  const stdinText = await readOptionalStdin()
  if (stdinText !== '') {
    return extractSessionIdFromJson(stdinText)
  }
  return undefined
}

async function runHookEventCommand(famlrHome: string, arguments_: string[]): Promise<number> {
  const parsed = parseHookEventArguments(arguments_)
  const sessionId = await resolveHookSessionId(parsed.sessionId, parsed.positional)
  const client = new BusClient(resolveSocketPath(famlrHome))
  await client.rpc({
    method: 'hookEvent',
    event: {
      agentName: parsed.agentName,
      event: parsed.event,
      ...(sessionId !== undefined && sessionId !== '' && { sessionId }),
      at: new Date().toISOString(),
    },
  })
  process.stdout.write('{}\n')
  return 0
}

function buildInternalSourceArguments(famlrHome: string, arguments_: string[]): string[] {
  if (famlrHome !== '') {
    process.env.FAMLR_HOME = famlrHome
  }
  const hasSocket = arguments_.includes('--socket') || arguments_.some(argument => argument.startsWith('--socket='))
  if (hasSocket || famlrHome === '') {
    return arguments_
  }
  return ['--socket', resolveSocketPath(famlrHome), ...arguments_]
}

export async function runInternalCommand(
  famlrHome: string,
  subcommand: string,
  arguments_: string[],
): Promise<number> {
  switch (subcommand) {
    case 'hook-event': {
      return runHookEventCommand(famlrHome, arguments_)
    }
    case 'source-cron': {
      return runCronSourceCli(buildInternalSourceArguments(famlrHome, arguments_))
    }
    case 'source-feishu': {
      return runFeishuSourceCli(buildInternalSourceArguments(famlrHome, arguments_))
    }
    default: {
      throw new Error(`Unknown internal command: ${subcommand}`)
    }
  }
}
