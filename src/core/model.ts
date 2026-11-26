import { threadKey } from './ids.ts'
import type { Repositories } from './ports.ts'
import type { Reason } from './reasons.ts'

export interface ActorRef {
  source: string
  id: string
  name?: string
}

export interface ThreadRef {
  source: string
  id: string
}

export interface ChannelRef {
  source: string
  thread: ThreadRef
  replyTo?: string
  meta?: Record<string, unknown>
}

export type Strength = 'explicit' | 'inferred'

export type AcceptMode = 'off' | 'observe' | 'auto'

export interface Trigger {
  id: string
  source: string
  externalId?: string
  threads: ThreadRef[]
  actor: ActorRef
  isOwner: boolean
  strength: Strength
  at: string
  text: string
  channel?: ChannelRef
  mode?: AcceptMode
  meta: Record<string, unknown>
}

export interface TriggerDisposition {
  filtered?: Reason[]
  evalId?: string
  decisionId?: string
  fanout?: string[]
  context?: string[]
  handbacks?: string[]
  acked?: boolean
  at: string
}

export interface Evaluation {
  id: string
  threadKey: string
  triggerIds: string[]
  startedAt: string
  deadlineAt: string
  attempts: number
  decisionId?: string
  finishedAt?: string
}

export interface Thread {
  key: string
  ref: ThreadRef
  createdAt: string
  subscriptions: string[]
  context?: string[]
  pending: string[]
  evaluating?: Evaluation
  meta: Record<string, unknown>
}

export type DecisionKind =
  | 'direct_reply'
  | 'accept'
  | 'would_accept'
  | 'stop'
  | 'ignore'
  | 'unavailable'

export interface Decision {
  id: string
  evalId: string
  threadKey: string
  kind: DecisionKind
  matchedRules: string[]
  reasons: Reason[]
  ticketId?: string
  replyText?: string
  at: string
}

export type AssignmentState =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'cancelled'

export type ReportState =
  | 'progress'
  | 'waiting'
  | 'attention'
  | 'ready'
  | 'blocked'
  | 'failed'
  | 'dropped'

export interface WorkerReport {
  state: ReportState
  summary: string
  question?: string
  at: string
}

export interface Assignment {
  id: string
  state: AssignmentState
  driver?: string
  model?: string
  cwd?: string
  sessionId?: string
  paneId?: string
  createdAt: string
  startedAt?: string
  endedAt?: string
  report?: WorkerReport
}

export interface TicketInput {
  id: string
  kind: 'trigger' | 'answer' | 'note' | 'system'
  triggerId?: string
  text?: string
  at: string
  isOwner: boolean
  deliveredAt?: string
  readAt?: string
}

export interface Follow {
  id: string
  ref: ThreadRef
  url?: string
  closed?: boolean
  createdAt: string
  closedAt?: string
}

export interface TicketAttention {
  id: string
  question: string
  at: string
  answeredAt?: string
}

export interface TicketDelivery {
  error: string
  at: string
}

export interface TicketEnded {
  reason: 'ready' | 'stopped' | 'dropped' | 'cancelled'
  at: string
  byOwner?: boolean
}

export interface Ticket {
  id: string
  slug: string
  title: string
  scope: string
  origin: {
    triggerId: string
    triggerIds: string[]
  }
  channels: ChannelRef[]
  follows?: Follow[]
  inputs: TicketInput[]
  undelivered: string[]
  assignments: Assignment[]
  attention?: TicketAttention
  delivery?: TicketDelivery
  ended?: TicketEnded
  createdAt: string
  updatedAt: string
}

/**
 * Returns true if the ticket has not ended.
 */
export function liveTicket(ticket: Ticket): boolean {
  return ticket.ended === undefined
}

/**
 * Returns the most recent assignment on the ticket, if any.
 */
export function latestAssignment(ticket: Ticket): Assignment | undefined {
  return ticket.assignments.at(-1)
}

/**
 * Returns the most recent running assignment on the ticket, if any.
 */
export function runningAssignment(ticket: Ticket): Assignment | undefined {
  for (let i = ticket.assignments.length - 1; i >= 0; i -= 1) {
    const assignment = ticket.assignments[i]
    if (assignment.state === 'running') {
      return assignment
    }
  }
  return undefined
}

/**
 * Returns true if the ticket currently requires human action or review.
 */
export function waitsForPerson(ticket: Ticket): boolean {
  if (ticket.ended) {
    return false
  }
  if (ticket.delivery) {
    return true
  }
  if (ticket.attention && !ticket.attention.answeredAt) {
    return true
  }
  const latest = latestAssignment(ticket)
  const reportState = latest?.report?.state
  if (reportState === 'blocked' || reportState === 'failed') {
    return true
  }
  if (reportState === 'ready' && ticket.follows?.some((f) => !f.closed)) {
    return true
  }
  return false
}

function isResumableTicket(ticket: Ticket): boolean {
  if (!ticket.ended) {
    return true
  }
  return ticket.ended.reason !== 'stopped' && !ticket.ended.byOwner
}

/**
 * Returns the ticket IDs that own an incoming owner follow-up trigger via non-context thread subscriptions.
 */
export function followupOwners(
  trigger: Pick<Trigger, 'id' | 'isOwner' | 'threads'>,
  records: Pick<Repositories, 'threads' | 'tickets' | 'triggers'>,
): string[] {
  if (!trigger.isOwner) {
    return []
  }
  const disposition = records.triggers.getDisposition(trigger.id)
  const handbacks = new Set(disposition?.handbacks ?? [])
  const owners: string[] = []
  const seen = new Set<string>()

  for (const ref of trigger.threads) {
    const thread = records.threads.get(threadKey(ref))
    if (!thread) {
      continue
    }
    const contextSet = new Set(thread.context ?? [])
    for (const ticketId of thread.subscriptions) {
      if (seen.has(ticketId) || contextSet.has(ticketId) || handbacks.has(ticketId)) {
        continue
      }
      const ticket = records.tickets.get(ticketId)
      if (!ticket || !isResumableTicket(ticket)) {
        continue
      }
      seen.add(ticketId)
      owners.push(ticketId)
    }
  }

  return owners
}
