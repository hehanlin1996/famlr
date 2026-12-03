import type { DatabaseSync } from 'node:sqlite'
import type { Assignment, Decision, Thread, Ticket, TicketEnded, Trigger } from '../core/index.ts'
import type { TicketDeliveryModeValue } from '../shared/constants.ts'
import { queryPayloadStrings } from './sqlite-rows.ts'

export interface PageResult<T> {
  items: T[]
  total: number
}

export interface TicketQueryOptions {
  limit?: number
  offset?: number
  ended?: boolean
}

export interface TriggerQueryOptions {
  limit?: number
  offset?: number
  source?: string
  threadId?: string
}

export interface StoreQueries {
  tickets: (options?: TicketQueryOptions) => PageResult<Ticket>
  compactTickets: (options?: TicketQueryOptions) => PageResult<CompactTicketSummary>
  triggers: (options?: TriggerQueryOptions) => PageResult<Trigger>
  decisions: (options?: { limit?: number, offset?: number, threadKey?: string }) => PageResult<Decision>
  threads: (options?: { limit?: number, offset?: number }) => PageResult<Thread>
}

export interface CompactTicketSummary {
  id: string
  slug: string
  title: string
  scope: string
  status: string
  goalId?: string
  parentTicketId?: string
  repo?: string
  deliveryMode?: TicketDeliveryModeValue
  silentWhenReady?: boolean
  driver?: string
  model?: string
  summary?: string
  question?: string
  assignmentCount: number
  inputCount: number
  undeliveredCount: number
  ended?: TicketEnded
  createdAt: string
  updatedAt: string
}

function assignDefined<K extends keyof CompactTicketSummary>(
  target: CompactTicketSummary,
  field: K,
  value: CompactTicketSummary[K],
): void {
  if (value !== undefined) {
    target[field] = value
  }
}

function resolveCompactStatus(ticket: Ticket, latest: Assignment | undefined): string {
  return ticket.ended?.reason ?? latest?.report?.state ?? latest?.state ?? 'open'
}

function populateTicketMetadata(target: CompactTicketSummary, ticket: Ticket): void {
  assignDefined(target, 'goalId', ticket.goalId)
  assignDefined(target, 'parentTicketId', ticket.parentTicketId)
  assignDefined(target, 'repo', ticket.repo)
  assignDefined(target, 'deliveryMode', ticket.deliveryMode)
  assignDefined(target, 'silentWhenReady', ticket.silentWhenReady)
  assignDefined(target, 'question', ticket.attention?.question)
  assignDefined(target, 'ended', ticket.ended)
}

function populateLatestAssignmentFields(target: CompactTicketSummary, latest: Assignment | undefined): void {
  if (!latest) {
    return
  }
  assignDefined(target, 'driver', latest.driver)
  assignDefined(target, 'model', latest.model)
  assignDefined(target, 'summary', latest.report?.summary)
}

/**
 * Projects a full Ticket into a compact summary omitting historical `inputs[]` and `assignments[]` arrays.
 */
export function toCompactTicket(ticket: Ticket): CompactTicketSummary {
  const latest = ticket.assignments.at(-1)
  const summary: CompactTicketSummary = {
    id: ticket.id,
    slug: ticket.slug,
    title: ticket.title,
    scope: ticket.scope,
    status: resolveCompactStatus(ticket, latest),
    assignmentCount: ticket.assignments.length,
    inputCount: ticket.inputs.length,
    undeliveredCount: ticket.undelivered.length,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
  }
  populateTicketMetadata(summary, ticket)
  populateLatestAssignmentFields(summary, latest)
  return summary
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

function queryTicketsPage(database: DatabaseSync, options: TicketQueryOptions = {}): PageResult<Ticket> {
  const limit = options.limit ?? 50
  const offset = options.offset ?? 0
  const hasEnded = options.ended !== undefined
  const endedValue = options.ended === true ? 1 : 0
  const totalRow = hasEnded
    ? (database.prepare('SELECT COUNT(*) AS total FROM tickets WHERE ended = ?').get(endedValue) as { total: number })
    : (database.prepare('SELECT COUNT(*) AS total FROM tickets').get() as { total: number })
  const payloads = hasEnded
    ? queryPayloadStrings(
        database.prepare('SELECT payload FROM tickets WHERE ended = ? ORDER BY updated_at DESC LIMIT ? OFFSET ?'),
        endedValue,
        limit,
        offset,
      )
    : queryPayloadStrings(
        database.prepare('SELECT payload FROM tickets ORDER BY updated_at DESC LIMIT ? OFFSET ?'),
        limit,
        offset,
      )
  return { items: payloads.map(raw => JSON.parse(raw) as Ticket), total: totalRow.total }
}

function queryTriggersPage(database: DatabaseSync, options: TriggerQueryOptions = {}): PageResult<Trigger> {
  const limit = options.limit ?? 50
  const offset = options.offset ?? 0
  const { whereSql, bindings } = buildTriggerWhereClause(options)
  const totalRow = database
    .prepare(`SELECT COUNT(*) AS total FROM triggers ${whereSql}`)
    .get(...bindings) as { total: number }
  const payloads = queryPayloadStrings(
    database.prepare(`SELECT payload FROM triggers ${whereSql} ORDER BY at DESC LIMIT ? OFFSET ?`),
    ...bindings,
    limit,
    offset,
  )
  return { items: payloads.map(raw => JSON.parse(raw) as Trigger), total: totalRow.total }
}

function queryDecisionsPage(
  database: DatabaseSync,
  options: { limit?: number, offset?: number, threadKey?: string } = {},
): PageResult<Decision> {
  const limit = options.limit ?? 50
  const offset = options.offset ?? 0
  const hasThread = options.threadKey !== undefined
  const totalRow = hasThread
    ? (database.prepare('SELECT COUNT(*) AS total FROM decisions WHERE thread_key = ?').get(options.threadKey!) as { total: number })
    : (database.prepare('SELECT COUNT(*) AS total FROM decisions').get() as { total: number })
  const payloads = hasThread
    ? queryPayloadStrings(
        database.prepare('SELECT payload FROM decisions WHERE thread_key = ? ORDER BY at DESC LIMIT ? OFFSET ?'),
        options.threadKey!,
        limit,
        offset,
      )
    : queryPayloadStrings(
        database.prepare('SELECT payload FROM decisions ORDER BY at DESC LIMIT ? OFFSET ?'),
        limit,
        offset,
      )
  return { items: payloads.map(raw => JSON.parse(raw) as Decision), total: totalRow.total }
}

function queryThreadsPage(
  database: DatabaseSync,
  options: { limit?: number, offset?: number } = {},
): PageResult<Thread> {
  const limit = options.limit ?? 50
  const offset = options.offset ?? 0
  const totalRow = database.prepare('SELECT COUNT(*) AS total FROM threads').get() as { total: number }
  const payloads = queryPayloadStrings(
    database.prepare('SELECT payload FROM threads ORDER BY created_at DESC LIMIT ? OFFSET ?'),
    limit,
    offset,
  )
  return { items: payloads.map(raw => JSON.parse(raw) as Thread), total: totalRow.total }
}

export function buildStoreQueries(database: DatabaseSync): StoreQueries {
  return {
    tickets: options => queryTicketsPage(database, options),
    compactTickets: (options) => {
      const page = queryTicketsPage(database, options)
      return { items: page.items.map(item => toCompactTicket(item)), total: page.total }
    },
    triggers: options => queryTriggersPage(database, options),
    decisions: options => queryDecisionsPage(database, options),
    threads: options => queryThreadsPage(database, options),
  }
}
