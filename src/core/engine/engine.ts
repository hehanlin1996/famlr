import type { Decision, ThreadReference, Ticket, Trigger, WorkerReport } from '../domain/model.ts'
import type {
  AssessorPort,
  Candidate,
  DomainEventSink,
  ExecutorPort,
  OutboxPort,
  PolicyView,
  Repositories,
} from '../domain/ports.ts'
import type { HandbackByInputOptions, HandbackByInputResult } from './assignments.ts'
import type { DispatchCreateOptions, DispatchFollowupOptions } from './dispatch.ts'
import type { DecideCandidateOptions, DecisionOutcome } from './evals.ts'
import type { EngineConfig, PartDependencies } from './part.ts'
import type { ReplyRequest, ReplyResult } from './replies.ts'
import { Assignments } from './assignments.ts'
import { dispatchCreateTicket, dispatchFollowupTicket } from './dispatch.ts'
import { Evals } from './evals.ts'
import { Intake } from './intake.ts'
import { Replies } from './replies.ts'
import { Tickets } from './tickets.ts'
import { fireDueWakeups } from './watchdog.ts'

export type { CandidateDecisionInput, DecideCandidateOptions } from './evals.ts'

export interface EngineOptions {
  repo: Repositories
  policy: PolicyView
  assessor: AssessorPort
  executor: ExecutorPort
  outbox: OutboxPort
  events?: DomainEventSink
  now?: () => string
  config?: EngineConfig
}

/**
 * Deterministic core state machine coordinating Intake, Evals, Tickets, Assignments, and Replies.
 * Every public mutator executes inside repo.atomic().
 */
export class Engine {
  private readonly deps: PartDependencies
  private readonly replies: Replies
  private readonly tickets: Tickets
  private readonly intake: Intake
  private readonly evals: Evals
  private readonly assignments: Assignments

  constructor(options: EngineOptions) {
    this.deps = {
      repo: options.repo,
      policy: options.policy,
      assessor: options.assessor,
      executor: options.executor,
      outbox: options.outbox,
      events: { emit: options.events ?? (() => {}) },
      now: options.now ?? (() => new Date().toISOString()),
      config: {
        evalWindowMs: options.config?.evalWindowMs ?? 50,
        evalTimeoutMs: options.config?.evalTimeoutMs ?? 30_000,
      },
    }
    this.replies = new Replies(this.deps)
    this.tickets = new Tickets(this.deps, this.replies)
    this.intake = new Intake(this.deps, this.tickets, this.replies)
    this.evals = new Evals(this.deps, this.tickets, this.replies)
    this.assignments = new Assignments(this.deps, this.tickets, this.replies)
  }

  // --- Sources ---

  receive(trigger: Trigger): 'stored' | 'duplicate' | 'filtered' {
    return this.deps.repo.atomic(() => this.intake.receive(trigger))
  }

  bindThread(ticketId: string, thread: ThreadReference, isOwn: boolean): Ticket {
    return this.deps.repo.atomic(() => this.tickets.bindThread(ticketId, thread, isOwn))
  }

  // --- Clock ---

  evaluateDue(): void {
    this.deps.repo.atomic(() => this.evals.evaluateDue())
  }

  fireDueWakeups(): number {
    return this.deps.repo.atomic(() => fireDueWakeups(this.deps, this.tickets))
  }

  // --- Main ---

  candidate(triggerId: string): Candidate | undefined {
    return this.evals.candidate(triggerId)
  }

  candidateDelivered(evalId: string): void {
    this.deps.repo.atomic(() => this.evals.candidateDelivered(evalId))
  }

  decideCandidate(options: DecideCandidateOptions): Decision | Ticket {
    return this.deps.repo.atomic(() => this.evals.decideCandidate(options))
  }

  decide(triggerId: string, outcome: DecisionOutcome): Decision {
    return this.deps.repo.atomic(() => this.evals.decide(triggerId, outcome))
  }

  attach(ticketId: string, triggerId: string, note?: string): Ticket {
    return this.deps.repo.atomic(() => this.evals.attach(ticketId, triggerId, note))
  }

  dispatchCreate(options: DispatchCreateOptions): Ticket {
    return this.deps.repo.atomic(() => dispatchCreateTicket(this.deps, options))
  }

  dispatchFollowup(options: DispatchFollowupOptions): Ticket {
    return this.deps.repo.atomic(() => dispatchFollowupTicket(this.deps, this.tickets, options))
  }

  reply(request: ReplyRequest): ReplyResult {
    return this.deps.repo.atomic(() => this.replies.send(request))
  }

  note(ticketId: string, text: string): Ticket {
    return this.deps.repo.atomic(() => this.tickets.note(ticketId, text))
  }

  requestStatus(ticketId: string): boolean {
    return this.deps.repo.atomic(() => this.tickets.requestStatus(ticketId))
  }

  // --- Executor ---

  assignmentStarted(ticketId: string, assignmentId: string): void {
    this.deps.repo.atomic(() => this.assignments.assignmentStarted(ticketId, assignmentId))
  }

  inputsDelivered(ticketId: string, assignmentId: string, inputIds: string[]): void {
    this.deps.repo.atomic(() => this.assignments.inputsDelivered(ticketId, assignmentId, inputIds))
  }

  inputsRead(ticketId: string, inputIds: string[]): void {
    this.deps.repo.atomic(() => this.assignments.inputsRead(ticketId, inputIds))
  }

  turnEnded(ticketId: string, assignmentId: string): void {
    this.deps.repo.atomic(() => this.assignments.turnEnded(ticketId, assignmentId))
  }

  deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
    this.deps.repo.atomic(() => this.assignments.deliveryFailed(ticketId, assignmentId, error))
  }

  report(ticketId: string, report: WorkerReport): Ticket {
    return this.deps.repo.atomic(() => this.assignments.report(ticketId, report))
  }

  ack(ticketId: string, triggerId: string, text: string): boolean {
    return this.deps.repo.atomic(() => this.assignments.ack(ticketId, triggerId, text))
  }

  followForContext(ticketId: string, thread: ThreadReference): boolean {
    return this.deps.repo.atomic(() => this.tickets.followForContext(ticketId, thread))
  }

  markUnrelated(ticketId: string, threadKey: string, reason: string): void {
    this.deps.repo.atomic(() => this.tickets.markUnrelated(ticketId, threadKey, reason))
  }

  handback(ticketId: string, triggerId: string, reason: string): boolean {
    return this.deps.repo.atomic(() => this.assignments.handback(ticketId, triggerId, reason))
  }

  handbackByInput(options: HandbackByInputOptions): HandbackByInputResult {
    return this.deps.repo.atomic(() => this.assignments.handbackByInput(options))
  }

  assignmentInterrupted(ticketId: string, assignmentId: string): void {
    this.deps.repo.atomic(() => this.assignments.assignmentInterrupted(ticketId, assignmentId))
  }

  // --- CLI / Owner ---

  stopTicket(ticketId: string, reason?: string): Ticket {
    return this.deps.repo.atomic(() => this.assignments.stopTicket(ticketId, reason))
  }

  retryTicket(ticketId: string): Ticket {
    return this.deps.repo.atomic(() => this.assignments.retryTicket(ticketId))
  }

  unsubscribe(threadKey: string): boolean {
    return this.deps.repo.atomic(() => this.tickets.unsubscribe(threadKey))
  }

  reevaluate(triggerId: string): boolean {
    return this.deps.repo.atomic(() => this.evals.reevaluate(triggerId))
  }

  policyChanged(): void {
    this.deps.repo.atomic(() => this.evals.policyChanged())
  }
}

export type EngineForSources = Pick<Engine, 'receive' | 'bindThread'>

export type EngineForMain = Pick<
  Engine,
  | 'candidate'
  | 'candidateDelivered'
  | 'decideCandidate'
  | 'decide'
  | 'attach'
  | 'reply'
  | 'note'
  | 'requestStatus'
>

export type EngineForExecutor = Pick<
  Engine,
  | 'assignmentStarted'
  | 'inputsDelivered'
  | 'inputsRead'
  | 'turnEnded'
  | 'deliveryFailed'
  | 'report'
  | 'ack'
  | 'followForContext'
  | 'markUnrelated'
  | 'handback'
  | 'handbackByInput'
  | 'assignmentInterrupted'
>

export type EngineForCli = Pick<
  Engine,
  'stopTicket' | 'retryTicket' | 'unsubscribe' | 'reevaluate'
>
