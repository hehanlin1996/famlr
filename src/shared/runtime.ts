import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const DEFAULT_ATTACHMENT_RETENTION_DAYS = 7
const MS_PER_DAY = 86_400_000
const DATE_DIRECTORY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const LINUX_ZOMBIE_STAT_PATTERN = /\)\s+Z\b/

/**
 * Maximum safe Unix domain socket path byte length across macOS (`104` bytes) and Linux (`108` bytes).
 */
export const MAX_UNIX_SOCKET_PATH_BYTES = 100

export interface PruneExpiredAttachmentsOptions {
  retentionDays?: number
  nowMs?: number
}

/**
 * Returns a copy of `environment` with agent-scoped variables removed so spawned
 * daemon/web processes never inherit an executor bus token or worker identity.
 */
export function stripAgentEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...environment }
  delete sanitized.FAMLR_BUS_TOKEN
  delete sanitized.FAMLR_ROLE
  delete sanitized.FAMLR_TICKET_ID
  return sanitized
}

/**
 * Resolves the active Herdr session name from an explicit override, `FAMLR_HERDR_SESSION`, or `'famlr'`.
 */
export function resolveHerdrSessionName(
  explicit?: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const value = explicit ?? environment.FAMLR_HERDR_SESSION
  if (typeof value === 'string' && value.trim() !== '') {
    return value.trim()
  }
  return 'famlr'
}

/**
 * Resolves the active famlr home directory from an explicit override, `FAMLR_HOME`, or `~/.famlr`.
 */
export function resolveFamlrHome(
  homeDirectory?: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  return path.resolve(homeDirectory ?? environment.FAMLR_HOME ?? path.join(os.homedir(), '.famlr'))
}

function resolveShortSocketDirectory(): string {
  const systemTemporary = os.tmpdir()
  if (Buffer.byteLength(systemTemporary) <= 56) {
    return systemTemporary
  }
  if (fs.existsSync('/tmp')) {
    return '/tmp'
  }
  return systemTemporary
}

/**
 * Resolves the Unix domain socket path from an explicit override, `FAMLR_SOCKET`, or `<famlrHome>/famlr.sock`.
 * Automatically falls back to a deterministic short hashed path under a short temporary root when
 * `<famlrHome>/famlr.sock` exceeds `MAX_UNIX_SOCKET_PATH_BYTES` (macOS/Linux `sun_path` kernel limit).
 */
export function resolveSocketPath(
  famlrHome: string,
  socketPath?: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  if (socketPath !== undefined && socketPath !== '') {
    return path.resolve(socketPath)
  }
  const resolvedHome = path.resolve(famlrHome)
  const environmentSocket = environment.FAMLR_SOCKET
  if (environmentSocket !== undefined && environmentSocket !== '') {
    const resolvedEnvironmentSocket = path.resolve(environmentSocket)
    const defaultEnvironmentHome = resolveFamlrHome(undefined, environment)
    if (
      resolvedHome === defaultEnvironmentHome
      || resolvedEnvironmentSocket.startsWith(`${resolvedHome}${path.sep}`)
    ) {
      return resolvedEnvironmentSocket
    }
  }
  const defaultSocketPath = path.join(resolvedHome, 'famlr.sock')
  if (Buffer.byteLength(defaultSocketPath) <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return defaultSocketPath
  }
  const homeDigest = createHash('sha256').update(resolvedHome).digest('hex').slice(0, 16)
  return path.join(resolveShortSocketDirectory(), `famlr-${homeDigest}.sock`)
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) {
      return false
    }
    fs.accessSync(candidate, fs.constants.X_OK)
    return true
  }
  catch {
    return false
  }
}

/**
 * Resolves an executable command name on `PATH`, requiring it to be an executable file.
 */
export function resolveExecutable(command: string): string | undefined {
  if (command === '') {
    return undefined
  }
  const pathValue = process.env.PATH ?? ''
  for (const directory of pathValue.split(path.delimiter)) {
    if (directory === '') {
      continue
    }
    const candidate = path.join(directory, command)
    if (isExecutableFile(candidate)) {
      return candidate
    }
  }
  return undefined
}

function isLinuxZombieProcess(pid: number): boolean {
  if (process.platform !== 'linux') {
    return false
  }
  try {
    const statContent = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    return LINUX_ZOMBIE_STAT_PATTERN.test(statContent)
  }
  catch {
    return false
  }
}

/**
 * Checks whether a process with the given PID is currently alive (and not a defunct zombie).
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return !isLinuxZombieProcess(pid)
  }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Resolves after `ms` milliseconds.
 */
export async function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function parseUtcDateDirectoryMs(name: string): number | undefined {
  const match = DATE_DIRECTORY_PATTERN.exec(name)
  if (!match) {
    return undefined
  }

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const utcMs = Date.UTC(year, month - 1, day)
  const parsed = new Date(utcMs)
  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
  ) {
    return undefined
  }
  return utcMs
}

function resolveCutoffUtcMs(nowMs: number, retentionDays: number): number {
  const nowDate = new Date(nowMs)
  const todayUtcMs = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate(),
  )
  return todayUtcMs - retentionDays * MS_PER_DAY
}

function readAttachmentEntries(attachmentsDirectory: string): fs.Dirent[] {
  try {
    return fs.readdirSync(attachmentsDirectory, { withFileTypes: true })
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw error
  }
}

function isExpiredDateDirectory(entry: fs.Dirent, cutoffUtcMs: number): boolean {
  if (!entry.isDirectory()) {
    return false
  }
  const directoryUtcMs = parseUtcDateDirectoryMs(entry.name)
  return directoryUtcMs !== undefined && directoryUtcMs < cutoffUtcMs
}

/**
 * Removes `<famlrHome>/attachments/YYYY-MM-DD` subdirectories strictly older than
 * `retentionDays` (default 7 days), ignoring non-date entries and missing roots.
 */
export function pruneExpiredAttachments(
  famlrHome: string,
  options?: PruneExpiredAttachmentsOptions,
): string[] {
  const rawRetentionDays = options?.retentionDays ?? DEFAULT_ATTACHMENT_RETENTION_DAYS
  if (!Number.isFinite(rawRetentionDays) || rawRetentionDays < 0) {
    return []
  }

  const retentionDays = Math.floor(rawRetentionDays)
  const nowMs = options?.nowMs ?? Date.now()
  const cutoffUtcMs = resolveCutoffUtcMs(nowMs, retentionDays)
  const attachmentsDirectory = path.join(famlrHome, 'attachments')
  const entries = readAttachmentEntries(attachmentsDirectory)
  const removed: string[] = []

  for (const entry of entries) {
    if (!isExpiredDateDirectory(entry, cutoffUtcMs)) {
      continue
    }
    fs.rmSync(path.join(attachmentsDirectory, entry.name), { recursive: true, force: true })
    removed.push(entry.name)
  }

  return removed
}
