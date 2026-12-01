import type { SqliteRowRecord } from './sqlite-rows.ts'
import type { SqliteStore } from './store.ts'
import { Later as LaterToken } from '../shared/later.ts'
import { logStderr } from '../shared/log.ts'
import { queryMappedRows, readSqliteNullableString, readSqliteNumber, readSqliteString } from './sqlite-rows.ts'

export { Later } from '../shared/later.ts'

const REQUEUE_WAITING_EFFECT_SQL = 'UPDATE effects SET state = \'waiting\', available_at = ?, updated_at = ? WHERE id = ?'

export interface EffectContext {
  id: number
  kind: string
  key: string
  attempts: number
}

export interface DeadEffectEvent {
  id: number
  kind: string
  key: string
  attempts: number
  error: string
}

export type EffectRunner = (payload: unknown, context: EffectContext) => Promise<unknown> | unknown

export interface EffectHandlerOptions {
  concurrency?: number
  baseDelayMs?: number
  maxDelayMs?: number
  maxAttempts?: number
}

interface RegisteredHandler {
  runner: EffectRunner
  concurrency: number
  baseDelayMs: number
  maxDelayMs: number
  maxAttempts: number
}

function decodeEffectRow(row: SqliteRowRecord): EffectRow {
  return {
    id: readSqliteNumber(row, 'id'),
    kind: readSqliteString(row, 'kind'),
    key: readSqliteString(row, 'key'),
    payload: readSqliteString(row, 'payload'),
    state: readSqliteString(row, 'state') as EffectRow['state'],
    attempts: readSqliteNumber(row, 'attempts'),
    available_at: readSqliteNumber(row, 'available_at'),
    last_error: readSqliteNullableString(row, 'last_error'),
    created_at: readSqliteNumber(row, 'created_at'),
    updated_at: readSqliteNumber(row, 'updated_at'),
  }
}

interface EffectRow {
  id: number
  kind: string
  key: string
  payload: string
  state: 'waiting' | 'running' | 'done' | 'dead'
  attempts: number
  available_at: number
  last_error: string | null
  created_at: number
  updated_at: number
}

/**
 * SQLite-backed durable effects queue with waiting-key coalescing, exponential backoff, and `Later` deferral.
 */
export class EffectsQueue {
  private readonly store: SqliteStore
  private readonly now: () => number
  private readonly onDead?: (event: DeadEffectEvent) => void
  private readonly handlers = new Map<string, RegisteredHandler>()
  private readonly runningCounts = new Map<string, number>()
  private readonly inflight = new Set<Promise<void>>()

  constructor(store: SqliteStore, options?: { now?: () => number, onDead?: (event: DeadEffectEvent) => void }) {
    this.store = store
    this.now = options?.now ?? (() => Date.now())
    this.onDead = options?.onDead
  }

  private recordEffectFailure(row: EffectRow, handler: RegisteredHandler, error: unknown): void {
    if (error instanceof LaterToken) {
      const delayMs = error.delayMs ?? handler.baseDelayMs
      const ts = this.now()
      this.store.db
        .prepare(REQUEUE_WAITING_EFFECT_SQL)
        .run(ts + delayMs, ts, row.id)
      return
    }

    const nextAttempts = row.attempts + 1
    const ts = this.now()
    const message = error instanceof Error ? error.message : String(error)
    if (nextAttempts >= handler.maxAttempts) {
      this.store.db
        .prepare('UPDATE effects SET state = \'dead\', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?')
        .run(nextAttempts, message, ts, row.id)
      logStderr('effects', 'effect.dead', {
        id: row.id,
        kind: row.kind,
        key: row.key,
        attempts: nextAttempts,
        error: message,
      })
      this.onDead?.({
        id: row.id,
        kind: row.kind,
        key: row.key,
        attempts: nextAttempts,
        error: message,
      })
      return
    }

    const backoff = Math.min(handler.maxDelayMs, handler.baseDelayMs * 2 ** (nextAttempts - 1))
    this.store.db
      .prepare(
        'UPDATE effects SET state = \'waiting\', attempts = ?, available_at = ?, last_error = ?, updated_at = ? WHERE id = ?',
      )
      .run(nextAttempts, ts + backoff, message, ts, row.id)
  }

  private async runRow(row: EffectRow, handler: RegisteredHandler): Promise<void> {
    const payload = JSON.parse(row.payload) as unknown
    try {
      const result = await handler.runner(payload, {
        id: row.id,
        kind: row.kind,
        key: row.key,
        attempts: row.attempts,
      })

      if (result === LaterToken || result instanceof LaterToken) {
        const delayMs = result instanceof LaterToken ? (result.delayMs ?? handler.baseDelayMs) : handler.baseDelayMs
        const ts = this.now()
        this.store.db
          .prepare(REQUEUE_WAITING_EFFECT_SQL)
          .run(ts + delayMs, ts, row.id)
        return
      }

      const ts = this.now()
      this.store.db
        .prepare('UPDATE effects SET state = \'done\', last_error = NULL, updated_at = ? WHERE id = ?')
        .run(ts, row.id)
    }
    catch (error) {
      this.recordEffectFailure(row, handler, error)
    }
  }

  /**
   * Enqueues an effect. If a `'waiting'` row with the same `(kind, key)` already exists,
   * updates its payload in place without changing its queue position.
   */
  enqueue(kind: string, key: string, payload?: unknown): number {
    const ts = this.now()
    const availableAt = ts
    const json = JSON.stringify(payload ?? null)

    return this.store.atomic(() => {
      const existing = this.store.db
        .prepare('SELECT id FROM effects WHERE kind = ? AND key = ? AND state = \'waiting\' ORDER BY id ASC LIMIT 1')
        .get(kind, key) as { id: number } | undefined

      if (existing) {
        this.store.db
          .prepare('UPDATE effects SET payload = ?, available_at = MIN(available_at, ?), updated_at = ? WHERE id = ?')
          .run(json, availableAt, ts, existing.id)
        return existing.id
      }

      const result = this.store.db
        .prepare(
          `INSERT INTO effects (kind, key, payload, state, attempts, available_at, created_at, updated_at)
           VALUES (?, ?, ?, 'waiting', 0, ?, ?, ?)`,
        )
        .run(kind, key, json, availableAt, ts, ts)
      return Number(result.lastInsertRowid)
    })
  }

  /**
   * Registers a handler for `kind`.
   */
  handle(kind: string, runner: EffectRunner, options: EffectHandlerOptions = {}): void {
    this.handlers.set(kind, {
      runner,
      concurrency: options.concurrency ?? 1,
      baseDelayMs: options.baseDelayMs ?? 1000,
      maxDelayMs: options.maxDelayMs ?? 60_000,
      maxAttempts: options.maxAttempts ?? 5,
    })
  }

  /**
   * Claims and starts all currently eligible `'waiting'` effects up to each handler's concurrency limit.
   * Returns the number of effects started.
   */
  async tick(): Promise<number> {
    const ts = this.now()
    let started = 0

    for (const [kind, handler] of this.handlers) {
      const active = this.runningCounts.get(kind) ?? 0
      const capacity = handler.concurrency - active
      if (capacity <= 0) {
        continue
      }

      const claimed = this.store.atomic(() => {
        const rows = queryMappedRows(
          this.store.db.prepare(
            `SELECT * FROM effects
             WHERE state = 'waiting' AND kind = ? AND available_at <= ?
             ORDER BY available_at ASC, id ASC
             LIMIT ?`,
          ),
          decodeEffectRow,
          kind,
          ts,
          capacity,
        )

        for (const row of rows) {
          this.store.db
            .prepare('UPDATE effects SET state = \'running\', updated_at = ? WHERE id = ?')
            .run(ts, row.id)
        }
        return rows
      })

      for (const row of claimed) {
        started += 1
        this.runningCounts.set(kind, (this.runningCounts.get(kind) ?? 0) + 1)
        const { promise: task, resolve } = Promise.withResolvers<void>()
        this.inflight.add(task)
        void (async () => {
          try {
            await this.runRow(row, handler)
          }
          finally {
            this.runningCounts.set(kind, Math.max(0, (this.runningCounts.get(kind) ?? 1) - 1))
            this.inflight.delete(task)
            resolve()
          }
        })()
      }
    }

    return started
  }

  /**
   * Waits for all currently in-flight effect handlers to settle without claiming new ones.
   */
  async waitForInflight(): Promise<void> {
    if (this.inflight.size === 0) {
      return
    }
    await Promise.allSettled(this.inflight)
  }

  /**
   * Waits for all in-flight effects (and any newly ready effects) to complete.
   */
  async drain(): Promise<void> {
    while (true) {
      await this.tick()
      if (this.inflight.size === 0) {
        break
      }
      await Promise.all(this.inflight)
    }
  }
}
