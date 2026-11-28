import type { DomainEvent, Ticket, WorkerReport } from '../core/index.ts'
import type { SqliteStore } from '../store/index.ts'
import { key, latestAssignment } from '../core/index.ts'

export interface MainNotice {
  key: string
  text: string
}

/**
 * Formats a WorkerReport into a Main notice string, or returns undefined if the state is silent.
 * `progress` and `waiting` stay silent; `attention`, `ready`, `blocked`, `failed`, and `dropped` wake Main.
 */
export function formatReportNotice(ticket: Ticket, report: WorkerReport): string | undefined {
  if (report.silent === true || report.state === 'progress' || report.state === 'waiting') {
    return undefined
  }
  const lines = [
    `[Worker Report] Ticket ${ticket.id} (${ticket.slug}) — state: ${report.state}`,
    report.summary ? `Summary: ${report.summary}` : '',
    report.question !== undefined && report.question !== '' ? `Question: ${report.question}` : '',
    `Reported at: ${report.at}`,
  ].filter(Boolean)
  return lines.join('\n')
}

function noticeFromAssignmentReported(
  event: Extract<DomainEvent, { type: 'assignment.reported' }>,
  store: SqliteStore,
): MainNotice | undefined {
  if (event.silent === true || event.state === 'progress' || event.state === 'waiting') {
    return undefined
  }
  const ticket = store.tickets.get(event.ticketId)
  if (!ticket) {
    return {
      key: key('report', event.ticketId, event.assignmentId, event.state, event.at),
      text: `[Worker Report] Ticket ${event.ticketId} — state: ${event.state} at ${event.at}`,
    }
  }
  const assignment
    = ticket.assignments.find(a => a.id === event.assignmentId) ?? latestAssignment(ticket)
  const report: WorkerReport = assignment?.report ?? {
    state: event.state,
    summary: '',
    at: event.at,
  }
  const text = formatReportNotice(ticket, report)
  if (text === undefined || text === '')
    return undefined
  return {
    key: key('report', event.ticketId, event.assignmentId, event.state, event.at),
    text,
  }
}

/**
 * Translates DomainEvents into Main session notices/relays.
 */
export function noticeFromDomainEvent(
  event: DomainEvent,
  store: SqliteStore,
): MainNotice | undefined {
  if (event.type === 'assignment.reported') {
    return noticeFromAssignmentReported(event, store)
  }
  if (event.type === 'goal.auto_paused') {
    return {
      key: key('goal_paused', event.goalId, String(event.consecutiveFailures), event.at),
      text: `[Goal Auto-Paused] Goal ${event.goalId} (${event.slug}) was paused after ${event.consecutiveFailures} consecutive failures (latest ticket: ${event.ticketId}).`,
    }
  }
  return undefined
}
