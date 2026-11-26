import { isoTime, key, threadKey } from './ids.ts'
import type {
  AcceptMode,
  Evaluation,
  Thread,
  ThreadRef,
  Trigger,
  TriggerDisposition,
} from './model.ts'
import type { DomainEvents, PolicyView, Repositories, AssessorPort, ExecutorPort, OutboxPort } from './ports.ts'

export interface EngineConfig {
  /** Evaluation debounce window in milliseconds. */
  evalWindowMs?: number
  /** Evaluation response timeout in milliseconds. */
  evalTimeoutMs?: number | (() => number)
}

export interface PartDeps {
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
 * Loads an existing thread by ThreadRef or creates a new empty Thread record.
 */
export function getOrCreateThread(deps: PartDeps, ref: ThreadRef, at: string): Thread {
  const tKey = threadKey(ref)
  const existing = deps.repo.threads.get(tKey)
  if (existing) {
    return existing
  }
  return {
    key: tKey,
    ref,
    createdAt: isoTime(at),
    subscriptions: [],
    pending: [],
    meta: {},
  }
}

/**
 * Merges fields into a trigger's persisted TriggerDisposition.
 */
export function updateDisposition(
  deps: PartDeps,
  triggerId: string,
  patch: Partial<TriggerDisposition>,
  at: string,
): TriggerDisposition {
  const prev = deps.repo.triggers.getDisposition(triggerId)
  const next: TriggerDisposition = {
    ...prev,
    ...patch,
    at,
  }
  deps.repo.triggers.saveDisposition(triggerId, next)
  return next
}

/**
 * Resolves the effective AcceptMode for a trigger from trigger override, gate, and policy sourceMode.
 */
export function effectiveModeForTrigger(deps: PartDeps, trigger: Trigger): AcceptMode {
  if (trigger.mode) {
    return trigger.mode
  }
  const gate = deps.policy.gate(trigger)
  if (gate.allow) {
    return gate.mode
  }
  return deps.policy.sourceMode(trigger.source)
}

/**
 * Returns true if the given trigger was previously handed back from the specified ticket.
 */
export function isHandedBackFromTicket(deps: PartDeps, ticketId: string, triggerId?: string): boolean {
  if (!triggerId) return false
  const disp = deps.repo.triggers.getDisposition(triggerId)
  return disp?.handbacks?.includes(ticketId) ?? false
}

/**
 * Queues a trigger for Evaluation on the given thread, buffering into pending if an Eval is already active.
 */
export function enqueueForEval(
  deps: PartDeps,
  ref: ThreadRef,
  triggerId: string,
  at: string,
): Evaluation {
  const now = isoTime(deps.now())
  const thread = getOrCreateThread(deps, ref, at)

  if (thread.evaluating && !thread.evaluating.finishedAt) {
    if (!thread.evaluating.triggerIds.includes(triggerId) && !thread.pending.includes(triggerId)) {
      thread.pending.push(triggerId)
    }
    deps.repo.threads.save(thread)
    updateDisposition(deps, triggerId, { evalId: thread.evaluating.id }, now)
    return thread.evaluating
  }

  const evalId = key('eval', thread.key, triggerId, now)
  const deadlineMs = Date.parse(now) + deps.config.evalWindowMs
  const evaluation: Evaluation = {
    id: evalId,
    threadKey: thread.key,
    triggerIds: [triggerId],
    startedAt: now,
    deadlineAt: new Date(deadlineMs).toISOString(),
    attempts: 0,
  }
  thread.evaluating = evaluation
  deps.repo.threads.save(thread)
  updateDisposition(deps, triggerId, { evalId }, now)
  deps.events.emit({
    type: 'eval.started',
    evalId,
    threadKey: thread.key,
    triggerIds: [triggerId],
    at: now,
  })
  return evaluation
}
