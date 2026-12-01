import type { Assignment, Thread, Ticket, Trigger, TriggerDisposition } from '../domain/model.ts'
import type { PolicyView } from '../domain/ports.ts'
import type { PartDependencies } from './part.ts'
import type { Replies } from './replies.ts'
import type { Tickets } from './tickets.ts'
import { isoTime, key, threadKey } from '../../shared/ids.ts'
import {
  inheritAssignmentConfig,
  latestAssignment,
  runningAssignment,
} from '../domain/model.ts'
import { enqueueForEval, hasOwnThreadTickets, isHandedBackFromTicket, updateDisposition } from './part.ts'

interface ReachedTarget {
  ticket: Ticket
  isOwn: boolean
}

function resolveAddressedKind(trigger: Trigger, policy: PolicyView): Trigger['addressed'] {
  if (trigger.addressed !== undefined) {
    return trigger.addressed
  }
  const isTrustedBuiltIn = policy.isTrustedBuiltinSource?.(trigger.source)
    ?? (trigger.source === 'local' || trigger.source === 'cron')
  return isTrustedBuiltIn && trigger.strength !== 'inferred' ? 'direct' : undefined
}

function normalizeIncomingTrigger(trigger: Trigger, policy: PolicyView): Trigger {
  const at = isoTime(trigger.at)
  const isHuman = trigger.human ?? true
  const addressed = resolveAddressedKind(trigger, policy)
  return {
    ...trigger,
    at,
    human: isHuman,
    ...(addressed !== undefined && { addressed }),
  }
}

function isTicketStopped(ticket: Ticket): boolean {
  return ticket.ended?.reason === 'stopped' || ticket.ended?.byOwner === true
}

function isGoalInCooldown(goal: { cooldownUntil?: string }, nowIso: string): boolean {
  if (goal.cooldownUntil === undefined || goal.cooldownUntil === '') {
    return false
  }
  const cooldownMs = Date.parse(goal.cooldownUntil)
  return !Number.isNaN(cooldownMs) && Date.parse(nowIso) < cooldownMs
}

function extractProactiveGoalId(trigger: Trigger): string | undefined {
  const isProactive = trigger.source === 'cron' || trigger.human === false
  if (!isProactive || trigger.meta.urgent === true) {
    return undefined
  }
  return typeof trigger.meta.goalId === 'string' && trigger.meta.goalId !== ''
    ? trigger.meta.goalId
    : undefined
}

function checkGoalProactiveSuppression(
  dependencies: PartDependencies,
  trigger: Trigger,
): NonNullable<TriggerDisposition['filtered']> | undefined {
  const goalId = extractProactiveGoalId(trigger)
  if (goalId === undefined) {
    return undefined
  }
  const goal = dependencies.repo.goals?.get(goalId)
  if (!goal) {
    return undefined
  }
  if (goal.status !== 'active') {
    return [{ code: 'filtered_policy', detail: `Goal ${goal.id} is ${goal.status}` }]
  }
  if (isGoalInCooldown(goal, isoTime(dependencies.now()))) {
    return [{ code: 'filtered_policy', detail: `Goal ${goal.id} is in cooldown until ${goal.cooldownUntil}` }]
  }
  return undefined
}

function canReachTicket(options: {
  dependencies: PartDependencies
  ticket: Ticket
  normalized: Trigger
  isContext: boolean
}): boolean {
  const { dependencies, ticket, normalized, isContext } = options
  if (isTicketStopped(ticket)) {
    return false
  }
  if (ticket.ended === undefined) {
    return true
  }
  return normalized.human !== false
    && !isContext
    && dependencies.policy.revalidate(ticket.mandate, normalized.actor).ok
}

/**
 * Owns trigger ingestion, deduplication, gate filtering, and two-stage follow-up fanout vs Eval queueing.
 */
export class Intake {
  private readonly deps: PartDependencies
  private readonly tickets: Tickets
  private readonly replies: Replies

  constructor(dependencies: PartDependencies, tickets: Tickets, replies: Replies) {
    this.deps = dependencies
    this.tickets = tickets
    this.replies = replies
  }

  private collectThreadTargets(
    thread: Thread,
    normalized: Trigger,
    reached: Map<string, ReachedTarget>,
  ): void {
    const contextSet = new Set(thread.context)
    for (const ticketId of thread.subscriptions) {
      if (isHandedBackFromTicket(this.deps, ticketId, normalized.id)) {
        continue
      }
      const ticket = this.deps.repo.tickets.get(ticketId)
      const isContext = contextSet.has(ticketId)
      if (!ticket || !canReachTicket({ dependencies: this.deps, ticket, normalized, isContext })) {
        continue
      }
      const existing = reached.get(ticketId)
      reached.set(ticketId, {
        ticket,
        isOwn: (existing?.isOwn ?? false) || !isContext,
      })
    }
  }

  private collectReachedTickets(normalized: Trigger): Map<string, ReachedTarget> {
    const reached = new Map<string, ReachedTarget>()
    for (const reference of normalized.threads) {
      const thread = this.deps.repo.threads.get(threadKey(reference))
      if (thread) {
        this.collectThreadTargets(thread, normalized, reached)
      }
    }
    return reached
  }

  private deliverOrResumeFollowup(options: {
    ticketId: string
    normalized: Trigger
    at: string
    isOwn: boolean
  }): void {
    const { ticketId, normalized, at, isOwn } = options
    const ticket = this.tickets.require(ticketId)
    this.tickets.appendChannel(ticketId, normalized)

    if (ticket.ended) {
      const { assignment } = this.tickets.resumeFromFollowup(ticketId, normalized)
      this.deps.executor.resumeTicket(ticketId, assignment.id)
      return
    }

    const { ticket: updated, input } = this.tickets.addInput(ticketId, {
      id: key('input', ticketId, normalized.id),
      kind: 'trigger',
      triggerId: normalized.id,
      text: normalized.text,
      at: normalized.at,
      isOwner: normalized.isOwner,
    })

    const currentTicket = isOwn && normalized.human !== false
      ? this.tickets.markAttentionAnswered(ticketId, at)
      : updated

    if (runningAssignment(currentTicket)) {
      this.deps.executor.deliverInputs(ticketId, [input.id])
      return
    }

    if ((isOwn || normalized.human !== false) && latestAssignment(currentTicket)?.state !== 'queued') {
      const now = isoTime(this.deps.now())
      const assignment: Assignment = {
        id: key('asg', ticketId, String(currentTicket.assignments.length + 1), now),
        state: 'queued',
        ...inheritAssignmentConfig(latestAssignment(currentTicket)),
        createdAt: now,
      }
      currentTicket.assignments.push(assignment)
      currentTicket.updatedAt = now
      this.deps.repo.tickets.save(currentTicket)
      this.deps.executor.resumeTicket(ticketId, assignment.id)
    }
  }

  private fanoutToReached(
    reached: Map<string, ReachedTarget>,
    normalized: Trigger,
    at: string,
  ): boolean {
    if (reached.size === 0) {
      return false
    }
    const fanout = [...reached].map(([id]) => id)
    const context = fanout.filter(id => reached.get(id)?.isOwn !== true)
    updateDisposition(this.deps, {
      triggerId: normalized.id,
      patch: {
        fanout,
        ...(context.length > 0 && { context }),
      },
      at,
    })
    for (const [ticketId, target] of reached) {
      this.deliverOrResumeFollowup({ ticketId, normalized, at, isOwn: target.isOwn })
    }
    return normalized.human !== false && fanout.some(id => reached.get(id)?.isOwn === true)
  }

  private filterTrigger(options: {
    triggerId: string
    reasons: NonNullable<TriggerDisposition['filtered']>
    at: string
    hasFanout: boolean
  }): 'stored' | 'filtered' {
    const { triggerId, reasons, at, hasFanout } = options
    updateDisposition(this.deps, { triggerId, patch: { filtered: reasons }, at })
    this.deps.events.emit({
      type: 'trigger.filtered',
      triggerId,
      reasons,
      at,
    })
    return hasFanout ? 'stored' : 'filtered'
  }

  receive(trigger: Trigger): 'stored' | 'duplicate' | 'filtered' {
    if (this.deps.repo.triggers.get(trigger.id)) {
      return 'duplicate'
    }

    const normalized = normalizeIncomingTrigger(trigger, this.deps.policy)
    const { at } = normalized
    this.deps.repo.triggers.save(normalized)
    this.deps.events.emit({
      type: 'trigger.received',
      triggerId: normalized.id,
      source: normalized.source,
      at,
    })

    const scope = this.deps.policy.resolveScope(normalized.source, normalized.meta)
    if (!scope.listened) {
      return this.filterTrigger({
        triggerId: normalized.id,
        reasons: [{ code: 'filtered_scope', detail: scope.reason ?? 'Source or scope is not listened' }],
        at,
        hasFanout: false,
      })
    }

    const goalSuppression = checkGoalProactiveSuppression(this.deps, normalized)
    if (goalSuppression) {
      return this.filterTrigger({
        triggerId: normalized.id,
        reasons: goalSuppression,
        at,
        hasFanout: false,
      })
    }

    const reached = this.collectReachedTickets(normalized)
    const isOwnedByWorker = this.fanoutToReached(reached, normalized, at)
    if (isOwnedByWorker) {
      return 'stored'
    }

    const gate = this.deps.policy.gate(normalized, {
      hasOwnTickets: hasOwnThreadTickets(this.deps, normalized.threads),
    })
    if (!gate.allow || gate.mode === 'off') {
      const reasons = gate.allow
        ? [{ code: 'filtered_policy' as const, detail: `Mode is off for ${normalized.source}` }]
        : gate.reasons
      return this.filterTrigger({
        triggerId: normalized.id,
        reasons,
        at,
        hasFanout: reached.size > 0,
      })
    }

    const primaryReference = normalized.threads[0] ?? { source: normalized.source, id: normalized.id }
    enqueueForEval(this.deps, { reference: primaryReference, triggerId: normalized.id, at, gate })
    return 'stored'
  }
}
