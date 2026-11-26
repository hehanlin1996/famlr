import type { Assignment, Trigger } from './model.ts'
import type { PartDependencies } from './part.ts'
import type { Replies } from './replies.ts'
import type { Tickets } from './tickets.ts'
import { isoTime, key } from './ids.ts'
import {
  followupOwners,
  latestAssignment,
  runningAssignment,
} from './model.ts'
import { enqueueForEval, updateDisposition } from './part.ts'

/**
 * Owns trigger ingestion, deduplication, gate filtering, and follow-up fanout vs Eval queueing.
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

  private deliverOrResumeFollowup(ticketId: string, normalized: Trigger, at: string): void {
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

    const currentTicket = normalized.isOwner
      ? this.tickets.markAttentionAnswered(ticketId, at)
      : updated

    if (runningAssignment(currentTicket)) {
      this.deps.executor.deliverInputs(ticketId, [input.id])
      return
    }

    if (latestAssignment(currentTicket)?.state !== 'queued') {
      const now = isoTime(this.deps.now())
      const assignment: Assignment = {
        id: key('asg', ticketId, String(currentTicket.assignments.length + 1), now),
        state: 'queued',
        createdAt: now,
      }
      currentTicket.assignments.push(assignment)
      currentTicket.updatedAt = now
      this.deps.repo.tickets.save(currentTicket)
      this.deps.executor.resumeTicket(ticketId, assignment.id)
    }
  }

  receive(trigger: Trigger): 'stored' | 'duplicate' | 'filtered' {
    if (this.deps.repo.triggers.get(trigger.id)) {
      return 'duplicate'
    }

    const at = isoTime(trigger.at)
    const normalized: Trigger = { ...trigger, at }
    this.deps.repo.triggers.save(normalized)
    this.deps.events.emit({
      type: 'trigger.received',
      triggerId: normalized.id,
      source: normalized.source,
      at,
    })

    const gate = this.deps.policy.gate(normalized)
    if (!gate.allow) {
      updateDisposition(this.deps, { triggerId: normalized.id, patch: { filtered: gate.reasons }, at })
      this.deps.events.emit({
        type: 'trigger.filtered',
        triggerId: normalized.id,
        reasons: gate.reasons,
        at,
      })
      return 'filtered'
    }

    const owners = followupOwners(normalized, this.deps.repo)
    if (owners.length > 0) {
      updateDisposition(this.deps, { triggerId: normalized.id, patch: { fanout: owners }, at })
      for (const ticketId of owners) {
        this.deliverOrResumeFollowup(ticketId, normalized, at)
      }
      return 'stored'
    }

    const primaryReference = normalized.threads[0] ?? { source: normalized.source, id: normalized.id }
    enqueueForEval(this.deps, { reference: primaryReference, triggerId: normalized.id, at })
    return 'stored'
  }
}
