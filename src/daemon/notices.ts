import type { ReportReplyFallback } from '../agent/session/types.ts'
import type { DomainEvent, ReportState, Ticket, WorkerReport } from '../core/index.ts'
import type { SqliteStore } from '../store/index.ts'
import { key, latestAssignment } from '../core/index.ts'
import { TicketWorkerState } from '../shared/constants.ts'

const NON_FALLBACK_REPORT_STATES: ReadonlySet<ReportState> = new Set([
  TicketWorkerState.Progress,
  TicketWorkerState.Waiting,
  TicketWorkerState.Dropped,
])

const NON_TERMINAL_SILENT_STATES: ReadonlySet<ReportState> = new Set([
  TicketWorkerState.Progress,
  TicketWorkerState.Waiting,
])

export type NoticeReportFallback = ReportReplyFallback & {
  assignmentId?: string
}

export interface MainNotice {
  key: string
  text: string
  fallback?: NoticeReportFallback
}

export interface NoticeTicketStore {
  tickets: Pick<SqliteStore['tickets'], 'get'>
}

function formatTicketRequestLines(request: NonNullable<WorkerReport['requestTicket']>): string[] {
  return [
    `[Worker Ticket Request] title: ${request.title}`,
    `Requested Scope: ${request.scope}`,
    ...(request.driver !== undefined && request.driver !== '' ? [`Requested Driver: ${request.driver}`] : []),
    ...(request.model !== undefined && request.model !== '' ? [`Requested Model: ${request.model}`] : []),
    ...(request.reason !== undefined && request.reason !== '' ? [`Reason: ${request.reason}`] : []),
    'Action: Decide whether to spawn a new independent Ticket via famlr_dispatch_ticket while keeping the originating Ticket intact.',
  ]
}

/**
 * Formats a WorkerReport into a Main notice string, or returns undefined if the state is silent.
 * `progress` and `waiting` stay silent unless `requestTicket` is present; `attention`, `ready`, `blocked`, `failed`, and `dropped` wake Main when not auto-delivered.
 */
export function formatReportNotice(ticket: Ticket, report: WorkerReport): string | undefined {
  const hasTicketRequest = report.requestTicket !== undefined
  const isSilentNonRequest = report.silent === true || NON_TERMINAL_SILENT_STATES.has(report.state)
  if (!hasTicketRequest && isSilentNonRequest) {
    return undefined
  }
  const lines = [
    `[Worker Report] Ticket ${ticket.id} (${ticket.slug}) — state: ${report.state}`,
    report.summary ? `Summary: ${report.summary}` : '',
    report.question !== undefined && report.question !== '' ? `Question: ${report.question}` : '',
    ...(report.requestTicket ? formatTicketRequestLines(report.requestTicket) : []),
    `Reported at: ${report.at}`,
  ].filter(Boolean)
  return lines.join('\n')
}

function buildReportFallback(
  event: Extract<DomainEvent, { type: 'assignment.reported' }>,
  ticket: Ticket,
  report: WorkerReport,
): NoticeReportFallback | undefined {
  if (ticket.channels.length === 0) {
    return undefined
  }
  if (ticket.silentWhenReady === true && event.state === TicketWorkerState.Ready) {
    return undefined
  }
  if (NON_FALLBACK_REPORT_STATES.has(event.state)) {
    return undefined
  }
  const fallbackText = [report.summary, report.question].filter(Boolean).join('\n\n').trim()
  if (fallbackText === '') {
    return undefined
  }
  return {
    idempotencyKey: key('fallback_reply', event.ticketId, event.assignmentId, event.state, event.at),
    ticketId: event.ticketId,
    assignmentId: event.assignmentId,
    purpose: event.state === TicketWorkerState.Ready ? 'result' : 'attention',
    text: fallbackText,
    reportedAt: event.at,
  }
}

function resolveAssignmentReport(
  event: Extract<DomainEvent, { type: 'assignment.reported' }>,
  ticket: Ticket,
): WorkerReport {
  const assignment = ticket.assignments.find(a => a.id === event.assignmentId) ?? latestAssignment(ticket)
  return assignment?.report ?? {
    state: event.state,
    summary: '',
    at: event.at,
  }
}

function noticeForAutoDeliveredReport(
  event: Extract<DomainEvent, { type: 'assignment.reported' }>,
  store: NoticeTicketStore,
): MainNotice | undefined {
  if (event.requestTicket === undefined) {
    return undefined
  }
  const ticket = store.tickets.get(event.ticketId)
  const label = ticket ? `${ticket.id} (${ticket.slug})` : event.ticketId
  const lines = [
    ...formatTicketRequestLines(event.requestTicket),
    `Originating Ticket: ${label} (state: ${event.state})`,
    `Reported at: ${event.at}`,
  ]
  return {
    key: key('ticket_request', event.ticketId, event.assignmentId, event.at),
    text: lines.join('\n'),
  }
}

function noticeFromAssignmentReported(
  event: Extract<DomainEvent, { type: 'assignment.reported' }>,
  store: NoticeTicketStore,
): MainNotice | undefined {
  if (event.autoDelivered === true) {
    return noticeForAutoDeliveredReport(event, store)
  }

  const hasTicketRequest = event.requestTicket !== undefined
  const isSilentNonRequest = event.silent === true || NON_TERMINAL_SILENT_STATES.has(event.state)
  if (!hasTicketRequest && isSilentNonRequest) {
    return undefined
  }
  const ticket = store.tickets.get(event.ticketId)
  if (!ticket) {
    return {
      key: key('report', event.ticketId, event.assignmentId, event.state, event.at),
      text: `[Worker Report] Ticket ${event.ticketId} — state: ${event.state} at ${event.at}`,
    }
  }
  const report = resolveAssignmentReport(event, ticket)
  const text = formatReportNotice(ticket, report)
  if (text === undefined || text === '')
    return undefined
  const fallback = buildReportFallback(event, ticket, report)
  return {
    key: key('report', event.ticketId, event.assignmentId, event.state, event.at),
    text,
    ...(fallback && { fallback }),
  }
}

function noticeFromTicketStalled(
  event: Extract<DomainEvent, { type: 'ticket.stalled' }>,
  store: NoticeTicketStore,
): MainNotice {
  const ticket = store.tickets.get(event.ticketId)
  const label = ticket ? `${ticket.id} (${ticket.slug})` : event.ticketId
  const lastReport = ticket ? latestAssignment(ticket)?.report?.state : undefined
  return {
    key: key('ticket_stalled', event.ticketId, event.at),
    text: [
      `[Worker Stalled] Ticket ${label} kept ending its turn without calling famlr_complete, even after ${event.nudges} automatic watchdog nudge(s).`,
      `Last report state: ${lastReport ?? 'none'}`,
      `Action: Inspect it via famlr_query({ target: 'ticket', id: '${event.ticketId}' }), then continue it with famlr_followup_ticket({ ticketId: '${event.ticketId}', text }), spawn a replacement via famlr_dispatch_ticket, stop it, or ask the Owner via famlr_reply when judgment is needed.`,
      `Detected at: ${event.at}`,
    ].join('\n'),
  }
}

/**
 * Translates DomainEvents into Main session notices/relays.
 */
export function noticeFromDomainEvent(
  event: DomainEvent,
  store: NoticeTicketStore,
): MainNotice | undefined {
  if (event.type === 'assignment.reported') {
    return noticeFromAssignmentReported(event, store)
  }
  if (event.type === 'ticket.stalled') {
    return noticeFromTicketStalled(event, store)
  }
  if (event.type === 'goal.auto_paused') {
    return {
      key: key('goal_paused', event.goalId, String(event.consecutiveFailures), event.at),
      text: `[Goal Auto-Paused] Goal ${event.goalId} (${event.slug}) was paused after ${event.consecutiveFailures} consecutive failures (latest ticket: ${event.ticketId}).`,
    }
  }
  return undefined
}
