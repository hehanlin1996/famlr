import type {
  AcceptMode,
  ActorReference,
  ChannelReference,
  Decision,
  DecisionKind,
  ReportState,
  Thread,
  Ticket,
  Trigger,
  TriggerDisposition,
} from './model.ts'
import type { Reason } from './reasons.ts'

export type GateResult
  = | { allow: true, mode: AcceptMode }
    | { allow: false, reasons: Reason[] }

export interface PolicyView {
  isPaused: () => boolean
  isOwner: (actor: ActorReference) => boolean
  gate: (trigger: Trigger) => GateResult
  sourceMode: (source: string) => AcceptMode
  maxConcurrentExecutors: () => number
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
  channel: ChannelReference
  kind: 'direct_reply' | 'ack' | 'attention' | 'result' | 'proactive' | 'would_reply'
  text: string
  at: string
}

export interface OutboxPort {
  enqueue: (message: OutboundMessage) => void
  withdraw: (idempotencyKey: string) => void
}

export type DomainEvent
  = | { type: 'trigger.received', triggerId: string, source: string, at: string }
    | { type: 'trigger.filtered', triggerId: string, reasons: Reason[], at: string }
    | { type: 'eval.started', evalId: string, threadKey: string, triggerIds: string[], at: string }
    | { type: 'eval.decided', evalId: string, decisionId: string, kind: DecisionKind, ticketId?: string, at: string }
    | { type: 'ticket.created', ticketId: string, slug: string, at: string }
    | { type: 'ticket.updated', ticketId: string, at: string }
    | { type: 'ticket.ended', ticketId: string, reason: NonNullable<Ticket['ended']>['reason'], at: string }
    | { type: 'assignment.started', ticketId: string, assignmentId: string, at: string }
    | { type: 'assignment.reported', ticketId: string, assignmentId: string, state: ReportState, at: string }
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

export interface Repositories {
  triggers: TriggerRepo
  threads: ThreadRepo
  tickets: TicketRepo
  decisions: DecisionRepo
  atomic: <T>(function_: () => T) => T
}
