import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type {
  Decision,
  DecisionRepository,
  Repositories,
  Thread,
  ThreadRepository,
  Ticket,
  TicketRepository,
  Trigger,
  TriggerDisposition,
  TriggerRepository,
} from '../core/index.ts'
import { PolicyConfigSchema, SourceRecordSchema, type PolicyConfig, type SourceHealth, type SourceRecord } from './policy.ts'
import { initializeSchema } from './schema.ts'
import { Versions } from './versions.ts'

export interface PageResult<T> {
  items: T[]
  total: number
}

export interface SourceRepository {
  get(id: string): SourceRecord | undefined
  save(source: SourceRecord): void
  list(): SourceRecord[]
  delete(id: string): boolean
  updateCursor(id: string, cursor: unknown): void
  updateHealth(id: string, health: SourceHealth): void
}

export interface StoreQueries {
  tickets(opts?: { limit?: number; offset?: number; ended?: boolean }): PageResult<Ticket>
  triggers(opts?: { limit?: number; offset?: number; source?: string }): PageResult<Trigger>
  decisions(opts?: { limit?: number; offset?: number; threadKey?: string }): PageResult<Decision>
  threads(opts?: { limit?: number; offset?: number }): PageResult<Thread>
}

/**
 * SQLite-backed implementation of Repositories, SourceRepository, Versions, and paginated queries.
 */
export class SqliteStore implements Repositories {
  readonly db: DatabaseSync
  readonly triggers: TriggerRepository
  readonly threads: ThreadRepository
  readonly tickets: TicketRepository
  readonly decisions: DecisionRepository
  readonly sources: SourceRepository
  readonly policyVersions: Versions<PolicyConfig>
  readonly sourceVersions: Versions<SourceRecord[]>
  readonly query: StoreQueries

  private txDepth = 0
  private savepointSeq = 0
  private afterCommitHooks: Array<() => void> = []

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath)
    initializeSchema(this.db)

    this.triggers = {
      get: (id) => {
        const row = this.db
          .prepare('SELECT payload FROM triggers WHERE id = ?')
          .get(id) as { payload: string } | undefined
        return row ? (JSON.parse(row.payload) as Trigger) : undefined
      },
      save: (trigger) => {
        this.db
          .prepare(
            `INSERT INTO triggers (id, source, external_id, at, payload)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               source = excluded.source,
               external_id = excluded.external_id,
               at = excluded.at,
               payload = excluded.payload`,
          )
          .run(trigger.id, trigger.source, trigger.externalId ?? null, trigger.at, JSON.stringify(trigger))
      },
      getDisposition: (triggerId) => {
        const row = this.db
          .prepare('SELECT disposition FROM triggers WHERE id = ?')
          .get(triggerId) as { disposition: string | null } | undefined
        return row?.disposition ? (JSON.parse(row.disposition) as TriggerDisposition) : undefined
      },
      saveDisposition: (triggerId, disposition) => {
        const result = this.db
          .prepare('UPDATE triggers SET disposition = ? WHERE id = ?')
          .run(JSON.stringify(disposition), triggerId)
        if (result.changes === 0) {
          throw new Error(`Cannot save disposition for unknown trigger: ${triggerId}`)
        }
      },
    }

    this.threads = {
      get: (key) => {
        const row = this.db
          .prepare('SELECT payload FROM threads WHERE key = ?')
          .get(key) as { payload: string } | undefined
        return row ? (JSON.parse(row.payload) as Thread) : undefined
      },
      save: (thread) => {
        this.db
          .prepare(
            `INSERT INTO threads (key, source, thread_id, created_at, payload)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET
               source = excluded.source,
               thread_id = excluded.thread_id,
               created_at = excluded.created_at,
               payload = excluded.payload`,
          )
          .run(thread.key, thread.ref.source, thread.ref.id, thread.createdAt, JSON.stringify(thread))
      },
      list: () => {
        const rows = this.db
          .prepare('SELECT payload FROM threads ORDER BY created_at ASC')
          .all() as unknown as Array<{ payload: string }>
        return rows.map((r) => JSON.parse(r.payload) as Thread)
      },
    }

    this.tickets = {
      get: (id) => {
        const row = this.db
          .prepare('SELECT payload FROM tickets WHERE id = ?')
          .get(id) as { payload: string } | undefined
        return row ? (JSON.parse(row.payload) as Ticket) : undefined
      },
      save: (ticket) => {
        this.db
          .prepare(
            `INSERT INTO tickets (id, slug, ended, created_at, updated_at, payload)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               slug = excluded.slug,
               ended = excluded.ended,
               created_at = excluded.created_at,
               updated_at = excluded.updated_at,
               payload = excluded.payload`,
          )
          .run(
            ticket.id,
            ticket.slug,
            ticket.ended ? 1 : 0,
            ticket.createdAt,
            ticket.updatedAt,
            JSON.stringify(ticket),
          )
      },
      list: () => {
        const rows = this.db
          .prepare('SELECT payload FROM tickets ORDER BY created_at ASC')
          .all() as unknown as Array<{ payload: string }>
        return rows.map((r) => JSON.parse(r.payload) as Ticket)
      },
    }

    this.decisions = {
      get: (id) => {
        const row = this.db
          .prepare('SELECT payload FROM decisions WHERE id = ?')
          .get(id) as { payload: string } | undefined
        return row ? (JSON.parse(row.payload) as Decision) : undefined
      },
      save: (decision) => {
        this.db
          .prepare(
            `INSERT INTO decisions (id, eval_id, thread_key, kind, at, payload)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               eval_id = excluded.eval_id,
               thread_key = excluded.thread_key,
               kind = excluded.kind,
               at = excluded.at,
               payload = excluded.payload`,
          )
          .run(
            decision.id,
            decision.evalId,
            decision.threadKey,
            decision.kind,
            decision.at,
            JSON.stringify(decision),
          )
      },
    }

    this.sources = {
      get: (id) => {
        const row = this.db
          .prepare('SELECT payload FROM sources WHERE id = ?')
          .get(id) as { payload: string } | undefined
        return row ? SourceRecordSchema.parse(JSON.parse(row.payload)) : undefined
      },
      save: (source) => {
        const parsed = SourceRecordSchema.parse(source)
        this.db
          .prepare(
            `INSERT INTO sources (id, title, kind, enabled, mode, payload)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               title = excluded.title,
               kind = excluded.kind,
               enabled = excluded.enabled,
               mode = excluded.mode,
               payload = excluded.payload`,
          )
          .run(
            parsed.id,
            parsed.title,
            parsed.kind,
            parsed.enabled ? 1 : 0,
            parsed.mode,
            JSON.stringify(parsed),
          )
      },
      list: () => {
        const rows = this.db
          .prepare('SELECT payload FROM sources ORDER BY id ASC')
          .all() as unknown as Array<{ payload: string }>
        return rows.map((r) => SourceRecordSchema.parse(JSON.parse(r.payload)))
      },
      delete: (id) => {
        const res = this.db.prepare('DELETE FROM sources WHERE id = ?').run(id)
        return Number(res.changes) > 0
      },
      updateCursor: (id, cursor) => {
        this.atomic(() => {
          const existing = this.sources.get(id)
          if (!existing) {
            throw new Error(`Unknown source: ${id}`)
          }
          this.sources.save({ ...existing, cursor })
        })
      },
      updateHealth: (id, health) => {
        this.atomic(() => {
          const existing = this.sources.get(id)
          if (!existing) {
            throw new Error(`Unknown source: ${id}`)
          }
          this.sources.save({ ...existing, health })
        })
      },
    }

    this.policyVersions = new Versions<PolicyConfig>(this.db, 'policy', (fn) => this.atomic(fn), {
      schema: PolicyConfigSchema,
    })
    this.sourceVersions = new Versions<SourceRecord[]>(this.db, 'sources', (fn) => this.atomic(fn), {
      schema: z.array(SourceRecordSchema),
    })

    this.query = {
      tickets: (opts = {}) => {
        const limit = opts.limit ?? 50
        const offset = opts.offset ?? 0
        const hasEnded = opts.ended !== undefined
        const endedVal = opts.ended ? 1 : 0
        const totalRow = hasEnded
          ? (this.db.prepare('SELECT COUNT(*) AS total FROM tickets WHERE ended = ?').get(endedVal) as {
              total: number
            })
          : (this.db.prepare('SELECT COUNT(*) AS total FROM tickets').get() as { total: number })
        const rows = hasEnded
          ? (this.db
              .prepare('SELECT payload FROM tickets WHERE ended = ? ORDER BY updated_at DESC LIMIT ? OFFSET ?')
              .all(endedVal, limit, offset) as unknown as Array<{ payload: string }>)
          : (this.db
              .prepare('SELECT payload FROM tickets ORDER BY updated_at DESC LIMIT ? OFFSET ?')
              .all(limit, offset) as unknown as Array<{ payload: string }>)
        return {
          items: rows.map((r) => JSON.parse(r.payload) as Ticket),
          total: totalRow.total,
        }
      },
      triggers: (opts = {}) => {
        const limit = opts.limit ?? 50
        const offset = opts.offset ?? 0
        const hasSource = opts.source !== undefined
        const totalRow = hasSource
          ? (this.db.prepare('SELECT COUNT(*) AS total FROM triggers WHERE source = ?').get(opts.source!) as {
              total: number
            })
          : (this.db.prepare('SELECT COUNT(*) AS total FROM triggers').get() as { total: number })
        const rows = hasSource
          ? (this.db
              .prepare('SELECT payload FROM triggers WHERE source = ? ORDER BY at DESC LIMIT ? OFFSET ?')
              .all(opts.source!, limit, offset) as unknown as Array<{ payload: string }>)
          : (this.db
              .prepare('SELECT payload FROM triggers ORDER BY at DESC LIMIT ? OFFSET ?')
              .all(limit, offset) as unknown as Array<{ payload: string }>)
        return {
          items: rows.map((r) => JSON.parse(r.payload) as Trigger),
          total: totalRow.total,
        }
      },
      decisions: (opts = {}) => {
        const limit = opts.limit ?? 50
        const offset = opts.offset ?? 0
        const hasThread = opts.threadKey !== undefined
        const totalRow = hasThread
          ? (this.db.prepare('SELECT COUNT(*) AS total FROM decisions WHERE thread_key = ?').get(opts.threadKey!) as {
              total: number
            })
          : (this.db.prepare('SELECT COUNT(*) AS total FROM decisions').get() as { total: number })
        const rows = hasThread
          ? (this.db
              .prepare('SELECT payload FROM decisions WHERE thread_key = ? ORDER BY at DESC LIMIT ? OFFSET ?')
              .all(opts.threadKey!, limit, offset) as unknown as Array<{ payload: string }>)
          : (this.db
              .prepare('SELECT payload FROM decisions ORDER BY at DESC LIMIT ? OFFSET ?')
              .all(limit, offset) as unknown as Array<{ payload: string }>)
        return {
          items: rows.map((r) => JSON.parse(r.payload) as Decision),
          total: totalRow.total,
        }
      },
      threads: (opts = {}) => {
        const limit = opts.limit ?? 50
        const offset = opts.offset ?? 0
        const totalRow = this.db.prepare('SELECT COUNT(*) AS total FROM threads').get() as { total: number }
        const rows = this.db
          .prepare('SELECT payload FROM threads ORDER BY created_at DESC LIMIT ? OFFSET ?')
          .all(limit, offset) as unknown as Array<{ payload: string }>
        return {
          items: rows.map((r) => JSON.parse(r.payload) as Thread),
          total: totalRow.total,
        }
      },
    }
  }

  /**
   * Executes `fn` inside a transaction (`BEGIN IMMEDIATE` at depth 0, `SAVEPOINT` when nested).
   * Rolls back on error and runs `afterCommit` callbacks only after the outermost commit succeeds.
   */
  atomic<T>(fn: () => T): T {
    if (this.txDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE')
      this.txDepth = 1
      let result: T
      try {
        result = fn()
        this.db.exec('COMMIT')
      } catch (error) {
        try {
          this.db.exec('ROLLBACK')
        } finally {
          this.txDepth = 0
          this.afterCommitHooks = []
        }
        throw error
      }
      this.txDepth = 0
      const hooks = this.afterCommitHooks
      this.afterCommitHooks = []
      for (const hook of hooks) {
        hook()
      }
      return result
    }

    const sp = `sp_${++this.savepointSeq}`
    const hookWatermark = this.afterCommitHooks.length
    this.db.exec(`SAVEPOINT ${sp}`)
    this.txDepth += 1
    try {
      const result = fn()
      this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      this.txDepth -= 1
      return result
    } catch (error) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      } finally {
        this.afterCommitHooks.length = hookWatermark
        this.txDepth -= 1
      }
      throw error
    }
  }

  /**
   * Registers a callback to run after the outermost transaction commits.
   * Runs immediately if no transaction is active.
   */
  afterCommit(cb: () => void): void {
    if (this.txDepth === 0) {
      cb()
      return
    }
    this.afterCommitHooks.push(cb)
  }

  /**
   * Closes the underlying SQLite connection.
   */
  close(): void {
    this.db.close()
  }
}

/**
 * Opens (or creates) a SqliteStore at `dbPath` with WAL mode and schema initialized.
 */
export function openSqliteStore(dbPath: string): SqliteStore {
  return new SqliteStore(dbPath)
}
