import type { SQLInputValue, SQLOutputValue, StatementSync } from 'node:sqlite'

export type SqliteRowRecord = Record<string, SQLOutputValue>

export function readSqliteString(row: SqliteRowRecord, column: string): string {
  const value = row[column]
  return typeof value === 'string' ? value : String(value ?? '')
}

export function readSqliteNullableString(row: SqliteRowRecord, column: string): string | null {
  if (!Object.hasOwn(row, column) || row[column] === null) {
    return null
  }
  const value = row[column]
  return typeof value === 'string' ? value : String(value)
}

export function readSqliteNumber(row: SqliteRowRecord, column: string): number {
  const value = row[column]
  if (typeof value === 'number') {
    return value
  }
  if (typeof value === 'bigint') {
    return Number(value)
  }
  return Number(value ?? 0)
}

export function queryPayloadStrings(statement: StatementSync, ...parameters: SQLInputValue[]): string[] {
  return statement.all(...parameters).map(row => readSqliteString(row, 'payload'))
}

export function queryMappedRows<T>(
  statement: StatementSync,
  mapper: (row: SqliteRowRecord) => T,
  ...parameters: SQLInputValue[]
): T[] {
  return statement.all(...parameters).map(row => mapper(row))
}
