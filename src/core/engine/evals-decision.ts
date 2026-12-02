import type { TicketDeliveryModeValue } from '../../shared/constants.ts'
import type { Assignment, Decision, Mandate, Thread, Ticket, Trigger } from '../domain/model.ts'
import type { Reason, ReasonCode } from '../domain/reasons.ts'
import type { PartDependencies } from './part.ts'
import type { Replies } from './replies.ts'
import type { Tickets } from './tickets.ts'
import { DecisionKindValue } from '../../shared/constants.ts'
import { key } from '../../shared/ids.ts'
import { effectiveModeForTrigger, updateDisposition } from './part.ts'

export type DecisionOutcome
  = | {
    kind: 'direct_reply'
    text: string
    matchedRules?: string[]
    reasons?: Reason[]
  }
  | {
    kind: 'accept'
    title: string
    scope: string
    slug?: string
    driver?: string
    model?: string
    repo?: string
    deliveryMode?: TicketDeliveryModeValue
    silentWhenReady?: boolean
    acknowledgement?: string
    matchedRules?: string[]
    reasons?: Reason[]
  }
  | {
    kind: 'stop' | 'ignore' | 'unavailable'
    matchedRules?: string[]
    reasons?: Reason[]
  }

export type CandidateDecisionInput
  = | DecisionOutcome
    | {
      kind: 'attach'
      ticketId: string
      note?: string
    }

function simpleReasonCode(kind: 'stop' | 'ignore' | 'unavailable'): ReasonCode {
  if (kind === 'stop') {
    return 'stopped'
  }
  return kind === 'ignore' ? 'ignored' : 'unavailable'
}

interface BuildMandateOptions {
  deps: PartDependencies
  event_: NonNullable<Thread['evaluating']>
  trigger: Trigger
  strength: NonNullable<Trigger['strength']>
  matchedRules: string[]
  now: string
}

function buildMandateForAccept(options: BuildMandateOptions): Mandate {
  const { deps, event_, trigger, strength, matchedRules, now } = options
  return {
    policyRevision: event_.policyRevision ?? deps.policy.policyRevision(),
    source: trigger.source,
    scope: event_.scope ?? trigger.scope ?? 'default',
    ...(Object.keys(trigger.meta).length > 0 && { scopeMeta: { ...trigger.meta } }),
    ...(event_.cell !== undefined && { cell: event_.cell }),
    strength,
    basis: event_.basis ?? (trigger.isOwner ? 'owner' : 'listed'),
    actorId: trigger.actor.id,
    matchedRules,
    at: now,
  }
}

interface GuardInferredAcceptOptions extends BuildMandateOptions {
  outcome: Extract<DecisionOutcome, { kind: 'accept' }>
}

function guardInferredAccept(options: GuardInferredAcceptOptions): Decision | undefined {
  const { deps, event_, trigger, strength, matchedRules, outcome, now } = options
  if (effectiveModeForTrigger(deps, trigger) === 'observe') {
    return {
      id: key('dec', event_.id),
      evalId: event_.id,
      threadKey: event_.threadKey,
      kind: 'would_accept',
      matchedRules,
      reasons: outcome.reasons ?? [{ code: 'would_accept' }],
      at: now,
    }
  }
  if (strength === 'inferred' && !deps.policy.admitsInferred(matchedRules)) {
    return {
      id: key('dec', event_.id),
      evalId: event_.id,
      threadKey: event_.threadKey,
      kind: 'ignore',
      matchedRules,
      reasons: [{ code: 'no_rule_matched', detail: 'Inferred accept requires enabled matching rules' }],
      at: now,
    }
  }
  return undefined
}

interface EnqueueAcceptAssignmentOptions {
  deps: PartDependencies
  replies: Replies
  ticket: Ticket
  trigger: Trigger
  outcome: Extract<DecisionOutcome, { kind: 'accept' }>
  now: string
}

function enqueueAcceptAssignment(options: EnqueueAcceptAssignmentOptions): void {
  const { deps, replies, ticket, trigger, outcome, now } = options
  const assignment: Assignment = {
    id: key('asg', ticket.id, '1', now),
    state: 'queued',
    ...(outcome.driver !== undefined && { driver: outcome.driver }),
    ...(outcome.model !== undefined && { model: outcome.model }),
    createdAt: now,
  }
  ticket.assignments.push(assignment)
  ticket.updatedAt = now
  deps.repo.tickets.save(ticket)

  if (outcome.acknowledgement !== undefined && outcome.acknowledgement !== '' && trigger.channel !== undefined) {
    replies.send({
      ticketId: ticket.id,
      channel: trigger.channel,
      purpose: 'ack',
      text: outcome.acknowledgement,
      idempotencyKey: key('ack', ticket.id, trigger.id),
    })
    updateDisposition(deps, { triggerId: trigger.id, patch: { acked: true }, at: now })
  }

  deps.executor.startTicket(ticket.id, assignment.id)
}

export interface BuildEvalDecisionOptions {
  deps: PartDependencies
  tickets: Tickets
  replies: Replies
  thread: Thread
  event_: NonNullable<Thread['evaluating']>
  trigger: Trigger
  outcome: DecisionOutcome
  now: string
}

interface BuildAcceptDecisionOptions extends Omit<BuildEvalDecisionOptions, 'outcome'> {
  outcome: Extract<DecisionOutcome, { kind: 'accept' }>
}

function buildAcceptDecision(options: BuildAcceptDecisionOptions): Decision {
  const { deps, tickets, replies, thread, event_, trigger, outcome, now } = options
  const strength = event_.strength ?? trigger.strength
  const matchedRules = outcome.matchedRules ?? []
  const blocked = guardInferredAccept({ deps, event_, trigger, strength, matchedRules, outcome, now })
  if (blocked) {
    return blocked
  }

  const mandate = buildMandateForAccept({ deps, event_, trigger, strength, matchedRules, now })
  const ticket = tickets.createFromTrigger(trigger, event_.triggerIds, {
    title: outcome.title,
    scope: outcome.scope,
    slug: outcome.slug,
    mandate,
    driver: outcome.driver,
    model: outcome.model,
    repo: outcome.repo,
    deliveryMode: outcome.deliveryMode,
    silentWhenReady: outcome.silentWhenReady,
  })
  enqueueAcceptAssignment({ deps, replies, ticket, trigger, outcome, now })

  return {
    id: key('dec', event_.id),
    evalId: event_.id,
    threadKey: thread.key,
    kind: 'accept',
    matchedRules,
    reasons: outcome.reasons ?? [{ code: 'accepted' }],
    ticketId: ticket.id,
    at: now,
  }
}

interface GuardInferredOutcomeOptions {
  event_: NonNullable<Thread['evaluating']>
  trigger: Trigger
  outcome: DecisionOutcome
  now: string
}

function guardInferredOutcome(options: GuardInferredOutcomeOptions): Decision | undefined {
  const { event_, trigger, outcome, now } = options
  const strength = event_.strength ?? trigger.strength
  if (strength !== 'inferred') {
    return undefined
  }
  if (outcome.kind === DecisionKindValue.DirectReply) {
    return {
      id: key('dec', event_.id),
      evalId: event_.id,
      threadKey: event_.threadKey,
      kind: 'ignore',
      matchedRules: outcome.matchedRules ?? [],
      reasons: [{ code: 'inferred_cannot_reply', detail: 'Inferred candidates cannot send direct replies' }],
      at: now,
    }
  }
  if (outcome.kind === 'stop') {
    return {
      id: key('dec', event_.id),
      evalId: event_.id,
      threadKey: event_.threadKey,
      kind: 'ignore',
      matchedRules: outcome.matchedRules ?? [],
      reasons: [{ code: 'stop_not_explicit', detail: 'Inferred candidates cannot stop tickets' }],
      at: now,
    }
  }
  return undefined
}

export function buildEvalDecision(options: BuildEvalDecisionOptions): Decision {
  const { deps, tickets, replies, thread, event_, trigger, outcome, now } = options
  const blocked = guardInferredOutcome({ event_, trigger, outcome, now })
  if (blocked) {
    return blocked
  }
  if (outcome.kind === DecisionKindValue.DirectReply) {
    if (trigger.channel !== undefined) {
      replies.send({
        channel: trigger.channel,
        purpose: DecisionKindValue.DirectReply,
        text: outcome.text,
        idempotencyKey: key(DecisionKindValue.DirectReply, event_.id),
      })
    }
    return {
      id: key('dec', event_.id),
      evalId: event_.id,
      threadKey: thread.key,
      kind: DecisionKindValue.DirectReply,
      matchedRules: outcome.matchedRules ?? [],
      reasons: outcome.reasons ?? [{ code: DecisionKindValue.DirectReply }],
      replyText: outcome.text,
      at: now,
    }
  }

  if (outcome.kind === 'accept') {
    return buildAcceptDecision({ deps, tickets, replies, thread, event_, trigger, outcome, now })
  }

  return {
    id: key('dec', event_.id),
    evalId: event_.id,
    threadKey: thread.key,
    kind: outcome.kind,
    matchedRules: outcome.matchedRules ?? [],
    reasons: outcome.reasons ?? [{ code: simpleReasonCode(outcome.kind) }],
    at: now,
  }
}
