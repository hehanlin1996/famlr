import type { TicketDeliveryModeValue } from '../../shared/constants.ts'
import type { Repositories } from './ports.ts'
import type { Reason } from './reasons.ts'
import { TicketDeliveryMode, TicketWorkerState } from '../../shared/constants.ts'
import { threadKey } from '../../shared/ids.ts'

export interface ActorReference {
  source: string
  id: string
  name?: string
}

export interface ThreadReference {
  source: string
  id: string
}

export interface ChannelReference {
  source: string
  thread: ThreadReference
  replyTo?: string
  meta?: Record<string, unknown>
}

export interface OutboundAttachment {
  path: string
  kind?: 'image' | 'file'
  name?: string
}

export type Strength = 'explicit' | 'inferred'

export type AcceptMode = 'off' | 'observe' | 'auto'

export type AddressedKind = 'direct' | 'mention'

export type AdmissionCellName
  = | 'listedUnaddressed'
    | 'unlistedAddressed'
    | 'unlistedUnaddressed'

export type MandateBasis = 'owner' | 'listed' | 'admission_cell' | 'bot' | 'followup'

export interface Mandate {
  policyRevision: number
  source: string
  scope: string
  scopeMeta?: Record<string, unknown>
  cell?: AdmissionCellName
  strength: Strength
  basis: MandateBasis
  actorId: string
  matchedRules: string[]
  at: string
}

export interface TriggerAttachment {
  kind?: string
  fileName?: string
  sizeBytes?: number
  localPath?: string
  pendingDownload?: boolean
  downloadHint?: string
  downloadError?: string
  sourceMeta?: Record<string, unknown>
}

export interface Trigger {
  id: string
  source: string
  externalId?: string
  threads: ThreadReference[]
  actor: ActorReference
  isOwner: boolean
  strength: Strength
  addressed?: AddressedKind
  human?: boolean
  scope?: string
  at: string
  text: string
  channel?: ChannelReference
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
  policyRevision?: number
  strength?: Strength
  basis?: MandateBasis
  cell?: AdmissionCellName
  scope?: string
  decisionId?: string
  finishedAt?: string
}

export interface Thread {
  key: string
  ref: ThreadReference
  createdAt: string
  subscriptions: string[]
  context?: string[]
  pending: string[]
  evaluating?: Evaluation
  meta: Record<string, unknown>
}

export type DecisionKind
  = | 'direct_reply'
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

export type AssignmentState
  = | 'queued'
    | 'running'
    | 'completed'
    | 'failed'
    | 'interrupted'
    | 'cancelled'

export type ReportState
  = | 'progress'
    | 'waiting'
    | 'attention'
    | 'ready'
    | 'blocked'
    | 'failed'
    | 'dropped'

export interface WorkerTicketRequest {
  title: string
  scope: string
  driver?: string
  model?: string
  reason?: string
}

export interface WorkerReport {
  state: ReportState
  summary: string
  question?: string
  silent?: boolean
  notify?: boolean
  attachments?: OutboundAttachment[]
  card?: Record<string, unknown>
  requestTicket?: WorkerTicketRequest
  /**
   * Self-scheduled wakeup time (ISO). Only valid with state `waiting`.
   */
  wakeAt?: string
  at: string
}

export interface TicketWakeup {
  at: string
  reason: 'self' | 'watchdog'
  note: string
  scheduledAt: string
}

export interface Assignment {
  id: string
  state: AssignmentState
  driver?: string
  model?: string
  cwd?: string
  worktreePath?: string
  worktreeRepoPath?: string
  sessionId?: string
  paneId?: string
  createdAt: string
  startedAt?: string
  endedAt?: string
  resultDeliveredAt?: string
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
  ref: ThreadReference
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

export type GoalStatus = 'active' | 'paused' | 'achieved' | 'cancelled'

export interface Goal {
  id: string
  slug: string
  title: string
  status: GoalStatus
  wikiPath: string
  channel: ChannelReference
  cooldownUntil?: string
  consecutiveFailures: number
  createdAt: string
  updatedAt: string
  closedAt?: string
}

export interface Ticket {
  id: string
  slug: string
  title: string
  scope: string
  goalId?: string
  parentTicketId?: string
  autonomousHops?: number
  repo?: string
  deliveryMode?: TicketDeliveryModeValue
  silentWhenReady?: boolean
  mandate?: Mandate
  origin: {
    triggerId: string
    triggerIds: string[]
  }
  channels: ChannelReference[]
  follows?: Follow[]
  inputs: TicketInput[]
  undelivered: string[]
  assignments: Assignment[]
  attention?: TicketAttention
  delivery?: TicketDelivery
  ended?: TicketEnded
  wakeup?: TicketWakeup
  stallNudges?: number
  stalledAt?: string
  createdAt: string
  updatedAt: string
}

/**
 * Resolves the effective delivery mode for a Ticket (`'main_review'` when linked to a Goal or parent Ticket, else `'engine_auto'`).
 */
export function resolveTicketDeliveryMode(
  ticket: Pick<Ticket, 'deliveryMode' | 'goalId' | 'parentTicketId'>,
): TicketDeliveryModeValue {
  if (ticket.deliveryMode !== undefined) {
    return ticket.deliveryMode
  }
  const hasGoal = ticket.goalId !== undefined && ticket.goalId !== ''
  const hasParent = ticket.parentTicketId !== undefined && ticket.parentTicketId !== ''
  return hasGoal || hasParent ? TicketDeliveryMode.MainReview : TicketDeliveryMode.EngineAuto
}

/**
 * Returns true if the ticket has not ended.
 */
export function isLiveTicket(ticket: Ticket): boolean {
  return ticket.ended === undefined
}

/**
 * Returns the most recent assignment on the ticket, if any.
 */
export function latestAssignment(ticket: Ticket): Assignment | undefined {
  return ticket.assignments.at(-1)
}

/**
 * Extracts driver and model configuration to inherit from a previous assignment.
 */
export function inheritAssignmentConfig(previous?: Assignment): Pick<Assignment, 'driver' | 'model'> {
  return {
    ...(previous?.driver !== undefined && { driver: previous.driver }),
    ...(previous?.model !== undefined && { model: previous.model }),
  }
}

/**
 * Returns the most recent running assignment on the ticket, if any.
 */
export function runningAssignment(ticket: Ticket): Assignment | undefined {
  for (let index = ticket.assignments.length - 1; index >= 0; index -= 1) {
    const assignment = ticket.assignments[index]
    if (assignment.state === 'running') {
      return assignment
    }
  }
  return undefined
}

function hasOpenAttention(ticket: Ticket): boolean {
  return ticket.attention !== undefined && (ticket.attention.answeredAt === undefined || ticket.attention.answeredAt === '')
}

function isActionableReportState(ticket: Ticket): boolean {
  const reportState = latestAssignment(ticket)?.report?.state
  if (reportState === TicketWorkerState.Blocked || reportState === TicketWorkerState.Failed) {
    return true
  }
  return reportState === TicketWorkerState.Ready && (ticket.follows?.some(f => f.closed !== true) ?? false)
}

/**
 * Returns true if the ticket currently requires human action or review.
 */
export function isWaitingForPerson(ticket: Ticket): boolean {
  if (ticket.ended !== undefined) {
    return false
  }
  if (ticket.delivery !== undefined || hasOpenAttention(ticket)) {
    return true
  }
  return isActionableReportState(ticket)
}

function isResumableTicket(ticket: Ticket): boolean {
  if (!ticket.ended) {
    return true
  }
  return ticket.ended.reason !== 'stopped' && ticket.ended.byOwner !== true
}

interface CollectThreadOwnersOptions {
  thread: Thread
  records: Pick<Repositories, 'tickets'>
  excluded: Set<string>
  owners: string[]
}

function collectThreadOwners(options: CollectThreadOwnersOptions): void {
  const { thread, records, excluded, owners } = options
  const contextSet = new Set(thread.context)
  for (const ticketId of thread.subscriptions) {
    if (excluded.has(ticketId) || contextSet.has(ticketId)) {
      continue
    }
    const ticket = records.tickets.get(ticketId)
    if (ticket && isResumableTicket(ticket)) {
      excluded.add(ticketId)
      owners.push(ticketId)
    }
  }
}

/**
 * Returns the ticket IDs that own an incoming owner follow-up trigger via non-context thread subscriptions.
 */
export function followupOwners(
  trigger: Pick<Trigger, 'id' | 'human' | 'threads'>,
  records: Pick<Repositories, 'threads' | 'tickets' | 'triggers'>,
): string[] {
  if (trigger.human === false) {
    return []
  }
  const disposition = records.triggers.getDisposition(trigger.id)
  const excluded = new Set(disposition?.handbacks)
  const owners: string[] = []

  for (const reference of trigger.threads) {
    const thread = records.threads.get(threadKey(reference))
    if (thread) {
      collectThreadOwners({ thread, records, excluded, owners })
    }
  }

  return owners
}
