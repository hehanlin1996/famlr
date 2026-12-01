import type { Assignment, Decision, Ticket, Trigger, TriggerDisposition } from '../core/index.ts'
import type { OutboxStatus } from './outbox.ts'
import type { SqliteRowRecord } from './sqlite-rows.ts'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DecisionKindValue } from '../shared/constants.ts'
import { key } from '../shared/ids.ts'
import { queryMappedRows, readSqliteNullableString, readSqliteNumber, readSqliteString } from './sqlite-rows.ts'

const QUERY_TICKET_PAYLOAD_SQL = 'SELECT payload FROM tickets WHERE id = ?'

export interface TraceOutboxItem {
  id: string
  source: string
  ticketId?: string
  channelKey: string
  kind: string
  status: OutboxStatus
  attempts: number
  lastError?: string
  createdAt: string
  updatedAt: string
  textPreview: string
}

export interface TraceEffectItem {
  id: number
  kind: string
  key: string
  state: string
  attempts: number
  lastError?: string
  createdAtMs: number
  updatedAtMs: number
  createdAt: string
  updatedAt: string
  text?: string
}

export interface TraceTicketSummary {
  id: string
  slug: string
  title: string
  status: string
  summary: string
  driver?: string
  model?: string
  createdAt: string
  updatedAt: string
  endedAt?: string
}

export interface TraceLatency {
  triggerToDecisionMs?: number
  triggerToOutboxMs?: number
  outboxDeliveryMs?: number
  triggerToDeliveryMs?: number
}

export interface TraceEntry {
  trigger: {
    id: string
    source: string
    externalId?: string
    messageId?: string
    at: string
    human: boolean
    text: string
    meta: Record<string, unknown>
    disposition?: TriggerDisposition
  }
  evalId?: string
  decision?: {
    id: string
    evalId: string
    kind: Decision['kind']
    ticketId?: string
    replyText?: string
    at: string
  }
  tickets: TraceTicketSummary[]
  outbox: TraceOutboxItem[]
  effects: TraceEffectItem[]
  mainNotices: TraceEffectItem[]
  latency: TraceLatency
}

export interface TraceReport {
  exists: boolean
  dbPath: string
  traces: TraceEntry[]
}

interface RawTriggerRow {
  id: string
  source: string
  external_id: string | null
  at: string
  payload: string
  disposition: string | null
}

interface RawOutboxRow {
  id: string
  source: string
  ticket_id: string | null
  channel_key: string
  kind: string
  status: OutboxStatus
  attempts: number
  last_error: string | null
  payload: string
  created_at: string
  updated_at: string
}

interface RawEffectRow {
  id: number
  kind: string
  key: string
  payload: string
  state: string
  attempts: number
  last_error: string | null
  created_at: number
  updated_at: number
}

function decodeTraceTriggerRow(r: SqliteRowRecord): RawTriggerRow {
  return { id: readSqliteString(r, 'id'), source: readSqliteString(r, 'source'), external_id: readSqliteNullableString(r, 'external_id'), at: readSqliteString(r, 'at'), payload: readSqliteString(r, 'payload'), disposition: readSqliteNullableString(r, 'disposition') }
}
function decodeTraceOutboxRow(r: SqliteRowRecord): RawOutboxRow {
  return { id: readSqliteString(r, 'id'), source: readSqliteString(r, 'source'), ticket_id: readSqliteNullableString(r, 'ticket_id'), channel_key: readSqliteString(r, 'channel_key'), kind: readSqliteString(r, 'kind'), status: readSqliteString(r, 'status') as OutboxStatus, attempts: readSqliteNumber(r, 'attempts'), last_error: readSqliteNullableString(r, 'last_error'), payload: readSqliteString(r, 'payload'), created_at: readSqliteString(r, 'created_at'), updated_at: readSqliteString(r, 'updated_at') }
}
function decodeTraceEffectRow(r: SqliteRowRecord): RawEffectRow {
  return { id: readSqliteNumber(r, 'id'), kind: readSqliteString(r, 'kind'), key: readSqliteString(r, 'key'), payload: readSqliteString(r, 'payload'), state: readSqliteString(r, 'state'), attempts: readSqliteNumber(r, 'attempts'), last_error: readSqliteNullableString(r, 'last_error'), created_at: readSqliteNumber(r, 'created_at'), updated_at: readSqliteNumber(r, 'updated_at') }
}

function diffMs(startIso: string | undefined, endIso: string | undefined): number | undefined {
  if (startIso === undefined || endIso === undefined) {
    return undefined
  }
  const start = Date.parse(startIso)
  const end = Date.parse(endIso)
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return undefined
  }
  return end - start
}

function parseDisposition(raw: string | null): TriggerDisposition | undefined {
  if (raw === null || raw === '') {
    return undefined
  }
  return JSON.parse(raw) as TriggerDisposition
}

function queryTriggersForTicket(database: DatabaseSync, ticket: Ticket): RawTriggerRow[] {
  const triggerIds = new Set<string>([ticket.origin.triggerId, ...ticket.origin.triggerIds])
  for (const input of ticket.inputs) {
    if (input.triggerId !== undefined && input.triggerId !== '') {
      triggerIds.add(input.triggerId)
    }
  }
  const ids = [...triggerIds].filter(Boolean)
  if (ids.length === 0) {
    return []
  }
  const placeholders = ids.map(() => '?').join(', ')
  return queryMappedRows(
    database.prepare(`SELECT id, source, external_id, at, payload, disposition FROM triggers WHERE id IN (${placeholders}) ORDER BY at DESC`),
    decodeTraceTriggerRow,
    ...ids,
  )
}

function queryTriggersById(database: DatabaseSync, id: string): RawTriggerRow[] {
  const direct = queryMappedRows(
    database.prepare('SELECT id, source, external_id, at, payload, disposition FROM triggers WHERE id = ?'),
    decodeTraceTriggerRow,
    id,
  )
  if (direct.length > 0) {
    return direct
  }

  const ticketRow = database
    .prepare(QUERY_TICKET_PAYLOAD_SQL)
    .get(id) as { payload: string } | undefined
  if (ticketRow) {
    return queryTriggersForTicket(database, JSON.parse(ticketRow.payload) as Ticket)
  }

  const decisionRows = queryMappedRows(
    database.prepare('SELECT id, eval_id FROM decisions WHERE eval_id = ? OR id = ?'),
    row => ({ id: readSqliteString(row, 'id'), eval_id: readSqliteString(row, 'eval_id') }),
    id,
    id,
  )
  const evalId = decisionRows[0]?.eval_id ?? id
  const decisionId = decisionRows[0]?.id ?? id

  const byEval = queryMappedRows(
    database.prepare(
      `SELECT id, source, external_id, at, payload, disposition FROM triggers
       WHERE json_extract(disposition, '$.evalId') = ?
          OR json_extract(disposition, '$.decisionId') = ?
       ORDER BY at DESC`,
    ),
    decodeTraceTriggerRow,
    evalId,
    decisionId,
  )
  if (byEval.length > 0) {
    return byEval
  }

  return queryMappedRows(
    database.prepare(
      `SELECT id, source, external_id, at, payload, disposition FROM triggers
       WHERE external_id = ? OR json_extract(payload, '$.meta.messageId') = ?
       ORDER BY at DESC`,
    ),
    decodeTraceTriggerRow,
    id,
    id,
  )
}

function findDecision(database: DatabaseSync, disposition: TriggerDisposition | undefined): Decision | undefined {
  if (disposition?.decisionId !== undefined && disposition.decisionId !== '') {
    const row = database
      .prepare('SELECT payload FROM decisions WHERE id = ?')
      .get(disposition.decisionId) as { payload: string } | undefined
    if (row) {
      return JSON.parse(row.payload) as Decision
    }
  }
  if (disposition?.evalId !== undefined && disposition.evalId !== '') {
    const row = database
      .prepare('SELECT payload FROM decisions WHERE eval_id = ?')
      .get(disposition.evalId) as { payload: string } | undefined
    if (row) {
      return JSON.parse(row.payload) as Decision
    }
  }
  return undefined
}

function collectTicketIds(disposition: TriggerDisposition | undefined, decision: Decision | undefined): string[] {
  const ids = new Set<string>()
  if (decision?.ticketId !== undefined && decision.ticketId !== '') {
    ids.add(decision.ticketId)
  }
  const fanoutIds = disposition?.fanout ?? []
  for (const id of fanoutIds) {
    ids.add(id)
  }
  const contextIds = disposition?.context ?? []
  for (const id of contextIds) {
    ids.add(id)
  }
  return [...ids]
}

function resolveTicketStatus(ticket: Ticket, latest: Assignment | undefined): string {
  if (ticket.ended !== undefined) {
    return ticket.ended.reason
  }
  return latest?.report?.state ?? latest?.state ?? 'open'
}

function summarizeTicket(ticket: Ticket): TraceTicketSummary {
  const latest = ticket.assignments.at(-1)
  const summary = latest?.report?.summary ?? ticket.title
  return {
    id: ticket.id,
    slug: ticket.slug,
    title: ticket.title,
    status: resolveTicketStatus(ticket, latest),
    summary,
    ...(latest?.driver !== undefined && { driver: latest.driver }),
    ...(latest?.model !== undefined && { model: latest.model }),
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    endedAt: ticket.ended?.at,
  }
}

function loadTickets(database: DatabaseSync, ticketIds: string[]): TraceTicketSummary[] {
  const summaries: TraceTicketSummary[] = []
  const statement = database.prepare(QUERY_TICKET_PAYLOAD_SQL)
  for (const ticketId of ticketIds) {
    const row = statement.get(ticketId) as { payload: string } | undefined
    if (row) {
      summaries.push(summarizeTicket(JSON.parse(row.payload) as Ticket))
    }
  }
  return summaries
}

function mapOutboxRow(row: RawOutboxRow): TraceOutboxItem {
  const parsed = JSON.parse(row.payload) as { text?: string }
  const text = parsed.text ?? ''
  return {
    id: row.id,
    source: row.source,
    ticketId: row.ticket_id ?? undefined,
    channelKey: row.channel_key,
    kind: row.kind,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    textPreview: text.length > 120 ? `${text.slice(0, 120)}...` : text,
  }
}

function loadOutbox(options: {
  database: DatabaseSync
  triggerId: string
  evalId: string | undefined
  ticketIds: string[]
}): TraceOutboxItem[] {
  const { database, triggerId, evalId, ticketIds } = options
  const idCandidates: string[] = []
  if (evalId !== undefined && evalId !== '') {
    idCandidates.push(key('direct_reply', evalId))
  }
  for (const ticketId of ticketIds) {
    idCandidates.push(key('ack', ticketId, triggerId))
  }

  const seen = new Set<string>()
  const items: TraceOutboxItem[] = []
  const addRows = (rows: RawOutboxRow[]): void => {
    for (const row of rows) {
      if (seen.has(row.id)) {
        continue
      }
      seen.add(row.id)
      items.push(mapOutboxRow(row))
    }
  }

  if (idCandidates.length > 0) {
    const placeholders = idCandidates.map(() => '?').join(', ')
    const rows = queryMappedRows(
      database.prepare(`SELECT * FROM outbox WHERE id IN (${placeholders}) ORDER BY created_at ASC`),
      decodeTraceOutboxRow,
      ...idCandidates,
    )
    addRows(rows)
  }

  if (ticketIds.length > 0) {
    const placeholders = ticketIds.map(() => '?').join(', ')
    const rows = queryMappedRows(
      database.prepare(`SELECT * FROM outbox WHERE ticket_id IN (${placeholders}) ORDER BY created_at ASC`),
      decodeTraceOutboxRow,
      ...ticketIds,
    )
    addRows(rows)
  }

  return items.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
}

function mapEffectRow(row: RawEffectRow): TraceEffectItem {
  let text: string | undefined
  try {
    const parsed = JSON.parse(row.payload) as { text?: unknown }
    if (typeof parsed.text === 'string') {
      text = parsed.text
    }
  }
  catch {
    // ignore malformed payload
  }
  return {
    id: row.id,
    kind: row.kind,
    key: row.key,
    state: row.state,
    attempts: row.attempts,
    lastError: row.last_error ?? undefined,
    createdAtMs: row.created_at,
    updatedAtMs: row.updated_at,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    text,
  }
}

function loadEffects(
  database: DatabaseSync,
  evalId: string | undefined,
  ticketIds: string[],
): { effects: TraceEffectItem[], mainNotices: TraceEffectItem[] } {
  const keys = [
    ...(evalId !== undefined && evalId !== '' ? [evalId] : []),
    ...ticketIds,
  ]
  const effects: TraceEffectItem[] = []
  if (keys.length > 0) {
    const placeholders = keys.map(() => '?').join(', ')
    const rows = queryMappedRows(
      database.prepare(`SELECT * FROM effects WHERE key IN (${placeholders}) ORDER BY created_at ASC, id ASC`),
      decodeTraceEffectRow,
      ...keys,
    )
    for (const row of rows) {
      effects.push(mapEffectRow(row))
    }
  }

  const mainNotices: TraceEffectItem[] = []
  if (ticketIds.length > 0) {
    const noticeRows = queryMappedRows(
      database.prepare('SELECT * FROM effects WHERE kind = \'main.notice\' ORDER BY created_at ASC, id ASC'),
      decodeTraceEffectRow,
    )
    for (const row of noticeRows) {
      const mapped = mapEffectRow(row)
      if (mapped.text !== undefined && ticketIds.some(ticketId => mapped.text!.includes(ticketId))) {
        mainNotices.push(mapped)
      }
    }
  }

  return { effects, mainNotices }
}

function computeLatency(
  triggerAt: string,
  decision: Decision | undefined,
  outbox: TraceOutboxItem[],
): TraceLatency {
  const primaryOutbox = outbox.find(item => item.kind === DecisionKindValue.DirectReply || item.kind === 'result') ?? outbox[0]
  const sentOutbox = outbox.find(item => item.status === 'sent' && (item.kind === DecisionKindValue.DirectReply || item.kind === 'result'))
    ?? outbox.find(item => item.status === 'sent')

  return {
    triggerToDecisionMs: diffMs(triggerAt, decision?.at),
    triggerToOutboxMs: diffMs(triggerAt, primaryOutbox?.createdAt),
    outboxDeliveryMs: sentOutbox ? diffMs(sentOutbox.createdAt, sentOutbox.updatedAt) : undefined,
    triggerToDeliveryMs: sentOutbox ? diffMs(triggerAt, sentOutbox.updatedAt) : undefined,
  }
}

function buildTraceEntry(database: DatabaseSync, row: RawTriggerRow): TraceEntry {
  const trigger = JSON.parse(row.payload) as Trigger
  const disposition = parseDisposition(row.disposition)
  const decision = findDecision(database, disposition)
  const evalId = disposition?.evalId ?? decision?.evalId
  const ticketIds = collectTicketIds(disposition, decision)
  const tickets = loadTickets(database, ticketIds)
  const outbox = loadOutbox({ database, triggerId: trigger.id, evalId, ticketIds })
  const { effects, mainNotices } = loadEffects(database, evalId, ticketIds)
  const messageId = typeof trigger.meta.messageId === 'string' ? trigger.meta.messageId : undefined

  return {
    trigger: {
      id: trigger.id,
      source: trigger.source,
      externalId: trigger.externalId,
      messageId,
      at: trigger.at,
      human: trigger.human ?? true,
      text: trigger.text,
      meta: trigger.meta,
      disposition,
    },
    evalId,
    decision: decision
      ? {
          id: decision.id,
          evalId: decision.evalId,
          kind: decision.kind,
          ticketId: decision.ticketId,
          replyText: decision.replyText,
          at: decision.at,
        }
      : undefined,
    tickets,
    outbox,
    effects,
    mainNotices,
    latency: computeLatency(trigger.at, decision, outbox),
  }
}

/**
 * Queries an open SQLite database connection for trace entries matching an optional id.
 */
export function queryTraceOnDatabase(database: DatabaseSync, options: { id?: string, limit?: number } = {}): TraceEntry[] {
  const limit = Math.max(1, Math.floor(options.limit ?? 10))
  const rows = options.id !== undefined && options.id !== ''
    ? queryTriggersById(database, options.id)
    : queryMappedRows(
        database.prepare('SELECT id, source, external_id, at, payload, disposition FROM triggers ORDER BY at DESC LIMIT ?'),
        decodeTraceTriggerRow,
        limit,
      )
  return rows.map(row => buildTraceEntry(database, row))
}

/**
 * Queries `state.db` in read-only mode to correlate triggers, decisions, tickets, outbox, effects, and notices.
 * Returns `exists: false` without creating a database file if `state.db` is missing.
 */
export function queryTrace(options: { famlrHome: string, id?: string, limit?: number }): TraceReport {
  const databasePath = path.join(options.famlrHome, 'state.db')
  if (!fs.existsSync(databasePath)) {
    return { exists: false, dbPath: databasePath, traces: [] }
  }

  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    return {
      exists: true,
      dbPath: databasePath,
      traces: queryTraceOnDatabase(database, options),
    }
  }
  finally {
    database.close()
  }
}
