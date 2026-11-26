import { latestAssignment, type Ticket, type TicketEnded } from './model.ts'

export type TicketStage =
  | { stage: 'ended'; reason: TicketEnded['reason'] }
  | { stage: 'person'; action: 'delivery' | 'answer' | 'review' | 'blocked' | 'failed' }
  | { stage: 'working'; action?: 'queued' }
  | { stage: 'idle' }

/**
 * Derives the current ticket stage in strict precedence order.
 */
export function ticketStage(ticket: Ticket): TicketStage {
  if (ticket.ended) {
    return { stage: 'ended', reason: ticket.ended.reason }
  }
  if (ticket.delivery) {
    return { stage: 'person', action: 'delivery' }
  }
  if (ticket.attention && !ticket.attention.answeredAt) {
    return { stage: 'person', action: 'answer' }
  }

  const latest = latestAssignment(ticket)
  const reportState = latest?.report?.state
  if (reportState === 'ready') {
    return { stage: 'person', action: 'review' }
  }
  if (reportState === 'blocked') {
    return { stage: 'person', action: 'blocked' }
  }
  if (reportState === 'failed' || latest?.state === 'failed' || latest?.state === 'interrupted') {
    return { stage: 'person', action: 'failed' }
  }

  if (ticket.undelivered.length > 0 || latest?.state === 'queued') {
    return { stage: 'working', action: 'queued' }
  }
  if (reportState === 'waiting') {
    return { stage: 'idle' }
  }
  return { stage: 'working' }
}

/**
 * Returns true when a live ticket can be retried after a delivery, execution, or worker failure/block.
 */
export function canRetry(ticket: Ticket): boolean {
  if (ticket.ended) {
    return false
  }
  if (ticket.delivery) {
    return true
  }
  const latest = latestAssignment(ticket)
  if (!latest) {
    return false
  }
  if (latest.state === 'failed' || latest.state === 'interrupted') {
    return true
  }
  return latest.report?.state === 'blocked' || latest.report?.state === 'failed'
}
