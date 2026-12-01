import type {
  AcceptMode,
  Evaluation,
  Thread,
  ThreadReference,
  Trigger,
  TriggerDisposition,
} from '../domain/model.ts'
import type { AssessorPort, DomainEvents, ExecutorPort, GateResult, OutboxPort, PolicyView, Repositories } from '../domain/ports.ts'
import { isoTime, key, threadKey } from '../../shared/ids.ts'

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
  const gate = dependencies.policy.gate(trigger, {
    hasOwnTickets: hasOwnThreadTickets(dependencies, trigger.threads),
  })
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
  gate?: Extract<GateResult, { allow: true }>
}

/**
 * Returns true if a single thread has a non-context subscription to a non-stopped ticket.
 */
function hasLiveOrResumableOwnTicket(
  dependencies: PartDependencies,
  thread: Thread,
): boolean {
  const contextSet = new Set(thread.context)
  for (const ticketId of thread.subscriptions) {
    if (contextSet.has(ticketId)) {
      continue
    }
    const ticket = dependencies.repo.tickets.get(ticketId)
    if (ticket && !(ticket.ended?.reason === 'stopped' || ticket.ended?.byOwner === true)) {
      return true
    }
  }
  return false
}

/**
 * Returns true if any referenced thread has a non-context subscription to a non-stopped ticket.
 */
export function hasOwnThreadTickets(
  dependencies: PartDependencies,
  threads: ThreadReference[],
): boolean {
  for (const reference of threads) {
    const thread = dependencies.repo.threads.get(threadKey(reference))
    if (thread && hasLiveOrResumableOwnTicket(dependencies, thread)) {
      return true
    }
  }
  return false
}

export function buildGateFields(
  gate?: Extract<GateResult, { allow: true }>,
): Partial<Pick<Evaluation, 'strength' | 'basis' | 'cell' | 'scope'>> {
  if (!gate) {
    return {}
  }
  return {
    ...(gate.strength !== undefined && { strength: gate.strength }),
    ...(gate.basis !== undefined && { basis: gate.basis }),
    ...(gate.cell !== undefined && { cell: gate.cell }),
    ...(gate.scope !== undefined && { scope: gate.scope }),
  }
}

/**
 * Queues a trigger for Evaluation on the given thread, buffering into pending if an Eval is already active.
 */
export function enqueueForEval(
  dependencies: PartDependencies,
  options: EnqueueForEvalOptions,
): Evaluation {
  const { reference, triggerId, at, gate } = options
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
    policyRevision: dependencies.policy.policyRevision(),
    ...buildGateFields(gate),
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
