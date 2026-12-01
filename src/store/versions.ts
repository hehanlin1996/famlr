import type { DatabaseSync } from 'node:sqlite'
import type { ZodType } from 'zod'
import { queryMappedRows, readSqliteNumber, readSqliteString } from './sqlite-rows.ts'

export interface VersionEntry<T> {
  revision: number
  origin: string
  createdAt: string
  value: T
}

export interface VersionsOptions<T> {
  atomic: <R>(function_: () => R) => R
  schema?: ZodType<T>
  now?: () => string
}

interface VersionRow {
  revision: number
  origin: string
  created_at: string
  payload: string
}

/**
 * Append-only versioned snapshot store backed by the SQLite `versions` table.
 */
export class Versions<T> {
  private readonly db: DatabaseSync
  private readonly scope: string
  private readonly atomic: <R>(function_: () => R) => R
  private readonly schema?: ZodType<T>
  private readonly now: () => string

  constructor(
    database: DatabaseSync,
    scope: string,
    options: VersionsOptions<T>,
  ) {
    this.db = database
    this.scope = scope
    this.atomic = options.atomic
    this.schema = options.schema
    this.now = options.now ?? (() => new Date().toISOString())
  }

  private parseRow(row: VersionRow): VersionEntry<T> {
    const raw = JSON.parse(row.payload) as unknown
    const value = this.schema ? this.schema.parse(raw) : (raw as T)
    return {
      revision: row.revision,
      origin: row.origin,
      createdAt: row.created_at,
      value,
    }
  }

  /**
   * Returns the latest version entry, or undefined if none exists.
   */
  current(): VersionEntry<T> | undefined {
    const row = this.db
      .prepare(
        'SELECT revision, origin, created_at, payload FROM versions WHERE scope = ? ORDER BY revision DESC LIMIT 1',
      )
      .get(this.scope) as VersionRow | undefined
    return row ? this.parseRow(row) : undefined
  }

  /**
   * Returns the current highest revision number (0 if empty).
   */
  revision(): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(revision), 0) AS rev FROM versions WHERE scope = ?')
      .get(this.scope) as { rev: number }
    return row.rev
  }

  /**
   * Returns version history ordered newest-first.
   */
  history(limit = 50): VersionEntry<T>[] {
    const rows = queryMappedRows<VersionRow>(
      this.db.prepare(
        'SELECT revision, origin, created_at, payload FROM versions WHERE scope = ? ORDER BY revision DESC LIMIT ?',
      ),
      row => ({
        revision: readSqliteNumber(row, 'revision'),
        origin: readSqliteString(row, 'origin'),
        created_at: readSqliteString(row, 'created_at'),
        payload: readSqliteString(row, 'payload'),
      }),
      this.scope,
      limit,
    )
    return rows.map(row => this.parseRow(row))
  }

  /**
   * Saves a new snapshot revision and returns the created VersionEntry.
   */
  save(next: T, origin: string): VersionEntry<T> {
    const value = this.schema ? this.schema.parse(next) : next
    const createdAt = this.now()
    return this.atomic(() => {
      const revision = this.revision() + 1
      this.db
        .prepare(
          'INSERT INTO versions (scope, revision, origin, created_at, payload) VALUES (?, ?, ?, ?, ?)',
        )
        .run(this.scope, revision, origin, createdAt, JSON.stringify(value))
      return { revision, origin, createdAt, value }
    })
  }

  /**
   * Restores the payload of `targetRevision` as a brand-new revision.
   */
  rollback(targetRevision: number, origin: string): VersionEntry<T> {
    return this.atomic(() => {
      const row = this.db
        .prepare(
          'SELECT revision, origin, created_at, payload FROM versions WHERE scope = ? AND revision = ?',
        )
        .get(this.scope, targetRevision) as VersionRow | undefined
      if (!row) {
        throw new Error(`Unknown ${this.scope} revision: ${targetRevision}`)
      }
      const target = this.parseRow(row)
      return this.save(target.value, origin)
    })
  }
}
