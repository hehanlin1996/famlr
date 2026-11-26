import { DomainError } from './errors.ts'
import { isoTime, key } from './ids.ts'
import {
  latestAssignment,
  liveTicket,
  runningAssignment,
  type Assignment,
  type Ticket,
  type WorkerReport,
} from './model.ts'
import { enqueueForEval, isHandedBackFromTicket, updateDisposition, type PartDeps } from './part.ts'
import type { Replies } from './replies.ts'
import { canRetry } from './stage.ts'
import type { Tickets } from './tickets.ts'

/**
 * Owns Assignment lifecycle, input delivery/read tracking, worker reports, handback, interruption, and stop/retry.
 */
export class Assignments {
  private readonly deps: PartDeps
  private readonly tickets: Tickets
  private readonly replies: Replies

  constructor(deps: PartDeps, tickets: Tickets, replies: Replies) {
    this.deps = deps
    this.tickets = tickets
    this.replies = replies
  }

  assignmentStarted(ticketId: string, assignmentId: string): void {
    const ticket = this.tickets.require(ticketId)
    const assignment = ticket.assignments.find((a) => a.id === assignmentId)
    if (!assignment) {
      throw new DomainError('invalidReport', `Unknown assignment ${assignmentId} on ticket ${ticketId}`)
    }
    const now = isoTime(this.deps.now())
    assignment.state = 'running'
    assignment.startedAt = now
    ticket.delivery = undefined
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: 'assignment.started', ticketId, assignmentId, at: now })
  }

  inputsDelivered(ticketId: string, _assignmentId: string, inputIds: string[]): void {
    const ticket = this.tickets.require(ticketId)
    const now = isoTime(this.deps.now())
    const idSet = new Set(inputIds)

    for (const input of ticket.inputs) {
      if (idSet.has(input.id) && !input.deliveredAt) {
        input.deliveredAt = now
      }
    }
    ticket.undelivered = ticket.undelivered.filter((id) => !idSet.has(id))
    ticket.delivery = undefined
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: 'ticket.updated', ticketId, at: now })
  }

  inputsRead(ticketId: string, inputIds: string[]): void {
    const ticket = this.tickets.require(ticketId)
    const now = isoTime(this.deps.now())
    const idSet = new Set(inputIds)

    for (const input of ticket.inputs) {
      if (idSet.has(input.id)) {
        input.deliveredAt ??= now
        input.readAt = now
      }
    }
    ticket.undelivered = ticket.undelivered.filter((id) => !idSet.has(id))
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: 'ticket.updated', ticketId, at: now })
  }

  turnEnded(ticketId: string, assignmentId: string): void {
    const ticket = this.tickets.require(ticketId)
    const assignment = ticket.assignments.find((a) => a.id === assignmentId)
    if (!assignment) return
    if (assignment.state === 'running') {
      const now = isoTime(this.deps.now())
      assignment.state = 'completed'
      assignment.endedAt = now
      ticket.updatedAt = now
      this.deps.repo.tickets.save(ticket)
      this.deps.events.emit({ type: 'ticket.updated', ticketId, at: now })
    }
  }

  deliveryFailed(ticketId: string, _assignmentId: string, error: string): void {
    const ticket = this.tickets.require(ticketId)
    const now = isoTime(this.deps.now())
    ticket.delivery = { error, at: now }
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: 'ticket.updated', ticketId, at: now })
  }

  report(ticketId: string, report: WorkerReport): Ticket {
    const ticket = this.tickets.require(ticketId)
    if (!liveTicket(ticket)) {
      throw new DomainError('ticketEnded', `Ticket ${ticketId} has ended`)
    }
    const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
    if (!assignment) {
      throw new DomainError('invalidReport', `Ticket ${ticketId} has no assignment`)
    }

    const now = isoTime(this.deps.now())
    const reportAt = isoTime(report.at)
    assignment.report = { ...report, at: reportAt }

    if (report.state === 'attention') {
      ticket.attention = {
        id: key('att', ticketId, assignment.id, reportAt),
        question: report.question ?? report.summary,
        at: reportAt,
      }
    } else if (report.state === 'progress' || report.state === 'waiting' || report.state === 'ready') {
      if (ticket.attention && !ticket.attention.answeredAt) {
        ticket.attention.answeredAt = now
      }
      if (report.state === 'ready' || report.state === 'waiting') {
        assignment.state = 'completed'
        assignment.endedAt = now
      }
    } else if (report.state === 'failed') {
      assignment.state = 'failed'
      assignment.endedAt = now
    } else if (report.state === 'blocked' || report.state === 'dropped') {
      assignment.state = 'completed'
      assignment.endedAt = now
    }

    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({
      type: 'assignment.reported',
      ticketId,
      assignmentId: assignment.id,
      state: report.state,
      at: now,
    })

    if (report.state === 'ready') {
      const hasOpenFollows = ticket.follows?.some((f) => !f.closed) ?? false
      if (!hasOpenFollows) {
        return this.tickets.endTicket(ticketId, 'ready')
      }
    } else if (report.state === 'dropped') {
      return this.tickets.endTicket(ticketId, 'dropped')
    }

    return this.tickets.require(ticketId)
  }

  ack(ticketId: string, triggerId: string, text: string): boolean {
    this.tickets.require(ticketId)
    const trigger = this.deps.repo.triggers.get(triggerId)
    if (!trigger) {
      throw new DomainError('unknownTrigger', `Unknown trigger: ${triggerId}`)
    }
    const disp = this.deps.repo.triggers.getDisposition(triggerId)
    if (disp?.acked || !trigger.channel) {
      return false
    }
    const now = isoTime(this.deps.now())
    this.replies.send({
      ticketId,
      channel: trigger.channel,
      purpose: 'ack',
      text,
      idempotencyKey: key('ack', ticketId, triggerId),
    })
    updateDisposition(this.deps, triggerId, { acked: true }, now)
    return true
  }

  handback(ticketId: string, triggerId: string, _reason: string): boolean {
    const ticket = this.tickets.require(ticketId)
    const trigger = this.deps.repo.triggers.get(triggerId)
    if (!trigger) {
      throw new DomainError('unknownTrigger', `Unknown trigger: ${triggerId}`)
    }

    const now = isoTime(this.deps.now())
    const disp = this.deps.repo.triggers.getDisposition(triggerId)
    const handbacks = new Set(disp?.handbacks ?? [])
    handbacks.add(ticketId)
    updateDisposition(this.deps, triggerId, { handbacks: [...handbacks] }, now)

    const handedBackInputIds = new Set(
      ticket.inputs.filter((i) => i.triggerId === triggerId).map((i) => i.id),
    )
    if (handedBackInputIds.size > 0) {
      ticket.undelivered = ticket.undelivered.filter((id) => !handedBackInputIds.has(id))
      ticket.updatedAt = now
      this.deps.repo.tickets.save(ticket)
      this.deps.events.emit({ type: 'ticket.updated', ticketId, at: now })
    }

    const primaryRef = trigger.threads[0] ?? { source: trigger.source, id: trigger.id }
    enqueueForEval(this.deps, primaryRef, trigger.id, now)
    return true
  }

  assignmentInterrupted(ticketId: string, assignmentId: string): void {
    const ticket = this.tickets.require(ticketId)
    if (!liveTicket(ticket)) {
      return
    }
    const assignment = ticket.assignments.find((a) => a.id === assignmentId)
    if (!assignment) {
      throw new DomainError('invalidReport', `Unknown assignment ${assignmentId} on ticket ${ticketId}`)
    }

    const now = isoTime(this.deps.now())
    assignment.state = 'interrupted'
    assignment.endedAt = now

    const undeliveredSet = new Set(ticket.undelivered)
    for (const input of ticket.inputs) {
      if (!input.readAt && !isHandedBackFromTicket(this.deps, ticketId, input.triggerId)) {
        input.deliveredAt = undefined
        if (!undeliveredSet.has(input.id)) {
          ticket.undelivered.push(input.id)
          undeliveredSet.add(input.id)
        }
      }
    }

    const replacement: Assignment = {
      id: key('asg', ticketId, String(ticket.assignments.length + 1), now),
      state: 'queued',
      createdAt: now,
    }
    ticket.assignments.push(replacement)
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: 'ticket.updated', ticketId, at: now })

    this.deps.executor.resumeTicket(ticketId, replacement.id)
  }

  stopTicket(ticketId: string, reason?: string): Ticket {
    const ticket = this.tickets.require(ticketId)
    if (!liveTicket(ticket)) {
      return ticket
    }
    this.deps.executor.stopTicket(ticketId, reason)
    return this.tickets.endTicket(ticketId, 'stopped', true)
  }

  retryTicket(ticketId: string): Ticket {
    const ticket = this.tickets.require(ticketId)
    if (!canRetry(ticket)) {
      throw new DomainError('notRetryable', `Ticket ${ticketId} is not retryable`)
    }
    const now = isoTime(this.deps.now())
    ticket.delivery = undefined
    const assignment: Assignment = {
      id: key('asg', ticketId, String(ticket.assignments.length + 1), now),
      state: 'queued',
      createdAt: now,
    }
    ticket.assignments.push(assignment)
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: 'ticket.updated', ticketId, at: now })

    this.deps.executor.resumeTicket(ticketId, assignment.id)
    return ticket
  }
}
