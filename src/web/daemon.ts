import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { loadFamlrConfig } from '../config/index.ts'
import { assertWebBindAllowed, WEB_AUTH_ENV_VAR } from '../shared/permissions.ts'
import { isProcessAlive, sleep, stripAgentEnvironment } from '../shared/runtime.ts'
import { resolveConfiguredWebAuthToken, startWebServer } from './server.ts'

export interface WebLockData {
  pid: number
  host: string
  port: number
  url: string
}

export interface WebStatusResult {
  running: boolean
  pid: number | null
  host: string | null
  port: number | null
  url: string | null
  famlrHome: string
  reachable?: boolean
}

export interface WebDaemonOptions {
  host?: string
  port?: number
  authToken?: string
}

const DEFAULT_WEB_HOST = '127.0.0.1'
const DEFAULT_WEB_PORT = 4310
const START_TIMEOUT_MS = 5000
const STOP_TIMEOUT_MS = 10_000
const PROBE_TIMEOUT_MS = 500

export function resolveWebLockPath(famlrHome: string): string {
  return path.join(famlrHome, 'web.lock')
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isValidWebLock(value: unknown): value is WebLockData {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const candidate = value as Record<string, unknown>
  return (
    isPositiveSafeInt(candidate.pid)
    && isNonEmptyString(candidate.host)
    && isPositiveSafeInt(candidate.port)
    && candidate.port <= 65_535
    && isNonEmptyString(candidate.url)
  )
}

export function readWebLock(famlrHome: string): WebLockData | undefined {
  const lockPath = resolveWebLockPath(famlrHome)
  if (!fs.existsSync(lockPath)) {
    return undefined
  }
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
    return isValidWebLock(parsed) ? parsed : undefined
  }
  catch {
    return undefined
  }
}

function writeWebLock(famlrHome: string, data: WebLockData): void {
  fs.mkdirSync(famlrHome, { recursive: true })
  fs.writeFileSync(resolveWebLockPath(famlrHome), `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

function removeWebLock(famlrHome: string, expectedPid?: number): void {
  const lockPath = resolveWebLockPath(famlrHome)
  if (expectedPid !== undefined) {
    const current = readWebLock(famlrHome)
    if (current && current.pid !== expectedPid) {
      return
    }
  }
  try {
    fs.unlinkSync(lockPath)
  }
  catch {
    // ignore
  }
}

function resolveProbeHost(host: string): string {
  if (['0.0.0.0', '::', '[::]'].includes(host)) {
    return '127.0.0.1'
  }
  return host
}

async function isWebOverviewReachable(host: string, port: number): Promise<boolean> {
  const probeHost = resolveProbeHost(host)
  try {
    await fetch(`http://${probeHost}:${port}/api/overview`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    return true
  }
  catch {
    return false
  }
}

export async function webStatus(famlrHome: string): Promise<WebStatusResult> {
  const lock = readWebLock(famlrHome)
  if (!lock) {
    if (fs.existsSync(resolveWebLockPath(famlrHome))) {
      removeWebLock(famlrHome)
    }
    return {
      running: false,
      pid: null,
      host: null,
      port: null,
      url: null,
      famlrHome,
    }
  }

  if (!isProcessAlive(lock.pid)) {
    removeWebLock(famlrHome, lock.pid)
    return {
      running: false,
      pid: null,
      host: null,
      port: null,
      url: null,
      famlrHome,
    }
  }

  const isReachable = await isWebOverviewReachable(lock.host, lock.port)
  return {
    running: true,
    pid: lock.pid,
    host: lock.host,
    port: lock.port,
    url: lock.url,
    famlrHome,
    reachable: isReachable,
  }
}

export async function runWebForeground(famlrHome: string, options?: WebDaemonOptions): Promise<number> {
  const handle = await startWebServer({
    famlrHome,
    host: options?.host,
    port: options?.port,
    authToken: options?.authToken,
  })

  writeWebLock(famlrHome, {
    pid: process.pid,
    host: handle.host,
    port: handle.port,
    url: handle.url,
  })
  process.stdout.write(`famlr web listening on ${handle.url}\n`)

  await new Promise<void>((resolve) => {
    let isStopping = false
    const shutdown = (): void => {
      if (isStopping) {
        return
      }
      isStopping = true
      process.off('SIGINT', shutdown)
      process.off('SIGTERM', shutdown)
      void handle.close().finally(() => {
        removeWebLock(famlrHome, process.pid)
        resolve()
      })
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  })
  return 0
}

function resolveBackgroundBindTarget(famlrHome: string, options?: WebDaemonOptions): {
  host: string
  port: number
  resolvedToken?: string
} {
  const config = loadFamlrConfig(famlrHome)
  const host = options?.host ?? config.web.host ?? DEFAULT_WEB_HOST
  const port = options?.port ?? config.web.port ?? DEFAULT_WEB_PORT
  const resolvedToken = resolveConfiguredWebAuthToken(famlrHome, options?.authToken)
  assertWebBindAllowed(host, resolvedToken)
  return { host, port, resolvedToken }
}

function spawnBackgroundWebProcess(parameters: {
  famlrHome: string
  cliEntryPath: string
  host: string
  port: number
  resolvedToken?: string
}): void {
  const { famlrHome, cliEntryPath, host, port, resolvedToken } = parameters
  fs.mkdirSync(path.join(famlrHome, 'logs'), { recursive: true })
  const logFd = fs.openSync(path.join(famlrHome, 'logs', 'web.log'), 'a')
  try {
    const childEnvironment: NodeJS.ProcessEnv = {
      ...stripAgentEnvironment(process.env),
      FAMLR_HOME: famlrHome,
      ...(resolvedToken !== undefined && { [WEB_AUTH_ENV_VAR]: resolvedToken }),
    }
    const child = spawn(
      process.execPath,
      [cliEntryPath, '--home', famlrHome, 'web', 'start', '--foreground', '--host', host, '--port', String(port)],
      {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: childEnvironment,
      },
    )
    child.unref()
  }
  finally {
    fs.closeSync(logFd)
  }
}

export async function webStartBackground(
  famlrHome: string,
  cliEntryPath: string,
  options?: WebDaemonOptions,
): Promise<WebStatusResult> {
  const current = await webStatus(famlrHome)
  if (current.running) {
    return current
  }

  const target = resolveBackgroundBindTarget(famlrHome, options)
  spawnBackgroundWebProcess({ famlrHome, cliEntryPath, ...target })

  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    const status = await webStatus(famlrHome)
    if (status.running) {
      return status
    }
    await sleep(50)
  }
  throw new Error('Timed out waiting for famlr web to start')
}

export async function webStop(famlrHome: string): Promise<{ stopped: boolean, pid?: number }> {
  const lock = readWebLock(famlrHome)
  if (!lock) {
    removeWebLock(famlrHome)
    return { stopped: false }
  }
  if (!isProcessAlive(lock.pid)) {
    removeWebLock(famlrHome, lock.pid)
    return { stopped: false }
  }

  process.kill(lock.pid, 'SIGTERM')
  const deadline = Date.now() + STOP_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (!isProcessAlive(lock.pid)) {
      removeWebLock(famlrHome, lock.pid)
      return { stopped: true, pid: lock.pid }
    }
    await sleep(50)
  }
  throw new Error(`Timed out waiting for web pid ${lock.pid} to exit`)
}

export async function webRestartBackground(
  famlrHome: string,
  cliEntryPath: string,
  options?: WebDaemonOptions,
): Promise<WebStatusResult> {
  const previous = await webStatus(famlrHome)
  await webStop(famlrHome)
  return webStartBackground(famlrHome, cliEntryPath, {
    host: options?.host ?? previous.host ?? undefined,
    port: options?.port ?? previous.port ?? undefined,
    authToken: options?.authToken,
  })
}
