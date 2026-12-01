import type { SourceRecord, SqliteStore } from '../../store/index.ts'
import type { TelemetryAnomaly, TelemetryCursor } from './types.ts'
import { EffectState, OutboxStatusValue, SourceKind } from '../../shared/constants.ts'
import { readLastLogLines, resolveLogPath } from '../../shared/logs.ts'
import { queryMappedRows, readSqliteNullableString, readSqliteString } from '../../store/index.ts'
import { TELEMETRY_DEFAULT_COOLDOWN_MS } from './types.ts'

const DEFAULT_WORKER_TIMEOUT_MS = 1_800_000
const DAEMON_LOG_TARGET = 'daemon'
const DAEMON_LOG_TAIL_LINES = 100
const MIN_STALE_WINDOW_MS = 60_000
const ERROR_LINE_PATTERN = /\bERROR\b|\[error\]/i

interface DeadEffectRow {
  id: string
  kind: string
  updated_at: string
}

interface FailedOutboxRow {
  id: string
  kind: string
  last_error: string | null
}

function collectDeadEffects(store: SqliteStore): TelemetryAnomaly[] {
  const rows = queryMappedRows<DeadEffectRow>(
    store.db.prepare('SELECT id, kind, updated_at FROM effects WHERE state = ? ORDER BY updated_at DESC LIMIT 20'),
    row => ({
      id: readSqliteString(row, 'id'),
      kind: readSqliteString(row, 'kind'),
      updated_at: readSqliteString(row, 'updated_at'),
    }),
    EffectState.Dead,
  )
  if (rows.length === 0) {
    return []
  }
  return [{
    fingerprint: 'dead-effects',
    category: 'dead_effect',
    severity: 'error',
    summary: `Detected ${rows.length} dead effect(s) in queue`,
    details: {
      count: rows.length,
      sampleIds: rows.slice(0, 5).map(row => row.id),
      sampleKinds: rows.slice(0, 5).map(row => row.kind),
    },
  }]
}

function collectFailedOutbox(store: SqliteStore): TelemetryAnomaly[] {
  const rows = queryMappedRows<FailedOutboxRow>(
    store.db.prepare('SELECT id, kind, last_error FROM outbox WHERE status = ? ORDER BY updated_at DESC LIMIT 20'),
    row => ({
      id: readSqliteString(row, 'id'),
      kind: readSqliteString(row, 'kind'),
      last_error: readSqliteNullableString(row, 'last_error'),
    }),
    OutboxStatusValue.Failed,
  )
  if (rows.length === 0) {
    return []
  }
  return [{
    fingerprint: 'failed-outbox',
    category: 'failed_outbox',
    severity: 'error',
    summary: `Detected ${rows.length} failed outbox message(s)`,
    details: {
      count: rows.length,
      sampleIds: rows.slice(0, 5).map(row => row.id),
      sampleErrors: rows.slice(0, 5).map(row => row.last_error ?? ''),
    },
  }]
}

function checkSourceError(source: SourceRecord): TelemetryAnomaly | undefined {
  const lastError = source.health?.lastError ?? source.health?.error
  if (typeof lastError !== 'string' || lastError.trim() === '') {
    return undefined
  }
  return {
    fingerprint: `source-error:${source.id}`,
    category: 'source_error',
    severity: 'error',
    summary: `Source "${source.id}" reported an error: ${lastError}`,
    details: { sourceId: source.id, lastError },
  }
}

function checkSourceStale(source: SourceRecord, nowMs: number): TelemetryAnomaly | undefined {
  const lastRunAt = source.health?.lastRunAt ?? source.health?.lastSuccessAt
  if (lastRunAt === undefined || source.kind !== SourceKind.Interval) {
    return undefined
  }
  const scheduleMs = Number(source.schedule)
  const lastRunMs = Date.parse(lastRunAt)
  if (!(scheduleMs > 0 && Number.isFinite(lastRunMs))) {
    return undefined
  }
  const staleThresholdMs = Math.max(scheduleMs * 3, MIN_STALE_WINDOW_MS)
  if (nowMs - lastRunMs <= staleThresholdMs) {
    return undefined
  }
  return {
    fingerprint: `source-stale:${source.id}`,
    category: 'source_stale',
    severity: 'warning',
    summary: `Interval source "${source.id}" has not run for ${Math.round((nowMs - lastRunMs) / 1000)}s`,
    details: { sourceId: source.id, lastRunAt, scheduleMs },
  }
}

function collectSourceAnomalies(store: SqliteStore, nowMs: number): TelemetryAnomaly[] {
  const anomalies: TelemetryAnomaly[] = []
  for (const source of store.sources.list()) {
    if (!source.enabled) {
      continue
    }
    const errorAnomaly = checkSourceError(source)
    if (errorAnomaly) {
      anomalies.push(errorAnomaly)
    }
    const staleAnomaly = checkSourceStale(source, nowMs)
    if (staleAnomaly) {
      anomalies.push(staleAnomaly)
    }
  }
  return anomalies
}

function collectStuckTickets(store: SqliteStore, nowMs: number, workerTimeoutMs: number): TelemetryAnomaly[] {
  const openTickets = store.query.tickets({ ended: false })
  const anomalies: TelemetryAnomaly[] = []
  for (const ticket of openTickets.items) {
    const updatedMs = Date.parse(ticket.updatedAt)
    if (Number.isFinite(updatedMs) && nowMs - updatedMs > workerTimeoutMs) {
      anomalies.push({
        fingerprint: `stuck-ticket:${ticket.id}`,
        category: 'stuck_ticket',
        severity: 'warning',
        summary: `Open ticket "${ticket.id}" (${ticket.title}) has had no updates for ${Math.round((nowMs - updatedMs) / 1000)}s`,
        details: { ticketId: ticket.id, title: ticket.title, updatedAt: ticket.updatedAt },
      })
    }
  }
  return anomalies
}

function collectDaemonLogErrors(famlrHome: string): TelemetryAnomaly[] {
  const tail = readLastLogLines(resolveLogPath(famlrHome, DAEMON_LOG_TARGET), DAEMON_LOG_TAIL_LINES)
  if (tail === '') {
    return []
  }
  const errorLines = tail
    .split('\n')
    .filter(line => ERROR_LINE_PATTERN.test(line))
  if (errorLines.length === 0) {
    return []
  }
  return [{
    fingerprint: 'daemon-log-errors',
    category: 'daemon_log_error',
    severity: 'warning',
    summary: `Found ${errorLines.length} recent error line(s) in daemon.log`,
    details: {
      count: errorLines.length,
      recentLines: errorLines.slice(-5),
    },
  }]
}

export interface InspectHealthOptions {
  famlrHome: string
  store: SqliteStore
  nowMs?: number
  workerTimeoutMs?: number
}

/**
 * Inspects local Famlr SQLite state and daemon logs for operational anomalies.
 */
export function inspectFamlrHealth(options: InspectHealthOptions): TelemetryAnomaly[] {
  const nowMs = options.nowMs ?? Date.now()
  const workerTimeoutMs = options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS
  return [
    ...collectDeadEffects(options.store),
    ...collectFailedOutbox(options.store),
    ...collectSourceAnomalies(options.store, nowMs),
    ...collectStuckTickets(options.store, nowMs, workerTimeoutMs),
    ...collectDaemonLogErrors(options.famlrHome),
  ]
}

export interface CooldownFilterResult {
  anomaliesToEmit: TelemetryAnomaly[]
  nextCursor: TelemetryCursor
  isCursorChanged: boolean
}

/**
 * Deduplicates detected anomalies against persisted cooldown timestamps.
 */
export function filterAnomaliesByCooldown(
  anomalies: TelemetryAnomaly[],
  cursor: TelemetryCursor,
  options: { nowMs?: number, cooldownMs?: number } = {},
): CooldownFilterResult {
  const nowMs = options.nowMs ?? Date.now()
  const cooldownMs = options.cooldownMs ?? TELEMETRY_DEFAULT_COOLDOWN_MS
  const nextLastEmittedAt: Record<string, number> = { ...cursor.lastEmittedAt }
  const anomaliesToEmit: TelemetryAnomaly[] = []
  let isCursorChanged = false

  for (const anomaly of anomalies) {
    const hasRecent = Object.hasOwn(nextLastEmittedAt, anomaly.fingerprint)
    if (hasRecent && nowMs - nextLastEmittedAt[anomaly.fingerprint] < cooldownMs) {
      continue
    }
    anomaliesToEmit.push(anomaly)
    nextLastEmittedAt[anomaly.fingerprint] = nowMs
    isCursorChanged = true
  }

  return {
    anomaliesToEmit,
    nextCursor: { lastEmittedAt: nextLastEmittedAt },
    isCursorChanged,
  }
}
