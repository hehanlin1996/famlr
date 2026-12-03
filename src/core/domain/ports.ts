import type {
  AcceptMode,
  ActorReference,
  AdmissionCellName,
  ChannelReference,
  Decision,
  DecisionKind,
  Goal,
  GoalStatus,
  Mandate,
  MandateBasis,
  OutboundAttachment,
  ReportState,
  Strength,
  Thread,
  Ticket,
  Trigger,
  TriggerDisposition,
  WorkerTicketRequest,
} from './model.ts'
import type { Reason } from './reasons.ts'

export interface ScopeResolution {
  listened: boolean
  observed: boolean
  row?: string
  reason?: string
}

export interface GateContext {
  hasOwnTickets?: boolean
}

export type GateResult
  = | {
    allow: true
    mode: AcceptMode
    strength?: Strength
    basis?: MandateBasis
    cell?: AdmissionCellName
    scope?: string
  }
  | { allow: false, reasons: Reason[] }

export interface PolicyView {
  isPaused: () => boolean
  policyRevision: () => number
  isOwner: (actor: ActorReference) => boolean
  isTrustedBuiltinSource?: (source: string) => boolean
  canControlTicket: (actor: ActorReference, ticket?: Ticket) => boolean
  resolveScope: (source: string, meta?: Record<string, unknown>) => ScopeResolution
  gate: (trigger: Trigger, context?: GateContext) => GateResult
  admitsInferred: (matchedRules: string[]) => boolean
  revalidate: (
    mandate: Mandate | undefined,
    fallbackActor?: ActorReference,
  ) => { ok: true } | { ok: false, reason: string }
  sourceMode: (source: string) => AcceptMode
  maxConcurrentExecutors: () => number
  stallWatchdog?: () => StallWatchdogConfig
}

export interface StallWatchdogConfig {
  maxNudges: number
  nudgeDelayMs: number
}

export interface Candidate {
  evalId: string
  threadKey: string
  triggerIds: string[]
  mode: AcceptMode
  deadlineAt: string
}

export interface DecisionOutcome {
  decision: Decision
  ticketId?: string
}

export interface AssessorPort {
  enqueue: (candidate: Candidate) => void
  cancel: (evalId: string) => void
  isBusy?: () => boolean
}

export interface ExecutorPort {
  startTicket: (ticketId: string, assignmentId: string) => void
  deliverInputs: (ticketId: string, inputIds: string[]) => void
  stopTicket: (ticketId: string, reason?: string) => void
  resumeTicket: (ticketId: string, assignmentId: string) => void
}

export interface OutboundMessage {
  idempotencyKey: string
  ticketId?: string
  assignmentId?: string
  channel: ChannelReference
  kind: 'direct_reply' | 'ack' | 'attention' | 'result' | 'proactive' | 'would_reply'
  text: string
  attachments?: OutboundAttachment[]
  card?: Record<string, unknown>
  at: string
}

export interface OutboxPort {
  enqueue: (message: OutboundMessage) => void
  hasTicketReplySince?: (ticketId: string, sinceIso: string) => boolean
  hasAssignmentResult?: (ticketId: string, assignmentId: string, sinceIso?: string) => boolean
}

export type DomainEvent
  = | { type: 'trigger.received', triggerId: string, source: string, at: string }
    | { type: 'trigger.filtered', triggerId: string, reasons: Reason[], at: string }
    | { type: 'eval.started', evalId: string, threadKey: string, triggerIds: string[], at: string }
    | { type: 'eval.decided', evalId: string, decisionId: string, kind: DecisionKind, ticketId?: string, at: string }
    | { type: 'ticket.created', ticketId: string, slug: string, driver?: string, model?: string, at: string }
    | { type: 'ticket.updated', ticketId: string, at: string }
    | { type: 'ticket.ended', ticketId: string, reason: NonNullable<Ticket['ended']>['reason'], at: string }
    | { type: 'ticket.stalled', ticketId: string, nudges: number, at: string }
    | { type: 'assignment.started', ticketId: string, assignmentId: string, at: string }
    | {
      type: 'assignment.reported'
      ticketId: string
      assignmentId: string
      state: ReportState
      silent?: boolean
      notify?: boolean
      autoDelivered?: boolean
      requestTicket?: WorkerTicketRequest
      at: string
    }
    | { type: 'goal.auto_paused', goalId: string, slug: string, consecutiveFailures: number, ticketId: string, at: string }
    | { type: 'reply.enqueued', idempotencyKey: string, ticketId?: string, kind: OutboundMessage['kind'], at: string }

export type DomainEventSink = (event: DomainEvent) => void

export interface DomainEvents {
  emit: DomainEventSink
}

export interface TriggerRepo {
  get: (id: string) => Trigger | undefined
  save: (trigger: Trigger) => void
  getDisposition: (triggerId: string) => TriggerDisposition | undefined
  saveDisposition: (triggerId: string, disposition: TriggerDisposition) => void
}

export interface ThreadRepo {
  get: (key: string) => Thread | undefined
  save: (thread: Thread) => void
  list: () => Thread[]
}

export interface TicketRepo {
  get: (id: string) => Ticket | undefined
  save: (ticket: Ticket) => void
  list: () => Ticket[]
}

export interface DecisionRepo {
  get: (id: string) => Decision | undefined
  save: (decision: Decision) => void
}

export interface GoalRepo {
  create: (goal: Goal) => Goal
  get: (id: string) => Goal | undefined
  getBySlug: (slug: string) => Goal | undefined
  list: (filter?: { status?: GoalStatus }) => Goal[]
  update: (goal: Goal) => Goal
}

export interface Repositories {
  triggers: TriggerRepo
  threads: ThreadRepo
  tickets: TicketRepo
  decisions: DecisionRepo
  goals?: GoalRepo
  atomic: <T>(function_: () => T) => T
}
