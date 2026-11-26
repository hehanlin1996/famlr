import type { Assignment, Decision, Thread, Ticket, Trigger } from './model.ts'
import type { PartDependencies } from './part.ts'
import type { Candidate } from './ports.ts'
import type { Reason, ReasonCode } from './reasons.ts'
import type { Replies } from './replies.ts'
import type { Tickets } from './tickets.ts'
import { DomainError } from './errors.ts'
import { isoTime, key } from './ids.ts'
import {
  latestAssignment,
  runningAssignment,
} from './model.ts'
import { effectiveModeForTrigger, enqueueForEval, updateDisposition } from './part.ts'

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
    acknowledgement?: string
    matchedRules?: string[]
    reasons?: Reason[]
  }
  | {
    kind: 'stop' | 'ignore' | 'unavailable'
    matchedRules?: string[]
    reasons?: Reason[]
  }

function simpleReasonCode(kind: 'stop' | 'ignore' | 'unavailable'): ReasonCode {
  if (kind === 'stop') {
    return 'stopped'
  }
  return kind === 'ignore' ? 'ignored' : 'unavailable'
}

/**
 * Owns Evaluation deadlines, Candidate delivery, Main decisions, attach, and reevaluate.
 */
export class Evals {
  private readonly deps: PartDependencies
  private readonly tickets: Tickets
  private readonly replies: Replies

  constructor(dependencies: PartDependencies, tickets: Tickets, replies: Replies) {
    this.deps = dependencies
    this.tickets = tickets
    this.replies = replies
  }

  private buildCandidate(event_: NonNullable<Thread['evaluating']>): Candidate {
    const firstTrigger = this.deps.repo.triggers.get(event_.triggerIds[0])
    const mode = firstTrigger ? effectiveModeForTrigger(this.deps, firstTrigger) : 'auto'
    return {
      evalId: event_.id,
      threadKey: event_.threadKey,
      triggerIds: [...event_.triggerIds],
      mode,
      deadlineAt: event_.deadlineAt,
    }
  }

  private findThreadWithActiveEval(triggerId: string): Thread | undefined {
    const disp = this.deps.repo.triggers.getDisposition(triggerId)
    for (const thread of this.deps.repo.threads.list()) {
      const event_ = thread.evaluating
      if (event_ === undefined || (event_.finishedAt !== undefined && event_.finishedAt !== '')) {
        continue
      }
      if (event_.id === disp?.evalId || event_.triggerIds.includes(triggerId)) {
        return thread
      }
    }
    return undefined
  }

  private settleEval(thread: Thread, decision: Decision, now: string): void {
    const freshThread = this.deps.repo.threads.get(thread.key) ?? thread
    const event_ = freshThread.evaluating ?? thread.evaluating!
    event_.decisionId = decision.id
    event_.finishedAt = now

    for (const tid of event_.triggerIds) {
      updateDisposition(this.deps, { triggerId: tid, patch: { decisionId: decision.id }, at: now })
    }

    this.deps.events.emit({
      type: 'eval.decided',
      evalId: event_.id,
      decisionId: decision.id,
      kind: decision.kind,
      ticketId: decision.ticketId,
      at: now,
    })

    freshThread.evaluating = undefined
    this.promotePending(freshThread, now)
    this.deps.repo.threads.save(freshThread)
  }

  private promotePending(thread: Thread, now: string): void {
    if (thread.pending.length === 0) {
      return
    }
    const triggerIds = [...thread.pending]
    thread.pending = []
    const evalId = key('eval', thread.key, triggerIds[0], now)
    const deadlineMs = Date.parse(now) + this.deps.config.evalWindowMs
    thread.evaluating = {
      id: evalId,
      threadKey: thread.key,
      triggerIds,
      startedAt: now,
      deadlineAt: new Date(deadlineMs).toISOString(),
      attempts: 0,
    }
    for (const tid of triggerIds) {
      updateDisposition(this.deps, { triggerId: tid, patch: { evalId }, at: now })
    }
    this.deps.events.emit({
      type: 'eval.started',
      evalId,
      threadKey: thread.key,
      triggerIds,
      at: now,
    })
  }

  private buildAcceptDecision(options: {
    thread: Thread
    event_: NonNullable<Thread['evaluating']>
    trigger: Trigger
    outcome: Extract<DecisionOutcome, { kind: 'accept' }>
    now: string
  }): Decision {
    const { thread, event_, trigger, outcome, now } = options
    if (effectiveModeForTrigger(this.deps, trigger) === 'observe') {
      return {
        id: key('dec', event_.id),
        evalId: event_.id,
        threadKey: thread.key,
        kind: 'would_accept',
        matchedRules: outcome.matchedRules ?? [],
        reasons: outcome.reasons ?? [{ code: 'would_accept' }],
        at: now,
      }
    }

    const ticket = this.tickets.createFromTrigger(trigger, event_.triggerIds, {
      title: outcome.title,
      scope: outcome.scope,
      slug: outcome.slug,
    })
    const assignment: Assignment = {
      id: key('asg', ticket.id, '1', now),
      state: 'queued',
      createdAt: now,
    }
    ticket.assignments.push(assignment)
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)

    if (outcome.acknowledgement !== undefined && outcome.acknowledgement !== '' && trigger.channel !== undefined) {
      this.replies.send({
        ticketId: ticket.id,
        channel: trigger.channel,
        purpose: 'ack',
        text: outcome.acknowledgement,
        idempotencyKey: key('ack', ticket.id, trigger.id),
      })
      updateDisposition(this.deps, { triggerId: trigger.id, patch: { acked: true }, at: now })
    }

    this.deps.executor.startTicket(ticket.id, assignment.id)

    return {
      id: key('dec', event_.id),
      evalId: event_.id,
      threadKey: thread.key,
      kind: 'accept',
      matchedRules: outcome.matchedRules ?? [],
      reasons: outcome.reasons ?? [{ code: 'accepted' }],
      ticketId: ticket.id,
      at: now,
    }
  }

  private buildDecision(options: {
    thread: Thread
    event_: NonNullable<Thread['evaluating']>
    trigger: Trigger
    outcome: DecisionOutcome
    now: string
  }): Decision {
    const { thread, event_, trigger, outcome, now } = options
    if (outcome.kind === 'direct_reply') {
      if (trigger.channel !== undefined) {
        this.replies.send({
          channel: trigger.channel,
          purpose: 'direct_reply',
          text: outcome.text,
          idempotencyKey: key('direct_reply', event_.id),
        })
      }
      return {
        id: key('dec', event_.id),
        evalId: event_.id,
        threadKey: thread.key,
        kind: 'direct_reply',
        matchedRules: outcome.matchedRules ?? [],
        reasons: outcome.reasons ?? [{ code: 'direct_reply' }],
        replyText: outcome.text,
        at: now,
      }
    }

    if (outcome.kind === 'accept') {
      return this.buildAcceptDecision({ thread, event_, trigger, outcome, now })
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

  private cancelActiveEvalForAttach(triggerId: string): void {
    const activeThread = this.findThreadWithActiveEval(triggerId)
    if (activeThread?.evaluating === undefined) {
      return
    }
    const now = isoTime(this.deps.now())
    const eventId = activeThread.evaluating.id
    const remainingIds = activeThread.evaluating.triggerIds.filter(id => id !== triggerId)
    activeThread.evaluating.finishedAt = now
    activeThread.evaluating = undefined
    if (remainingIds.length > 0) {
      activeThread.pending = [
        ...remainingIds,
        ...activeThread.pending.filter(id => !remainingIds.includes(id)),
      ]
    }
    this.promotePending(activeThread, now)
    this.deps.repo.threads.save(activeThread)
    this.deps.assessor.cancel(eventId)
  }

  private validateAttachTarget(ticketId: string, triggerId: string): Trigger {
    const trigger = this.deps.repo.triggers.get(triggerId)
    if (!trigger) {
      throw new DomainError('unknownTrigger', `Unknown trigger: ${triggerId}`)
    }
    const ticket = this.tickets.require(ticketId)
    const disposition = this.deps.repo.triggers.getDisposition(triggerId)
    if (disposition?.handbacks?.includes(ticketId) === true) {
      throw new DomainError('handedBackHere', `Trigger ${triggerId} was handed back from ticket ${ticketId}`)
    }
    if (ticket.ended !== undefined) {
      if (ticket.ended.reason === 'stopped' || ticket.ended.byOwner === true) {
        throw new DomainError('ticketStopped', `Ticket ${ticketId} was stopped`)
      }
      throw new DomainError('ticketEnded', `Ticket ${ticketId} has ended`)
    }
    return trigger
  }

  private deliverOrResumeAttached(ticketId: string, updated: Ticket, inputId: string): void {
    if (runningAssignment(updated)) {
      this.deps.executor.deliverInputs(ticketId, [inputId])
      return
    }
    if (latestAssignment(updated)?.state !== 'queued') {
      const now = isoTime(this.deps.now())
      const assignment: Assignment = {
        id: key('asg', ticketId, String(updated.assignments.length + 1), now),
        state: 'queued',
        createdAt: now,
      }
      updated.assignments.push(assignment)
      updated.updatedAt = now
      this.deps.repo.tickets.save(updated)
      this.deps.executor.resumeTicket(ticketId, assignment.id)
    }
  }

  evaluateDue(): void {
    const nowString = isoTime(this.deps.now())
    const nowMs = Date.parse(nowString)
    const isPaused = this.deps.policy.isPaused()
    const shiftMs = Math.max(this.deps.config.evalWindowMs, 1000)
    const rawTimeout = this.deps.config.evalTimeoutMs
    const evalTimeoutMs = typeof rawTimeout === 'function' ? rawTimeout() : rawTimeout

    for (const thread of this.deps.repo.threads.list()) {
      const event_ = thread.evaluating
      if (event_ === undefined || (event_.finishedAt !== undefined && event_.finishedAt !== '')) {
        continue
      }

      if (isPaused) {
        const currentDeadlineMs = Date.parse(event_.deadlineAt)
        const targetMs = Math.max(currentDeadlineMs, nowMs + shiftMs)
        event_.deadlineAt = new Date(targetMs).toISOString()
        this.deps.repo.threads.save(thread)
        continue
      }

      if (Date.parse(event_.deadlineAt) > nowMs) {
        continue
      }

      if (event_.attempts < 2) {
        const candidate = this.buildCandidate(event_)
        event_.attempts += 1
        event_.deadlineAt = new Date(nowMs + evalTimeoutMs).toISOString()
        this.deps.repo.threads.save(thread)
        this.deps.assessor.enqueue({ ...candidate, deadlineAt: event_.deadlineAt })
      }
      else {
        const decision: Decision = {
          id: key('dec', event_.id),
          evalId: event_.id,
          threadKey: thread.key,
          kind: 'unavailable',
          matchedRules: [],
          reasons: [{ code: 'timeout' }],
          at: nowString,
        }
        this.deps.repo.decisions.save(decision)
        this.settleEval(thread, decision, nowString)
        this.deps.assessor.cancel(event_.id)
      }
    }
  }

  candidate(triggerId: string): Candidate | undefined {
    const thread = this.findThreadWithActiveEval(triggerId)
    if (!thread?.evaluating) {
      return undefined
    }
    return this.buildCandidate(thread.evaluating)
  }

  candidateDelivered(evalId: string): void {
    for (const thread of this.deps.repo.threads.list()) {
      const event_ = thread.evaluating
      if (event_?.id === evalId && (event_.finishedAt === undefined || event_.finishedAt === '')) {
        event_.attempts = Math.max(event_.attempts, 1)
        this.deps.repo.threads.save(thread)
        return
      }
    }
  }

  decide(triggerId: string, outcome: DecisionOutcome): Decision {
    const trigger = this.deps.repo.triggers.get(triggerId)
    if (!trigger) {
      throw new DomainError('unknownTrigger', `Unknown trigger: ${triggerId}`)
    }
    const thread = this.findThreadWithActiveEval(triggerId)
    const event_ = thread?.evaluating
    if (thread === undefined || event_ === undefined || (event_.finishedAt !== undefined && event_.finishedAt !== '')) {
      throw new DomainError('evalFinished', `No active evaluation for trigger: ${triggerId}`)
    }

    const now = isoTime(this.deps.now())
    const decision = this.buildDecision({ thread, event_, trigger, outcome, now })

    this.deps.repo.decisions.save(decision)
    this.settleEval(thread, decision, now)
    return decision
  }

  attach(ticketId: string, triggerId: string, note?: string): Ticket {
    const trigger = this.validateAttachTarget(ticketId, triggerId)

    this.cancelActiveEvalForAttach(triggerId)

    const { ticket: updated, input } = this.tickets.addInput(ticketId, {
      id: key('input', ticketId, trigger.id),
      kind: 'trigger',
      triggerId: trigger.id,
      text: note !== undefined && note !== '' ? `${trigger.text}\n${note}` : trigger.text,
      at: trigger.at,
      isOwner: trigger.isOwner,
    })

    if (trigger.isOwner) {
      this.tickets.markAttentionAnswered(ticketId, isoTime(this.deps.now()))
    }

    for (const reference of trigger.threads) {
      this.tickets.bindThread(ticketId, reference, true)
    }
    this.tickets.appendChannel(ticketId, trigger)
    this.deliverOrResumeAttached(ticketId, updated, input.id)

    return this.tickets.require(ticketId)
  }

  reevaluate(triggerId: string): boolean {
    const trigger = this.deps.repo.triggers.get(triggerId)
    if (!trigger) {
      throw new DomainError('unknownTrigger', `Unknown trigger: ${triggerId}`)
    }
    if (this.findThreadWithActiveEval(triggerId)) {
      return false
    }
    const primaryReference = trigger.threads[0] ?? { source: trigger.source, id: trigger.id }
    enqueueForEval(this.deps, { reference: primaryReference, triggerId: trigger.id, at: isoTime(this.deps.now()) })
    return true
  }
}
