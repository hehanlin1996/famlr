import type { Assignment, Decision, Thread, Ticket, Trigger } from '../domain/model.ts'
import type { Candidate } from '../domain/ports.ts'
import type { CandidateDecisionInput, DecisionOutcome } from './evals-decision.ts'
import type { PartDependencies } from './part.ts'
import type { Replies } from './replies.ts'
import type { Tickets } from './tickets.ts'
import { isoTime, key } from '../../shared/ids.ts'
import { DomainError } from '../domain/errors.ts'
import { inheritAssignmentConfig, latestAssignment, runningAssignment } from '../domain/model.ts'
import { buildEvalDecision } from './evals-decision.ts'
import { buildGateFields, effectiveModeForTrigger, enqueueForEval, hasOwnThreadTickets, updateDisposition } from './part.ts'

export type { CandidateDecisionInput, DecisionOutcome } from './evals-decision.ts'

export interface DecideCandidateOptions {
  evalId: string
  triggerId: string
  decision: CandidateDecisionInput
}

interface EvaluateThreadDueOptions {
  thread: Thread
  nowString: string
  nowMs: number
  isPaused: boolean
  shiftMs: number
  evalTimeoutMs: number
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

  private buildPendingEvaluationFields(triggerId: string): Partial<NonNullable<Thread['evaluating']>> {
    const firstTrigger = this.deps.repo.triggers.get(triggerId)
    if (!firstTrigger) {
      return {}
    }
    const gate = this.deps.policy.gate(firstTrigger, {
      hasOwnTickets: hasOwnThreadTickets(this.deps, firstTrigger.threads),
    })
    return gate.allow ? buildGateFields(gate) : {}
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
      policyRevision: this.deps.policy.policyRevision(),
      ...this.buildPendingEvaluationFields(triggerIds[0]),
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
      if (ticket.ended.reason !== 'ready') {
        throw new DomainError('ticketEnded', `Ticket ${ticketId} has ended`)
      }
    }
    return trigger
  }

  private reassessForPolicyChange(thread: Thread, event_: NonNullable<Thread['evaluating']>, now: string): Decision {
    const decision: Decision = {
      id: key('dec', event_.id),
      evalId: event_.id,
      threadKey: thread.key,
      kind: 'unavailable',
      matchedRules: [],
      reasons: [{ code: 'policy_changed', detail: 'Policy changed during evaluation; re-evaluating' }],
      at: now,
    }
    this.deps.repo.decisions.save(decision)
    thread.pending = [
      ...event_.triggerIds,
      ...thread.pending.filter(id => !event_.triggerIds.includes(id)),
    ]
    this.deps.repo.threads.save(thread)
    this.settleEval(thread, decision, now)
    this.deps.assessor.cancel(event_.id)
    return decision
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
        ...inheritAssignmentConfig(latestAssignment(updated)),
        createdAt: now,
      }
      updated.assignments.push(assignment)
      updated.updatedAt = now
      this.deps.repo.tickets.save(updated)
      this.deps.executor.resumeTicket(ticketId, assignment.id)
    }
  }

  private isAssessorExtendingDeadline(
    event_: NonNullable<Thread['evaluating']>,
    nowMs: number,
    evalTimeoutMs: number,
  ): boolean {
    const hardMaxMs = Math.max(evalTimeoutMs * 6, 600_000)
    return event_.attempts >= 1
      && this.deps.assessor.isBusy?.() === true
      && nowMs - Date.parse(event_.startedAt) < hardMaxMs
  }

  private evaluateThreadDue(options: EvaluateThreadDueOptions): void {
    const { thread, nowString, nowMs, isPaused, shiftMs, evalTimeoutMs } = options
    const event_ = thread.evaluating
    if (event_ === undefined || (event_.finishedAt !== undefined && event_.finishedAt !== '')) {
      return
    }
    if (isPaused) {
      const currentDeadlineMs = Date.parse(event_.deadlineAt)
      const targetMs = Math.max(currentDeadlineMs, nowMs + shiftMs)
      event_.deadlineAt = new Date(targetMs).toISOString()
      this.deps.repo.threads.save(thread)
      return
    }
    if (Date.parse(event_.deadlineAt) > nowMs) {
      return
    }
    if (this.isAssessorExtendingDeadline(event_, nowMs, evalTimeoutMs)) {
      event_.deadlineAt = new Date(nowMs + evalTimeoutMs).toISOString()
      this.deps.repo.threads.save(thread)
      return
    }
    if (event_.attempts < 2) {
      const candidate = this.buildCandidate(event_)
      event_.attempts += 1
      event_.deadlineAt = new Date(nowMs + evalTimeoutMs).toISOString()
      this.deps.repo.threads.save(thread)
      this.deps.assessor.enqueue({ ...candidate, deadlineAt: event_.deadlineAt })
      return
    }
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

  evaluateDue(): void {
    const nowString = isoTime(this.deps.now())
    const nowMs = Date.parse(nowString)
    const isPaused = this.deps.policy.isPaused()
    const shiftMs = Math.max(this.deps.config.evalWindowMs, 1000)
    const rawTimeout = this.deps.config.evalTimeoutMs
    const evalTimeoutMs = typeof rawTimeout === 'function' ? rawTimeout() : rawTimeout

    for (const thread of this.deps.repo.threads.list()) {
      this.evaluateThreadDue({
        thread,
        nowString,
        nowMs,
        isPaused,
        shiftMs,
        evalTimeoutMs,
      })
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

  policyChanged(): void {
    const currentRevision = this.deps.policy.policyRevision()
    const now = isoTime(this.deps.now())
    for (const thread of this.deps.repo.threads.list()) {
      const event_ = thread.evaluating
      if (event_ === undefined || (event_.finishedAt !== undefined && event_.finishedAt !== '')) {
        continue
      }
      if (event_.policyRevision !== undefined && event_.policyRevision !== currentRevision) {
        this.reassessForPolicyChange(thread, event_, now)
      }
    }
  }

  decideCandidate(options: DecideCandidateOptions): Decision | Ticket {
    const active = this.candidate(options.triggerId)
    if (!active || active.evalId !== options.evalId) {
      throw new DomainError(
        'noActiveCandidate',
        'No active candidate evaluation matches evalId/triggerId; use famlr_dispatch_ticket or famlr_followup_ticket when acting outside [FAMLR CANDIDATE].',
      )
    }
    if (options.decision.kind === 'attach') {
      return this.attach(options.decision.ticketId, options.triggerId, options.decision.note)
    }
    return this.decide(options.triggerId, options.decision)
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
    if (event_.policyRevision !== undefined && event_.policyRevision !== this.deps.policy.policyRevision()) {
      return this.reassessForPolicyChange(thread, event_, now)
    }

    const decision = buildEvalDecision({
      deps: this.deps,
      tickets: this.tickets,
      replies: this.replies,
      thread,
      event_,
      trigger,
      outcome,
      now,
    })

    this.deps.repo.decisions.save(decision)
    this.settleEval(thread, decision, now)
    return decision
  }

  attach(ticketId: string, triggerId: string, note?: string): Ticket {
    const trigger = this.validateAttachTarget(ticketId, triggerId)

    this.cancelActiveEvalForAttach(triggerId)

    const existing = this.tickets.require(ticketId)
    if (existing.ended?.reason === 'ready' || (existing.autonomousHops ?? 0) > 0) {
      existing.ended = undefined
      existing.autonomousHops = 0
      existing.updatedAt = isoTime(this.deps.now())
      this.deps.repo.tickets.save(existing)
    }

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
