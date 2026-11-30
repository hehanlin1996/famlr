import type {
  Decision,
  DecisionRepo,
  Goal,
  GoalRepo,
  Repositories,
  Thread,
  ThreadRepo,
  Ticket,
  TicketRepo,
  Trigger,
  TriggerDisposition,
  TriggerRepo,
} from '../core/index.ts'
import type { PolicyConfig, SourceHealth, SourceRecord } from './policy.ts'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { migrateGoalsSchema, migrateMemoryUpkeepPrompt, migrateOutboxChannelIndex } from './migrations.ts'
import { PolicyConfigSchema, SourceRecordSchema } from './policy.ts'
import { initializeSchema } from './schema.ts'
import { Versions } from './versions.ts'

export interface PageResult<T> {
  items: T[]
  total: number
}

export interface SourceRepo {
  get: (id: string) => SourceRecord | undefined
  save: (source: SourceRecord) => void
  list: () => SourceRecord[]
  delete: (id: string) => boolean
  updateCursor: (id: string, cursor: unknown) => void
  updateHealth: (id: string, health: SourceHealth) => void
}

export type { GoalRepo } from '../core/index.ts'

export interface TriggerQueryOptions {
  limit?: number
  offset?: number
  source?: string
  threadId?: string
}

export interface StoreQueries {
  tickets: (options?: { limit?: number, offset?: number, ended?: boolean }) => PageResult<Ticket>
  triggers: (options?: TriggerQueryOptions) => PageResult<Trigger>
  decisions: (options?: { limit?: number, offset?: number, threadKey?: string }) => PageResult<Decision>
  threads: (options?: { limit?: number, offset?: number }) => PageResult<Thread>
}

function buildTriggerWhereClause(options: TriggerQueryOptions): { whereSql: string, bindings: Array<string | null> } {
  const clauses: string[] = []
  const bindings: Array<string | null> = []
  if (options.source !== undefined && options.source !== '') {
    clauses.push('source = ?')
    bindings.push(options.source)
  }
  if (options.threadId !== undefined && options.threadId !== '') {
    const sourceFilter = options.source !== undefined && options.source !== '' ? options.source : null
    clauses.push(
      `(json_extract(payload, '$.channel.thread.id') = ?`
      + ` OR EXISTS (SELECT 1 FROM json_each(payload, '$.threads')`
      + ` WHERE json_extract(value, '$.id') = ?`
      + ` AND (? IS NULL OR json_extract(value, '$.source') = ?)))`,
    )
    bindings.push(options.threadId, options.threadId, sourceFilter, sourceFilter)
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
  return { whereSql, bindings }
}

/**
 * SQLite-backed implementation of Repositories, SourceRepo, Versions, and paginated queries.
 */
export class SqliteStore implements Repositories {
  private txDepth = 0
  private savepointSeq = 0
  private afterCommitHooks: Array<() => void> = []

  readonly db: DatabaseSync
  readonly triggers: TriggerRepo
  readonly threads: ThreadRepo
  readonly tickets: TicketRepo
  readonly decisions: DecisionRepo
  readonly sources: SourceRepo
  readonly goals: GoalRepo
  readonly policyVersions: Versions<PolicyConfig>
  readonly sourceVersions: Versions<SourceRecord[]>
  readonly query: StoreQueries

  constructor(databasePath: string) {
    this.db = new DatabaseSync(databasePath)
    migrateGoalsSchema(this.db)
    migrateOutboxChannelIndex(this.db)
    initializeSchema(this.db)

    this.triggers = this.buildTriggersRepo()
    this.threads = this.buildThreadsRepo()
    this.tickets = this.buildTicketsRepo()
    this.decisions = this.buildDecisionsRepo()
    this.sources = this.buildSourcesRepo()
    this.goals = this.buildGoalsRepo()

    this.policyVersions = new Versions<PolicyConfig>(this.db, 'policy', {
      atomic: function_ => this.atomic(function_),
      schema: PolicyConfigSchema,
    })
    this.sourceVersions = new Versions<SourceRecord[]>(this.db, 'sources', {
      atomic: function_ => this.atomic(function_),
      schema: z.array(SourceRecordSchema),
    })

    this.query = this.buildQueries()
    migrateMemoryUpkeepPrompt(this.sources)
  }

  private buildTriggersRepo(): TriggerRepo {
    return {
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
        return row?.disposition !== undefined && row.disposition !== null && row.disposition !== ''
          ? (JSON.parse(row.disposition) as TriggerDisposition)
          : undefined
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
  }

  private buildThreadsRepo(): ThreadRepo {
    return {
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
        return rows.map(r => JSON.parse(r.payload) as Thread)
      },
    }
  }

  private buildTicketsRepo(): TicketRepo {
    return {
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
        return rows.map(r => JSON.parse(r.payload) as Ticket)
      },
    }
  }

  private buildDecisionsRepo(): DecisionRepo {
    return {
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
  }

  private buildSourcesRepo(): SourceRepo {
    return {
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
        return rows.map(r => SourceRecordSchema.parse(JSON.parse(r.payload)))
      },
      delete: (id) => {
        const result = this.db.prepare('DELETE FROM sources WHERE id = ?').run(id)
        return Number(result.changes) > 0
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
  }

  private buildGoalsRepo(): GoalRepo {
    return {
      create: (goal) => {
        this.db
          .prepare(
            `INSERT INTO goals (id, slug, status, created_at, updated_at, payload)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(goal.id, goal.slug, goal.status, goal.createdAt, goal.updatedAt, JSON.stringify(goal))
        return goal
      },
      get: (id) => {
        const row = this.db
          .prepare('SELECT payload FROM goals WHERE id = ?')
          .get(id) as { payload: string } | undefined
        return row ? (JSON.parse(row.payload) as Goal) : undefined
      },
      getBySlug: (slug) => {
        const row = this.db
          .prepare('SELECT payload FROM goals WHERE slug = ? ORDER BY created_at DESC LIMIT 1')
          .get(slug) as { payload: string } | undefined
        return row ? (JSON.parse(row.payload) as Goal) : undefined
      },
      list: (options) => {
        const rows = options?.status === undefined
          ? (this.db
              .prepare('SELECT payload FROM goals ORDER BY updated_at DESC')
              .all() as unknown as Array<{ payload: string }>)
          : (this.db
              .prepare('SELECT payload FROM goals WHERE status = ? ORDER BY updated_at DESC')
              .all(options.status) as unknown as Array<{ payload: string }>)
        return rows.map(r => JSON.parse(r.payload) as Goal)
      },
      update: (goal) => {
        const result = this.db
          .prepare(
            `UPDATE goals
             SET slug = ?, status = ?, updated_at = ?, payload = ?
             WHERE id = ?`,
          )
          .run(goal.slug, goal.status, goal.updatedAt, JSON.stringify(goal), goal.id)
        if (result.changes === 0) {
          throw new Error(`Unknown goal: ${goal.id}`)
        }
        return goal
      },
    }
  }

  private queryTickets(options: { limit?: number, offset?: number, ended?: boolean } = {}): PageResult<Ticket> {
    const limit = options.limit ?? 50
    const offset = options.offset ?? 0
    const hasEnded = options.ended !== undefined
    const endedValue = options.ended === true ? 1 : 0
    const totalRow = hasEnded
      ? (this.db.prepare('SELECT COUNT(*) AS total FROM tickets WHERE ended = ?').get(endedValue) as { total: number })
      : (this.db.prepare('SELECT COUNT(*) AS total FROM tickets').get() as { total: number })
    const rows = hasEnded
      ? (this.db
          .prepare('SELECT payload FROM tickets WHERE ended = ? ORDER BY updated_at DESC LIMIT ? OFFSET ?')
          .all(endedValue, limit, offset) as unknown as Array<{ payload: string }>)
      : (this.db
          .prepare('SELECT payload FROM tickets ORDER BY updated_at DESC LIMIT ? OFFSET ?')
          .all(limit, offset) as unknown as Array<{ payload: string }>)
    return { items: rows.map(r => JSON.parse(r.payload) as Ticket), total: totalRow.total }
  }

  private queryTriggers(options: TriggerQueryOptions = {}): PageResult<Trigger> {
    const limit = options.limit ?? 50
    const offset = options.offset ?? 0
    const { whereSql, bindings } = buildTriggerWhereClause(options)
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM triggers ${whereSql}`)
      .get(...bindings) as { total: number }
    const rows = this.db
      .prepare(`SELECT payload FROM triggers ${whereSql} ORDER BY at DESC LIMIT ? OFFSET ?`)
      .all(...bindings, limit, offset) as unknown as Array<{ payload: string }>
    return { items: rows.map(r => JSON.parse(r.payload) as Trigger), total: totalRow.total }
  }

  private queryDecisions(options: { limit?: number, offset?: number, threadKey?: string } = {}): PageResult<Decision> {
    const limit = options.limit ?? 50
    const offset = options.offset ?? 0
    const hasThread = options.threadKey !== undefined
    const totalRow = hasThread
      ? (this.db.prepare('SELECT COUNT(*) AS total FROM decisions WHERE thread_key = ?').get(options.threadKey!) as { total: number })
      : (this.db.prepare('SELECT COUNT(*) AS total FROM decisions').get() as { total: number })
    const rows = hasThread
      ? (this.db
          .prepare('SELECT payload FROM decisions WHERE thread_key = ? ORDER BY at DESC LIMIT ? OFFSET ?')
          .all(options.threadKey!, limit, offset) as unknown as Array<{ payload: string }>)
      : (this.db
          .prepare('SELECT payload FROM decisions ORDER BY at DESC LIMIT ? OFFSET ?')
          .all(limit, offset) as unknown as Array<{ payload: string }>)
    return { items: rows.map(r => JSON.parse(r.payload) as Decision), total: totalRow.total }
  }

  private queryThreads(options: { limit?: number, offset?: number } = {}): PageResult<Thread> {
    const limit = options.limit ?? 50
    const offset = options.offset ?? 0
    const totalRow = this.db.prepare('SELECT COUNT(*) AS total FROM threads').get() as { total: number }
    const rows = this.db
      .prepare('SELECT payload FROM threads ORDER BY created_at DESC LIMIT ? OFFSET ?')
      .all(limit, offset) as unknown as Array<{ payload: string }>
    return { items: rows.map(r => JSON.parse(r.payload) as Thread), total: totalRow.total }
  }

  private buildQueries(): StoreQueries {
    return {
      tickets: options => this.queryTickets(options),
      triggers: options => this.queryTriggers(options),
      decisions: options => this.queryDecisions(options),
      threads: options => this.queryThreads(options),
    }
  }

  /**
   * Executes `fn` inside a transaction (`BEGIN IMMEDIATE` at depth 0, `SAVEPOINT` when nested).
   * Rolls back on error and runs `afterCommit` callbacks only after the outermost commit succeeds.
   */
  atomic<T>(function_: () => T): T {
    if (this.txDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE')
      this.txDepth = 1
      let result: T
      try {
        result = function_()
        this.db.exec('COMMIT')
      }
      catch (error) {
        try {
          this.db.exec('ROLLBACK')
        }
        finally {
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
      const result = function_()
      this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      this.txDepth -= 1
      return result
    }
    catch (error) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      }
      finally {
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
  afterCommit(callback: () => void): void {
    if (this.txDepth === 0) {
      callback()
      return
    }
    this.afterCommitHooks.push(callback)
  }

  /**
   * Resets any in-flight `running` effects and `sending` outbox rows after a crash.
   */
  recoverInflight(): void {
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    this.atomic(() => {
      this.db
        .prepare('UPDATE effects SET state = \'waiting\', updated_at = ? WHERE state = \'running\'')
        .run(nowMs)
      this.db
        .prepare('UPDATE outbox SET status = \'pending\', updated_at = ? WHERE status = \'sending\'')
        .run(nowIso)
    })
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
export function openSqliteStore(databasePath: string): SqliteStore {
  return new SqliteStore(databasePath)
}
