import type { ReportReplyFallback } from '../agent/session/types.ts'
import type { DomainEvent, Ticket, WorkerReport } from '../core/index.ts'
import type { SqliteStore } from '../store/index.ts'
import { key, latestAssignment } from '../core/index.ts'

export interface MainNotice {
  key: string
  text: string
  fallback?: ReportReplyFallback
}

export interface NoticeTicketStore {
  tickets: Pick<SqliteStore['tickets'], 'get'>
}

/**
 * Formats a WorkerReport into a Main notice string, or returns undefined if the state is silent.
 * `progress` and `waiting` stay silent; `attention`, `ready`, `blocked`, `failed`, and `dropped` wake Main.
 */
function formatTicketRequestLines(request: NonNullable<WorkerReport['requestTicket']>): string[] {
  return [
    `[Worker Ticket Request] title: ${request.title}`,
    `Requested Scope: ${request.scope}`,
    ...(request.driver !== undefined && request.driver !== '' ? [`Requested Driver: ${request.driver}`] : []),
    ...(request.model !== undefined && request.model !== '' ? [`Requested Model: ${request.model}`] : []),
    ...(request.reason !== undefined && request.reason !== '' ? [`Reason: ${request.reason}`] : []),
    'Action: Decide whether to spawn a new independent Ticket for this request while keeping the originating Ticket intact.',
  ]
}

export function formatReportNotice(ticket: Ticket, report: WorkerReport): string | undefined {
  const hasTicketRequest = report.requestTicket !== undefined
  if (!hasTicketRequest && (report.silent === true || report.state === 'progress' || report.state === 'waiting')) {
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
): ReportReplyFallback | undefined {
  if (ticket.channels.length === 0) {
    return undefined
  }
  const fallbackText = [report.summary, report.question].filter(Boolean).join('\n\n').trim()
  if (fallbackText === '') {
    return undefined
  }
  return {
    idempotencyKey: key('fallback_reply', event.ticketId, event.assignmentId, event.state, event.at),
    ticketId: event.ticketId,
    purpose: event.state === 'ready' ? 'result' : 'attention',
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

function noticeFromAssignmentReported(
  event: Extract<DomainEvent, { type: 'assignment.reported' }>,
  store: NoticeTicketStore,
): MainNotice | undefined {
  const hasTicketRequest = event.requestTicket !== undefined
  if (!hasTicketRequest && (event.silent === true || event.state === 'progress' || event.state === 'waiting')) {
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
      `[Worker Stalled] Ticket ${label} kept ending its turn without a terminal famlr_report, even after ${event.nudges} automatic watchdog nudge(s).`,
      `Last report state: ${lastReport ?? 'none'}`,
      `Action: Inspect it via famlr_query({ target: 'ticket', id: '${event.ticketId}' }), then continue it with famlr_dispatch({ action: 'followup', ticketId: '${event.ticketId}', text }), stop it, or ask the Owner via famlr_reply when judgment is needed.`,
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
