import {
  key,
  latestAssignment,
  type DomainEvent,
  type Ticket,
  type WorkerReport,
} from '../core/index.ts'
import type { SqliteStore } from '../store/index.ts'

export interface MainNotice {
  key: string
  text: string
}

/**
 * Formats a WorkerReport into a Main notice string, or returns undefined if the state is silent.
 * `progress` and `waiting` stay silent; `attention`, `ready`, `blocked`, `failed`, and `dropped` wake Main.
 */
export function formatReportNotice(ticket: Ticket, report: WorkerReport): string | undefined {
  if (report.state === 'progress' || report.state === 'waiting') {
    return undefined
  }
  const lines = [
    `[Worker Report] Ticket ${ticket.id} (${ticket.slug}) — state: ${report.state}`,
    report.summary ? `Summary: ${report.summary}` : '',
    report.question ? `Question: ${report.question}` : '',
    `Reported at: ${report.at}`,
  ].filter(Boolean)
  return lines.join('\n')
}

/**
 * Translates DomainEvents into Main session notices/relays.
 */
export function noticeFromDomainEvent(
  event: DomainEvent,
  store: SqliteStore,
  seenInputIds: Set<string>,
): MainNotice | undefined {
  if (event.type === 'assignment.reported') {
    if (event.state === 'progress' || event.state === 'waiting') {
      return undefined
    }
    const ticket = store.tickets.get(event.ticketId)
    if (!ticket) {
      return {
        key: key('report', event.ticketId, event.assignmentId, event.state, event.at),
        text: `[Worker Report] Ticket ${event.ticketId} — state: ${event.state} at ${event.at}`,
      }
    }
    const assignment =
      ticket.assignments.find((a) => a.id === event.assignmentId) ?? latestAssignment(ticket)
    const report: WorkerReport = assignment?.report ?? {
      state: event.state,
      summary: '',
      at: event.at,
    }
    const text = formatReportNotice(ticket, report)
    if (!text) return undefined
    return {
      key: key('report', event.ticketId, event.assignmentId, event.state, event.at),
      text,
    }
  }

  if (event.type === 'ticket.updated') {
    const ticket = store.tickets.get(event.ticketId)
    if (!ticket) return undefined
    const latestInput = ticket.inputs.at(-1)
    if (
      !latestInput ||
      latestInput.kind !== 'trigger' ||
      !latestInput.isOwner ||
      !latestInput.triggerId ||
      seenInputIds.has(latestInput.id)
    ) {
      return undefined
    }
    const disposition = store.triggers.getDisposition(latestInput.triggerId)
    if (!disposition?.fanout?.includes(ticket.id)) {
      return undefined
    }
    seenInputIds.add(latestInput.id)
    return {
      key: key('followup-notice', ticket.id, latestInput.id),
      text: `[Notice (read-only)] Owner follow-up on ticket ${ticket.id} (${ticket.slug}) routed directly to executor:\n${latestInput.text}`,
    }
  }

  return undefined
}
