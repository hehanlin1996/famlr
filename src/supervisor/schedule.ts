import type { ChildProcess } from 'node:child_process'
import type fs from 'node:fs'
import type { SourceRecord, SqliteStore } from '../store/index.ts'
import process from 'node:process'
import { CronExpressionParser } from 'cron-parser'
import { formatLogLine } from '../core/index.ts'

export interface SourceSupervisorOptions {
  store: SqliteStore
  famlrHome: string
  socketPath: string
  busToken?: string
  defaultTimeoutMs?: number
  baseBackoffMs?: number
  maxBackoffMs?: number
  stopTimeoutMs?: number
}

export interface ManagedSource {
  record: SourceRecord
  signature: string
  timer?: NodeJS.Timeout
  activeChild?: ChildProcess
  consecutiveFailures: number
  logStream: fs.WriteStream
  stopping: boolean
}

export function sourceSignature(s: SourceRecord): string {
  return JSON.stringify({
    kind: s.kind,
    command: s.command,
    cwd: s.cwd ?? null,
    schedule: s.schedule ?? null,
    mode: s.mode,
    config: s.config ?? {},
    enabled: s.enabled,
  })
}

const INTERVAL_UNIT_MS = new Map<string, number>([
  ['ms', 1],
  ['s', 1000],
  ['m', 60_000],
  ['h', 3_600_000],
])

export function parseIntervalMs(schedule: string | undefined, config: Record<string, unknown>): number {
  if (typeof config.intervalMs === 'number' && config.intervalMs > 0) {
    return config.intervalMs
  }
  if (schedule === undefined || schedule === '') {
    return 60_000
  }
  const trimmed = schedule.trim()
  const match = /^(\d+(?:\.\d+)?)\s*(ms|[smh])?$/i.exec(trimmed)
  if (!match) {
    return 60_000
  }
  const value = Number(match[1])
  const unit = (match[2] ?? 'ms').toLowerCase()
  const multiplier = INTERVAL_UNIT_MS.get(unit)
  return multiplier === undefined ? 60_000 : Math.max(10, Math.round(value * multiplier))
}

export function nextCronDelayMs(schedule: string): number {
  const expression = CronExpressionParser.parse(schedule)
  const nextDate = expression.next().toDate()
  return Math.max(10, nextDate.getTime() - Date.now())
}

export interface KillableChildProcess {
  readonly pid?: number
  kill: ChildProcess['kill']
}

export function killProcessGroup(child: KillableChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined)
    return
  try {
    process.kill(-child.pid, signal)
  }
  catch {
    try {
      child.kill(signal)
    }
    catch {
      // process already exited
    }
  }
}

export function logSourceLifecycle(
  entry: ManagedSource,
  event: string,
  fields: Record<string, unknown>,
): void {
  const line = formatLogLine('supervisor', event, { sourceId: entry.record.id, ...fields })
  process.stderr.write(line)
  if (!entry.logStream.writableEnded) {
    entry.logStream.write(line)
  }
}
