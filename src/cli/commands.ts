import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BusClient } from '../bus/client.ts'
import type { Ticket } from '../core/index.ts'
import { FamlrDaemon } from '../daemon/daemon.ts'
import { runCronSourceCli } from '../sources/cron.ts'
import { runFeishuSourceCli } from '../sources/feishu.ts'
import { sendLocalMessage } from '../sources/local.ts'
import {
  openSqliteStore,
  type PageResult,
  type PolicyConfig,
  type SourceRecord,
  type VersionEntry,
} from '../store/index.ts'

export function resolveFamlrHome(homeDir?: string): string {
  return path.resolve(homeDir ?? process.env.FAMLR_HOME ?? path.join(os.homedir(), '.famlr'))
}

export function resolveSocketPath(famlrHome: string): string {
  return process.env.FAMLR_SOCKET ?? path.join(famlrHome, 'famlr.sock')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function tryBusRpc<T>(famlrHome: string, req: Parameters<BusClient['rpc']>[0]): Promise<T | undefined> {
  const socketPath = resolveSocketPath(famlrHome)
  if (!fs.existsSync(socketPath)) return undefined
  const client = new BusClient(socketPath)
  try {
    return await client.rpc<T>(req)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ECONNREFUSED') {
      return undefined
    }
    throw err
  }
}

function withStore<T>(famlrHome: string, fn: (store: ReturnType<typeof openSqliteStore>) => T): T {
  const dbPath = path.join(famlrHome, 'state.db')
  const store = openSqliteStore(dbPath)
  try {
    return fn(store)
  } finally {
    store.close()
  }
}

export async function runSendCommand(opts: {
  famlrHome: string
  text: string
  threadId?: string
  wait?: boolean
  timeoutMs?: number
}): Promise<{ triggerId: string; replies: string[] }> {
  const client = new BusClient(resolveSocketPath(opts.famlrHome))
  return sendLocalMessage(client, opts.text, {
    threadId: opts.threadId,
    waitTimeoutMs: opts.wait === false ? 0 : (opts.timeoutMs ?? 15_000),
  })
}

export async function ticketsList(famlrHome: string, ended?: boolean): Promise<PageResult<Ticket>> {
  const rpcRes = await tryBusRpc<PageResult<Ticket>>(famlrHome, {
    method: 'query',
    target: 'tickets',
    ...(ended !== undefined ? { ended } : {}),
  })
  if (rpcRes) return rpcRes
  return withStore(famlrHome, (store) => store.query.tickets({ ended }))
}

export async function ticketsShow(famlrHome: string, id: string): Promise<Ticket> {
  const rpcRes = await tryBusRpc<Ticket>(famlrHome, {
    method: 'query',
    target: 'ticket',
    id,
  })
  if (rpcRes) return rpcRes
  return withStore(famlrHome, (store) => {
    const ticket = store.tickets.get(id)
    if (!ticket) throw new Error(`Unknown ticket: ${id}`)
    return ticket
  })
}

export async function ticketsStop(famlrHome: string, id: string, reason?: string): Promise<unknown> {
  const client = new BusClient(resolveSocketPath(famlrHome))
  return client.rpc({
    method: 'policyAction',
    action: 'stopTicket',
    ticketId: id,
    reason,
  })
}

export async function ticketsRetry(famlrHome: string, id: string): Promise<unknown> {
  const client = new BusClient(resolveSocketPath(famlrHome))
  return client.rpc({
    method: 'policyAction',
    action: 'retryTicket',
    ticketId: id,
  })
}

export async function sourcesList(famlrHome: string): Promise<SourceRecord[]> {
  const rpcRes = await tryBusRpc<{ items: SourceRecord[] }>(famlrHome, {
    method: 'query',
    target: 'sources',
  })
  if (rpcRes) return rpcRes.items
  return withStore(famlrHome, (store) => store.sources.list())
}

export async function sourcesShow(famlrHome: string, id: string): Promise<SourceRecord> {
  const items = await sourcesList(famlrHome)
  const found = items.find((s) => s.id === id)
  if (!found) throw new Error(`Unknown source: ${id}`)
  return found
}

export function sourcesLogs(famlrHome: string, id: string, lines = 100): string {
  const safeLines = Math.max(1, Math.floor(lines))
  const logPath = path.join(famlrHome, 'logs', 'sources', `${id}.log`)
  if (!fs.existsSync(logPath)) {
    return ''
  }
  const content = fs.readFileSync(logPath, 'utf8')
  const split = content.split('\n')
  return split.slice(-safeLines).join('\n')
}

async function setSourceEnabled(famlrHome: string, id: string, enabled: boolean): Promise<SourceRecord> {
  const existing = await sourcesShow(famlrHome, id)
  const updated: SourceRecord = { ...existing, enabled }
  const rpcRes = await tryBusRpc<{ ok: true; source: SourceRecord }>(famlrHome, {
    method: 'configure',
    target: 'source',
    source: updated,
  })
  if (rpcRes) return rpcRes.source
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
  const rpcRes = await tryBusRpc<VersionEntry<PolicyConfig> | null>(famlrHome, {
    method: 'query',
    target: 'policy',
  })
  if (rpcRes) return rpcRes
  return withStore(famlrHome, (store) => {
    const current = store.policyVersions.current()
    if (!current) throw new Error('Policy has not been initialized; run `famlr init` first.')
    return current
  })
}

export function policyHistory(famlrHome: string, limit = 20): VersionEntry<PolicyConfig>[] {
  return withStore(famlrHome, (store) => store.policyVersions.history(limit))
}

async function updatePolicy(
  famlrHome: string,
  updater: (prev: PolicyConfig) => PolicyConfig,
  actor: string,
): Promise<VersionEntry<PolicyConfig>> {
  const current = await policyShow(famlrHome)
  const next = updater(current.value)
  const rpcRes = await tryBusRpc<VersionEntry<PolicyConfig>>(famlrHome, {
    method: 'configure',
    target: 'policy',
    policy: next,
    actor,
  })
  if (rpcRes) return rpcRes
  return withStore(famlrHome, (store) => store.policyVersions.save(next, actor))
}

export async function policyPause(famlrHome: string): Promise<VersionEntry<PolicyConfig>> {
  return updatePolicy(famlrHome, (prev) => ({ ...prev, paused: true }), 'cli:pause')
}

export async function policyResume(famlrHome: string): Promise<VersionEntry<PolicyConfig>> {
  return updatePolicy(famlrHome, (prev) => ({ ...prev, paused: false }), 'cli:resume')
}

export async function policyRollback(famlrHome: string, revision: number): Promise<VersionEntry<PolicyConfig>> {
  const history = policyHistory(famlrHome, 500)
  const target = history.find((entry) => entry.revision === revision)
  if (!target) {
    throw new Error(`Unknown policy revision: ${revision}`)
  }
  const rpcRes = await tryBusRpc<VersionEntry<PolicyConfig>>(famlrHome, {
    method: 'configure',
    target: 'policy',
    policy: target.value,
    actor: `cli:rollback:${revision}`,
  })
  if (rpcRes) return rpcRes
  return withStore(famlrHome, (store) => store.policyVersions.rollback(revision, `cli:rollback:${revision}`))
}

export async function daemonStatus(famlrHome: string): Promise<Record<string, unknown>> {
  const rpcRes = await tryBusRpc<Record<string, unknown>>(famlrHome, { method: 'daemonStatus' })
  if (rpcRes) return { running: true, ...rpcRes }

  const lockPath = path.join(famlrHome, 'famlr.lock')
  let pid: number | undefined
  if (fs.existsSync(lockPath)) {
    const raw = Number(fs.readFileSync(lockPath, 'utf8').trim())
    if (isProcessAlive(raw)) pid = raw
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
    let stopping = false
    const shutdown = () => {
      if (stopping) return
      stopping = true
      void daemon.stop().finally(resolve)
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  })
}

export async function daemonStartBackground(famlrHome: string, cliEntryPath: string): Promise<Record<string, unknown>> {
  const current = await daemonStatus(famlrHome)
  if (current.running) {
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
  } finally {
    fs.closeSync(logFd)
  }

  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const status = await daemonStatus(famlrHome)
    if (status.running) {
      return status
    }
    await sleep(50)
  }
  throw new Error('Timed out waiting for famlr daemon to start')
}

export async function daemonStop(famlrHome: string): Promise<{ stopped: boolean; pid?: number }> {
  const lockPath = path.join(famlrHome, 'famlr.lock')
  if (!fs.existsSync(lockPath)) {
    return { stopped: false }
  }
  const pid = Number(fs.readFileSync(lockPath, 'utf8').trim())
  if (!isProcessAlive(pid)) {
    try {
      fs.unlinkSync(lockPath)
    } catch {
      // ignore
    }
    return { stopped: false }
  }
  process.kill(pid, 'SIGTERM')
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return { stopped: true, pid }
    }
    await sleep(50)
  }
  throw new Error(`Timed out waiting for daemon pid ${pid} to exit`)
}

export async function attachAgent(target = 'main', sessionName = 'famlr'): Promise<number> {
  const agentName =
    target === 'main' ? 'famlr-main' : target.startsWith('worker-') ? target : `worker-${target}`
  return new Promise<number>((resolve, reject) => {
    const child = spawn('herdr', ['--session', sessionName, 'agent', 'attach', agentName], {
      stdio: 'inherit',
    })
    child.once('error', reject)
    child.once('exit', (code) => resolve(code ?? 0))
  })
}

function extractSessionIdFromJson(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const candidate = parsed.session_id ?? parsed.sessionId ?? parsed['thread-id'] ?? parsed.threadId
    return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined
  } catch {
    return undefined
  }
}

async function readOptionalStdin(timeoutMs = 50): Promise<string> {
  if (process.stdin.isTTY) return ''
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.stdin.off('data', onData)
      process.stdin.off('end', onEnd)
      process.stdin.off('error', onEnd)
      resolve(Buffer.concat(chunks).toString('utf8'))
    }
    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    }
    const onEnd = () => finish()
    const timer = setTimeout(finish, timeoutMs)
    process.stdin.on('data', onData)
    process.stdin.once('end', onEnd)
    process.stdin.once('error', onEnd)
    process.stdin.resume()
  })
}

export async function runInternalCommand(
  famlrHome: string,
  subcommand: string,
  args: string[],
): Promise<number> {
  switch (subcommand) {
    case 'hook-event': {
      let agentName = 'famlr-main'
      let event = 'stop'
      let sessionId: string | undefined
      const positional: string[] = []
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '--agent' && args[i + 1]) {
          agentName = args[i + 1]
          i += 1
        } else if (args[i] === '--event' && args[i + 1]) {
          event = args[i + 1]
          i += 1
        } else if (args[i] === '--session-id' && args[i + 1]) {
          sessionId = args[i + 1]
          i += 1
        } else {
          positional.push(args[i])
        }
      }
      if (!sessionId) {
        for (const arg of positional) {
          sessionId = extractSessionIdFromJson(arg)
          if (sessionId) break
        }
      }
      if (!sessionId) {
        const stdinText = await readOptionalStdin()
        if (stdinText) {
          sessionId = extractSessionIdFromJson(stdinText)
        }
      }
      const client = new BusClient(resolveSocketPath(famlrHome))
      await client.rpc({
        method: 'hookEvent',
        event: {
          agentName,
          event,
          ...(sessionId ? { sessionId } : {}),
          at: new Date().toISOString(),
        },
      })
      return 0
    }
    case 'source-cron':
      return runCronSourceCli(args)
    case 'source-feishu':
      return runFeishuSourceCli(args)
    default:
      throw new Error(`Unknown internal command: ${subcommand}`)
  }
}
