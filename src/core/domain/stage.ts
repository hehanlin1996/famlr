import type { Ticket, TicketEnded } from './model.ts'
import { TicketWorkerState } from '../../shared/constants.ts'
import { latestAssignment } from './model.ts'

export type TicketStage
  = | { stage: 'ended', reason: TicketEnded['reason'] }
    | { stage: 'person', action: 'delivery' | 'answer' | 'review' | 'blocked' | 'failed' }
    | { stage: 'working', action?: 'queued' }
    | { stage: 'idle' }

const REPORT_PERSON_ACTION: Partial<Record<NonNullable<Ticket['assignments'][number]['report']>['state'], 'review' | 'blocked' | 'failed'>> = {
  ready: 'review',
  blocked: 'blocked',
  failed: 'failed',
}

function isFailedAssignment(latest: Ticket['assignments'][number] | undefined): boolean {
  return latest?.state === 'failed' || latest?.state === 'interrupted'
}

function stageFromAssignment(ticket: Ticket): TicketStage {
  const latest = latestAssignment(ticket)
  const reportState = latest?.report?.state
  const personAction = reportState === undefined ? undefined : REPORT_PERSON_ACTION[reportState]
  if (personAction !== undefined) {
    return { stage: 'person', action: personAction }
  }
  if (isFailedAssignment(latest)) {
    return { stage: 'person', action: 'failed' }
  }
  if (ticket.undelivered.length > 0 || latest?.state === 'queued') {
    return { stage: 'working', action: 'queued' }
  }
  return reportState === 'waiting' ? { stage: 'idle' } : { stage: 'working' }
}

/**
 * Derives the current ticket stage in strict precedence order.
 */
export function ticketStage(ticket: Ticket): TicketStage {
  if (ticket.ended !== undefined) {
    return { stage: 'ended', reason: ticket.ended.reason }
  }
  if (ticket.delivery !== undefined) {
    return { stage: 'person', action: 'delivery' }
  }
  if (ticket.attention !== undefined && (ticket.attention.answeredAt === undefined || ticket.attention.answeredAt === '')) {
    return { stage: 'person', action: 'answer' }
  }
  return stageFromAssignment(ticket)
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
  return latest.report?.state === TicketWorkerState.Blocked || latest.report?.state === TicketWorkerState.Failed
}
