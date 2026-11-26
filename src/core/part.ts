import type {
  AcceptMode,
  Evaluation,
  Thread,
  ThreadReference,
  Trigger,
  TriggerDisposition,
} from './model.ts'
import type { AssessorPort, DomainEvents, ExecutorPort, OutboxPort, PolicyView, Repositories } from './ports.ts'
import { isoTime, key, threadKey } from './ids.ts'

export interface EngineConfig {
  /**
  Evaluation debounce window in milliseconds.
   */
  evalWindowMs?: number
  /**
  Evaluation response timeout in milliseconds.
   */
  evalTimeoutMs?: number | (() => number)
}

export interface PartDependencies {
  repo: Repositories
  policy: PolicyView
  assessor: AssessorPort
  executor: ExecutorPort
  outbox: OutboxPort
  events: DomainEvents
  now: () => string
  config: Required<EngineConfig>
}

/**
 * Loads an existing thread by ThreadReference or creates a new empty Thread record.
 */
export function getOrCreateThread(dependencies: PartDependencies, reference: ThreadReference, at: string): Thread {
  const tKey = threadKey(reference)
  const existing = dependencies.repo.threads.get(tKey)
  if (existing) {
    return existing
  }
  return {
    key: tKey,
    ref: reference,
    createdAt: isoTime(at),
    subscriptions: [],
    pending: [],
    meta: {},
  }
}

export interface UpdateDispositionOptions {
  triggerId: string
  patch: Partial<TriggerDisposition>
  at: string
}

/**
 * Merges fields into a trigger's persisted TriggerDisposition.
 */
export function updateDisposition(
  dependencies: PartDependencies,
  options: UpdateDispositionOptions,
): TriggerDisposition {
  const { triggerId, patch, at } = options
  const previous = dependencies.repo.triggers.getDisposition(triggerId)
  const next: TriggerDisposition = {
    ...previous,
    ...patch,
    at,
  }
  dependencies.repo.triggers.saveDisposition(triggerId, next)
  return next
}

/**
 * Resolves the effective AcceptMode for a trigger from trigger override, gate, and policy sourceMode.
 */
export function effectiveModeForTrigger(dependencies: PartDependencies, trigger: Trigger): AcceptMode {
  if (trigger.mode) {
    return trigger.mode
  }
  const gate = dependencies.policy.gate(trigger)
  if (gate.allow) {
    return gate.mode
  }
  return dependencies.policy.sourceMode(trigger.source)
}

/**
 * Returns true if the given trigger was previously handed back from the specified ticket.
 */
export function isHandedBackFromTicket(dependencies: PartDependencies, ticketId: string, triggerId?: string): boolean {
  if (triggerId === undefined || triggerId === '') {
    return false
  }
  const disp = dependencies.repo.triggers.getDisposition(triggerId)
  return disp?.handbacks?.includes(ticketId) ?? false
}

export interface EnqueueForEvalOptions {
  reference: ThreadReference
  triggerId: string
  at: string
}

/**
 * Queues a trigger for Evaluation on the given thread, buffering into pending if an Eval is already active.
 */
export function enqueueForEval(
  dependencies: PartDependencies,
  options: EnqueueForEvalOptions,
): Evaluation {
  const { reference, triggerId, at } = options
  const now = isoTime(dependencies.now())
  const thread = getOrCreateThread(dependencies, reference, at)

  if (thread.evaluating !== undefined && (thread.evaluating.finishedAt === undefined || thread.evaluating.finishedAt === '')) {
    if (!thread.evaluating.triggerIds.includes(triggerId) && !thread.pending.includes(triggerId)) {
      thread.pending.push(triggerId)
    }
    dependencies.repo.threads.save(thread)
    updateDisposition(dependencies, { triggerId, patch: { evalId: thread.evaluating.id }, at: now })
    return thread.evaluating
  }

  const evalId = key('eval', thread.key, triggerId, now)
  const deadlineMs = Date.parse(now) + dependencies.config.evalWindowMs
  const evaluation: Evaluation = {
    id: evalId,
    threadKey: thread.key,
    triggerIds: [triggerId],
    startedAt: now,
    deadlineAt: new Date(deadlineMs).toISOString(),
    attempts: 0,
  }
  thread.evaluating = evaluation
  dependencies.repo.threads.save(thread)
  updateDisposition(dependencies, { triggerId, patch: { evalId }, at: now })
  dependencies.events.emit({
    type: 'eval.started',
    evalId,
    threadKey: thread.key,
    triggerIds: [triggerId],
    at: now,
  })
  return evaluation
}
