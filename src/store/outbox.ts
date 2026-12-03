import type { OutboundMessage, OutboxPort } from '../core/index.ts'
import type { SqliteRowRecord } from './sqlite-rows.ts'
import type { SqliteStore } from './store.ts'
import { logStderr, OutboxStatusValue, threadKey } from '../shared/index.ts'
import { queryMappedRows, readSqliteNullableString, readSqliteNumber, readSqliteString } from './sqlite-rows.ts'

const SELECT_OUTBOX_BY_ID_SQL = 'SELECT * FROM outbox WHERE id = ?'

export type OutboxStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'gone' | 'withdrawn'

export type OutboxOutcome
  = | { status: 'sent' }
    | { status: 'retry', error: string }
    | { status: 'gone', reason: string }

export interface OutboxRow {
  id: string
  source: string
  ticketId?: string
  assignmentId?: string
  channelKey: string
  kind: OutboundMessage['kind']
  status: OutboxStatus
  attempts: number
  nextAttemptAt: number
  lastError?: string
  message: OutboundMessage
  createdAt: string
  updatedAt: string
}

export interface OutboxListOptions {
  source?: string
  channelKey?: string
  excludeWithdrawn?: boolean
  limit?: number
  offset?: number
}

interface RawOutboxRow {
  id: string
  source: string
  ticket_id: string | null
  assignment_id: string | null
  channel_key: string
  kind: OutboundMessage['kind']
  status: OutboxStatus
  attempts: number
  next_attempt_at: number
  last_error: string | null
  payload: string
  created_at: string
  updated_at: string
}

function decodeRawOutboxRow(row: SqliteRowRecord): RawOutboxRow {
  return {
    id: readSqliteString(row, 'id'),
    source: readSqliteString(row, 'source'),
    ticket_id: readSqliteNullableString(row, 'ticket_id'),
    assignment_id: readSqliteNullableString(row, 'assignment_id'),
    channel_key: readSqliteString(row, 'channel_key'),
    kind: readSqliteString(row, 'kind') as OutboundMessage['kind'],
    status: readSqliteString(row, 'status') as OutboxStatus,
    attempts: readSqliteNumber(row, 'attempts'),
    next_attempt_at: readSqliteNumber(row, 'next_attempt_at'),
    last_error: readSqliteNullableString(row, 'last_error'),
    payload: readSqliteString(row, 'payload'),
    created_at: readSqliteString(row, 'created_at'),
    updated_at: readSqliteString(row, 'updated_at'),
  }
}

const MAX_BLOCKING_FAILURES = 3

function buildOutboxListWhere(options: OutboxListOptions): { whereSql: string, bindings: string[] } {
  const clauses: string[] = []
  const bindings: string[] = []
  if (options.source !== undefined && options.source !== '') {
    clauses.push('source = ?')
    bindings.push(options.source)
  }
  if (options.channelKey !== undefined && options.channelKey !== '') {
    clauses.push('channel_key = ?')
    bindings.push(options.channelKey)
  }
  if (options.excludeWithdrawn === true) {
    clauses.push('status != \'withdrawn\'')
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
  return { whereSql, bindings }
}

/**
 * Durable SQLite-backed outbox implementing OutboxPort with per-(ticketId, channelKey) FIFO ordering.
 */
export class DurableOutbox implements OutboxPort {
  private readonly store: SqliteStore
  private readonly now: () => number

  constructor(store: SqliteStore, options?: { now?: () => number }) {
    this.store = store
    this.now = options?.now ?? (() => Date.now())
  }

  private mapRow(row: RawOutboxRow): OutboxRow {
    const message = JSON.parse(row.payload) as OutboundMessage
    const assignmentId = row.assignment_id ?? message.assignmentId
    return {
      id: row.id,
      source: row.source,
      ticketId: row.ticket_id ?? undefined,
      ...(assignmentId !== undefined && assignmentId !== '' && { assignmentId }),
      channelKey: row.channel_key,
      kind: row.kind,
      status: row.status,
      attempts: row.attempts,
      nextAttemptAt: row.next_attempt_at,
      lastError: row.last_error ?? undefined,
      message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  /**
   * OutboxPort alias for `send`.
   */
  enqueue(message: OutboundMessage): void {
    this.send(message)
  }

  /**
   * Persists an outbound message, deduplicating by `message.idempotencyKey`.
   */
  send(message: OutboundMessage): void {
    const ts = this.now()
    const channelKey = threadKey(message.channel.thread)
    this.store.db
      .prepare(
        `INSERT OR IGNORE INTO outbox
         (id, source, ticket_id, assignment_id, channel_key, kind, status, attempts, next_attempt_at, payload, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
      )
      .run(
        message.idempotencyKey,
        message.channel.source,
        message.ticketId ?? null,
        message.assignmentId ?? null,
        channelKey,
        message.kind,
        ts,
        JSON.stringify(message),
        message.at,
        message.at,
      )
  }

  /**
   * Returns true if a non-withdrawn reply/proactive message for `ticketId` was enqueued at or after `sinceIso`.
   */
  hasTicketReplySince(ticketId: string, sinceIso: string): boolean {
    const row = this.store.db
      .prepare(
        `SELECT 1 FROM outbox
         WHERE ticket_id = ?
           AND created_at >= ?
           AND kind IN ('result', 'attention', 'direct_reply', 'proactive')
           AND status != 'withdrawn'
         LIMIT 1`,
      )
      .get(ticketId, sinceIso)
    return row !== undefined
  }

  /**
   * Returns true if a non-withdrawn `result` message already exists for `(ticketId, assignmentId)` (optionally strictly after `sinceIso`).
   */
  hasAssignmentResult(ticketId: string, assignmentId: string, sinceIso?: string): boolean {
    if (sinceIso !== undefined && sinceIso !== '') {
      const row = this.store.db
        .prepare(
          `SELECT 1 FROM outbox
           WHERE ticket_id = ?
             AND assignment_id = ?
             AND kind = 'result'
             AND status != 'withdrawn'
             AND created_at > ?
           LIMIT 1`,
        )
        .get(ticketId, assignmentId, sinceIso)
      return row !== undefined
    }

    const row = this.store.db
      .prepare(
        `SELECT 1 FROM outbox
         WHERE ticket_id = ?
           AND assignment_id = ?
           AND kind = 'result'
           AND status != 'withdrawn'
         LIMIT 1`,
      )
      .get(ticketId, assignmentId)
    return row !== undefined
  }

  /**
   * Returns the current outbox row for `id`, or undefined if not found.
   */
  status(id: string): OutboxRow | undefined {
    const row = this.store.db
      .prepare(SELECT_OUTBOX_BY_ID_SQL)
      .get(id)
    return row ? this.mapRow(decodeRawOutboxRow(row)) : undefined
  }

  /**
   * Claims up to `limit` ready head-of-line messages for `source` (optionally filtered by `thread` ID).
   * Enforces strict per-(ticketId, channelKey) FIFO ordering until 3 consecutive failures.
   */
  claim(source: string, limit = 10, thread?: string): OutboxRow[] {
    const ts = this.now()
    const nowIso = new Date(ts).toISOString()
    const filterChannelKey = thread === undefined ? undefined : threadKey({ source, id: thread })

    return this.store.atomic(() => {
      const sql = `SELECT o.* FROM outbox o
           WHERE o.source = ?
             ${filterChannelKey === undefined ? '' : 'AND o.channel_key = ?'}
             AND o.status = 'pending'
             AND o.next_attempt_at <= ?
             AND NOT EXISTS (
               SELECT 1 FROM outbox prev
               WHERE COALESCE(prev.ticket_id, '') = COALESCE(o.ticket_id, '')
                 AND prev.channel_key = o.channel_key
                 AND prev.rowid < o.rowid
                 AND prev.status IN ('pending', 'sending')
                 AND prev.attempts < ?
             )
           ORDER BY o.rowid ASC
           LIMIT ?`
      const parameters
        = filterChannelKey === undefined
          ? [source, ts, MAX_BLOCKING_FAILURES, limit]
          : [source, filterChannelKey, ts, MAX_BLOCKING_FAILURES, limit]
      const candidates = queryMappedRows(this.store.db.prepare(sql), decodeRawOutboxRow, ...parameters)

      for (const row of candidates) {
        this.store.db
          .prepare('UPDATE outbox SET status = \'sending\', updated_at = ? WHERE id = ?')
          .run(nowIso, row.id)
      }

      return candidates.map(row =>
        this.mapRow({ ...row, status: OutboxStatusValue.Sending, updated_at: nowIso }),
      )
    })
  }

  /**
   * Settles a claimed message as `'sent'`, `'retry'`, or `'gone'`.
   * After 3 consecutive `'retry'` outcomes, marks the row `'failed'` so subsequent FIFO items unblock.
   */
  settle(id: string, outcome: OutboxOutcome): void {
    const ts = this.now()
    const nowIso = new Date(ts).toISOString()

    let failedLogContext: { source: string, ticketId?: string, channelKey: string, kind: OutboundMessage['kind'], attempts: number, error: string } | undefined

    this.store.atomic(() => {
      const rawRow = this.store.db
        .prepare(SELECT_OUTBOX_BY_ID_SQL)
        .get(id)
      if (!rawRow) {
        throw new Error(`Unknown outbox message: ${id}`)
      }

      if (outcome.status === OutboxStatusValue.Sent) {
        this.store.db
          .prepare('UPDATE outbox SET status = \'sent\', last_error = NULL, updated_at = ? WHERE id = ?')
          .run(nowIso, id)
        return
      }

      if (outcome.status === OutboxStatusValue.Gone) {
        this.store.db
          .prepare('UPDATE outbox SET status = \'gone\', last_error = ?, updated_at = ? WHERE id = ?')
          .run(outcome.reason, nowIso, id)
        return
      }

      const row = decodeRawOutboxRow(rawRow)
      const nextAttempts = row.attempts + 1
      const nextStatus: OutboxStatus = nextAttempts >= MAX_BLOCKING_FAILURES ? OutboxStatusValue.Failed : OutboxStatusValue.Pending
      const backoffMs = Math.min(300_000, 5000 * 2 ** row.attempts)
      this.store.db
        .prepare(
          'UPDATE outbox SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?',
        )
        .run(nextStatus, nextAttempts, ts + backoffMs, outcome.error, nowIso, id)
      if (nextStatus === OutboxStatusValue.Failed) {
        failedLogContext = {
          source: row.source,
          ticketId: row.ticket_id ?? undefined,
          channelKey: row.channel_key,
          kind: row.kind,
          attempts: nextAttempts,
          error: outcome.error,
        }
      }
    })

    if (failedLogContext) {
      logStderr('outbox', 'outbox.failed', {
        id,
        ...failedLogContext,
      })
    }
  }

  /**
   * Lists outbox rows (most recent first) with optional SQL-level `source` and `channelKey` filtering.
   */
  list(options: OutboxListOptions = {}): {
    items: OutboxRow[]
    total: number
  } {
    const limit = options.limit ?? 50
    const offset = options.offset ?? 0
    const { whereSql, bindings } = buildOutboxListWhere(options)
    const totalRow = this.store.db
      .prepare(`SELECT COUNT(*) AS total FROM outbox ${whereSql}`)
      .get(...bindings) as { total: number }
    const rows = queryMappedRows(
      this.store.db.prepare(`SELECT * FROM outbox ${whereSql} ORDER BY rowid DESC LIMIT ? OFFSET ?`),
      decodeRawOutboxRow,
      ...bindings,
      limit,
      offset,
    )
    return {
      items: rows.map(r => this.mapRow(r)),
      total: totalRow.total,
    }
  }
}
