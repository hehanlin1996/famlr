import { DomainError } from './errors.ts'
import { isoTime, key } from './ids.ts'
import {
  latestAssignment,
  runningAssignment,
  type Assignment,
  type Decision,
  type Thread,
  type Ticket,
  type Trigger,
} from './model.ts'
import { effectiveModeForTrigger, enqueueForEval, updateDisposition, type PartDeps } from './part.ts'
import type { Candidate } from './ports.ts'
import type { Reason } from './reasons.ts'
import type { Replies } from './replies.ts'
import type { Tickets } from './tickets.ts'

export type DecisionOutcome =
  | {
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

/**
 * Owns Evaluation deadlines, Candidate delivery, Main decisions, attach, and reevaluate.
 */
export class Evals {
  private readonly deps: PartDeps
  private readonly tickets: Tickets
  private readonly replies: Replies

  constructor(deps: PartDeps, tickets: Tickets, replies: Replies) {
    this.deps = deps
    this.tickets = tickets
    this.replies = replies
  }

  evaluateDue(): void {
    const nowStr = isoTime(this.deps.now())
    const nowMs = Date.parse(nowStr)
    const paused = this.deps.policy.isPaused()
    const shiftMs = Math.max(this.deps.config.evalWindowMs, 1000)
    const rawTimeout = this.deps.config.evalTimeoutMs
    const evalTimeoutMs = typeof rawTimeout === 'function' ? rawTimeout() : rawTimeout

    for (const thread of this.deps.repo.threads.list()) {
      const ev = thread.evaluating
      if (!ev || ev.finishedAt) continue

      if (paused) {
        const currentDeadlineMs = Date.parse(ev.deadlineAt)
        const targetMs = Math.max(currentDeadlineMs, nowMs + shiftMs)
        ev.deadlineAt = new Date(targetMs).toISOString()
        this.deps.repo.threads.save(thread)
        continue
      }

      if (Date.parse(ev.deadlineAt) > nowMs) {
        continue
      }

      if (ev.attempts < 2) {
        const candidate = this.buildCandidate(ev)
        ev.attempts += 1
        ev.deadlineAt = new Date(nowMs + evalTimeoutMs).toISOString()
        this.deps.repo.threads.save(thread)
        this.deps.assessor.enqueue({ ...candidate, deadlineAt: ev.deadlineAt })
      } else {
        const decision: Decision = {
          id: key('dec', ev.id),
          evalId: ev.id,
          threadKey: thread.key,
          kind: 'unavailable',
          matchedRules: [],
          reasons: [{ code: 'timeout' }],
          at: nowStr,
        }
        this.deps.repo.decisions.save(decision)
        this.settleEval(thread, decision, nowStr)
        this.deps.assessor.cancel(ev.id)
      }
    }
  }

  candidate(triggerId: string): Candidate | undefined {
    const thread = this.findThreadWithActiveEval(triggerId)
    if (!thread?.evaluating) return undefined
    return this.buildCandidate(thread.evaluating)
  }

  candidateDelivered(evalId: string): void {
    for (const thread of this.deps.repo.threads.list()) {
      if (thread.evaluating?.id === evalId && !thread.evaluating.finishedAt) {
        thread.evaluating.attempts = Math.max(thread.evaluating.attempts, 1)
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
    if (!thread?.evaluating || thread.evaluating.finishedAt) {
      throw new DomainError('evalFinished', `No active evaluation for trigger: ${triggerId}`)
    }

    const ev = thread.evaluating
    const now = isoTime(this.deps.now())
    const mode = effectiveModeForTrigger(this.deps, trigger)

    let decision: Decision

    if (outcome.kind === 'direct_reply') {
      if (trigger.channel) {
        this.replies.send({
          channel: trigger.channel,
          purpose: 'direct_reply',
          text: outcome.text,
          idempotencyKey: key('direct_reply', ev.id),
        })
      }
      decision = {
        id: key('dec', ev.id),
        evalId: ev.id,
        threadKey: thread.key,
        kind: 'direct_reply',
        matchedRules: outcome.matchedRules ?? [],
        reasons: outcome.reasons ?? [{ code: 'direct_reply' }],
        replyText: outcome.text,
        at: now,
      }
    } else if (outcome.kind === 'accept') {
      if (mode === 'observe') {
        decision = {
          id: key('dec', ev.id),
          evalId: ev.id,
          threadKey: thread.key,
          kind: 'would_accept',
          matchedRules: outcome.matchedRules ?? [],
          reasons: outcome.reasons ?? [{ code: 'would_accept' }],
          at: now,
        }
      } else {
        const ticket = this.tickets.createFromTrigger(trigger, ev.triggerIds, {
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

        if (outcome.acknowledgement && trigger.channel) {
          this.replies.send({
            ticketId: ticket.id,
            channel: trigger.channel,
            purpose: 'ack',
            text: outcome.acknowledgement,
            idempotencyKey: key('ack', ticket.id, trigger.id),
          })
          updateDisposition(this.deps, trigger.id, { acked: true }, now)
        }

        this.deps.executor.startTicket(ticket.id, assignment.id)

        decision = {
          id: key('dec', ev.id),
          evalId: ev.id,
          threadKey: thread.key,
          kind: 'accept',
          matchedRules: outcome.matchedRules ?? [],
          reasons: outcome.reasons ?? [{ code: 'accepted' }],
          ticketId: ticket.id,
          at: now,
        }
      }
    } else {
      decision = {
        id: key('dec', ev.id),
        evalId: ev.id,
        threadKey: thread.key,
        kind: outcome.kind,
        matchedRules: outcome.matchedRules ?? [],
        reasons: outcome.reasons ?? [{ code: outcome.kind === 'stop' ? 'stopped' : outcome.kind === 'ignore' ? 'ignored' : 'unavailable' }],
        at: now,
      }
    }

    this.deps.repo.decisions.save(decision)
    this.settleEval(thread, decision, now)
    return decision
  }

  attach(ticketId: string, triggerId: string, note?: string): Ticket {
    const trigger = this.deps.repo.triggers.get(triggerId)
    if (!trigger) {
      throw new DomainError('unknownTrigger', `Unknown trigger: ${triggerId}`)
    }
    const ticket = this.tickets.require(ticketId)
    const disposition = this.deps.repo.triggers.getDisposition(triggerId)
    if (disposition?.handbacks?.includes(ticketId)) {
      throw new DomainError('handedBackHere', `Trigger ${triggerId} was handed back from ticket ${ticketId}`)
    }
    if (ticket.ended) {
      if (ticket.ended.reason === 'stopped' || ticket.ended.byOwner) {
        throw new DomainError('ticketStopped', `Ticket ${ticketId} was stopped`)
      }
      throw new DomainError('ticketEnded', `Ticket ${ticketId} has ended`)
    }

    const activeThread = this.findThreadWithActiveEval(triggerId)
    if (activeThread?.evaluating) {
      const now = isoTime(this.deps.now())
      const evId = activeThread.evaluating.id
      const remainingIds = activeThread.evaluating.triggerIds.filter((id) => id !== triggerId)
      activeThread.evaluating.finishedAt = now
      activeThread.evaluating = undefined
      if (remainingIds.length > 0) {
        activeThread.pending = [
          ...remainingIds,
          ...activeThread.pending.filter((id) => !remainingIds.includes(id)),
        ]
      }
      this.promotePending(activeThread, now)
      this.deps.repo.threads.save(activeThread)
      this.deps.assessor.cancel(evId)
    }

    const { ticket: updated, input } = this.tickets.addInput(ticketId, {
      id: key('input', ticketId, trigger.id),
      kind: 'trigger',
      triggerId: trigger.id,
      text: note ? `${trigger.text}\n${note}` : trigger.text,
      at: trigger.at,
      isOwner: trigger.isOwner,
    })

    if (trigger.isOwner) {
      this.tickets.markAttentionAnswered(ticketId, isoTime(this.deps.now()))
    }

    for (const ref of trigger.threads) {
      this.tickets.bindThread(ticketId, ref, true)
    }
    this.tickets.appendChannel(ticketId, trigger)

    if (runningAssignment(updated)) {
      this.deps.executor.deliverInputs(ticketId, [input.id])
    } else if (latestAssignment(updated)?.state !== 'queued') {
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
    const primaryRef = trigger.threads[0] ?? { source: trigger.source, id: trigger.id }
    enqueueForEval(this.deps, primaryRef, trigger.id, isoTime(this.deps.now()))
    return true
  }

  private buildCandidate(ev: NonNullable<Thread['evaluating']>): Candidate {
    const firstTrigger = this.deps.repo.triggers.get(ev.triggerIds[0])
    const mode = firstTrigger ? effectiveModeForTrigger(this.deps, firstTrigger) : 'auto'
    return {
      evalId: ev.id,
      threadKey: ev.threadKey,
      triggerIds: [...ev.triggerIds],
      mode,
      deadlineAt: ev.deadlineAt,
    }
  }

  private findThreadWithActiveEval(triggerId: string): Thread | undefined {
    const disp = this.deps.repo.triggers.getDisposition(triggerId)
    for (const thread of this.deps.repo.threads.list()) {
      const ev = thread.evaluating
      if (!ev || ev.finishedAt) continue
      if (ev.id === disp?.evalId || ev.triggerIds.includes(triggerId)) {
        return thread
      }
    }
    return undefined
  }

  private settleEval(thread: Thread, decision: Decision, now: string): void {
    const freshThread = this.deps.repo.threads.get(thread.key) ?? thread
    const ev = freshThread.evaluating ?? thread.evaluating!
    ev.decisionId = decision.id
    ev.finishedAt = now

    for (const tid of ev.triggerIds) {
      updateDisposition(this.deps, tid, { decisionId: decision.id }, now)
    }

    this.deps.events.emit({
      type: 'eval.decided',
      evalId: ev.id,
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
    if (thread.pending.length === 0) return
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
      updateDisposition(this.deps, tid, { evalId }, now)
    }
    this.deps.events.emit({
      type: 'eval.started',
      evalId,
      threadKey: thread.key,
      triggerIds,
      at: now,
    })
  }
}
