import type { Assignment, Ticket, WorkerReport } from '../domain/model.ts'
import type { PartDependencies } from './part.ts'
import type { Replies } from './replies.ts'
import type { Tickets } from './tickets.ts'
import { TicketWorkerState } from '../../shared/constants.ts'
import { isoTime, key } from '../../shared/ids.ts'
import { DomainError } from '../domain/errors.ts'
import {
  inheritAssignmentConfig,
  isLiveTicket,
  latestAssignment,
  runningAssignment,
} from '../domain/model.ts'
import { canRetry } from '../domain/stage.ts'
import { enqueueForEval, isHandedBackFromTicket, updateDisposition } from './part.ts'
import { applyReportWakeup, isStalledTurn, recordStalledTurn } from './watchdog.ts'

const TICKET_UPDATED_EVENT = 'ticket.updated'

function recordGoalFailure(options: {
  dependencies: PartDependencies
  goal: NonNullable<ReturnType<NonNullable<PartDependencies['repo']['goals']>['get']>>
  ticketId: string
  now: string
}): void {
  const { dependencies, goal, ticketId, now } = options
  const nextFailures = goal.consecutiveFailures + 1
  const shouldAutoPause = nextFailures >= 3 && goal.status === 'active'
  dependencies.repo.goals!.update({
    ...goal,
    consecutiveFailures: nextFailures,
    ...(shouldAutoPause && { status: 'paused' as const }),
    updatedAt: now,
  })
  if (shouldAutoPause) {
    dependencies.events.emit({
      type: 'goal.auto_paused',
      goalId: goal.id,
      slug: goal.slug,
      consecutiveFailures: nextFailures,
      ticketId,
      at: now,
    })
  }
}

function updateGoalFailureState(options: {
  dependencies: PartDependencies
  ticket: Ticket
  report: WorkerReport
  now: string
}): void {
  const { dependencies, ticket, report, now } = options
  if (ticket.goalId === undefined || ticket.goalId === '' || !dependencies.repo.goals) {
    return
  }
  const goal = dependencies.repo.goals.get(ticket.goalId)
  if (!goal) {
    return
  }
  if (report.state === 'failed') {
    recordGoalFailure({ dependencies, goal, ticketId: ticket.id, now })
    return
  }
  if (report.state === 'ready' && goal.consecutiveFailures > 0) {
    dependencies.repo.goals.update({ ...goal, consecutiveFailures: 0, updatedAt: now })
  }
}

function buildReportedEvent(options: {
  ticketId: string
  assignmentId: string
  report: WorkerReport
  now: string
}): Extract<import('../domain/ports.ts').DomainEvent, { type: 'assignment.reported' }> {
  const { ticketId, assignmentId, report, now } = options
  return {
    type: 'assignment.reported',
    ticketId,
    assignmentId,
    state: report.state,
    ...(report.silent === true && { silent: true }),
    ...(report.notify === true && { notify: true }),
    ...(report.requestTicket !== undefined && { requestTicket: report.requestTicket }),
    at: now,
  }
}

function sendProgressNotifyIfEnabled(options: {
  replies: Replies
  ticket: Ticket
  assignmentId: string
  report: WorkerReport
  now: string
}): void {
  const { replies, ticket, assignmentId, report, now } = options
  const isNonTerminal = report.state === 'progress' || report.state === 'waiting'
  if (!isNonTerminal || report.notify !== true || report.silent === true || ticket.channels.length === 0) {
    return
  }
  const text = report.summary.trim()
  if (text === '') {
    return
  }
  replies.send({
    ticketId: ticket.id,
    channel: ticket.channels[0],
    purpose: 'proactive',
    text,
    idempotencyKey: key('progress_notify', ticket.id, assignmentId, now),
  })
}

/**
 * Owns Assignment lifecycle, input delivery/read tracking, worker reports, handback, interruption, and stop/retry.
 */
export class Assignments {
  private readonly deps: PartDependencies
  private readonly tickets: Tickets
  private readonly replies: Replies

  constructor(dependencies: PartDependencies, tickets: Tickets, replies: Replies) {
    this.deps = dependencies
    this.tickets = tickets
    this.replies = replies
  }

  private applyReportState(options: {
    ticket: Ticket
    assignment: Assignment
    report: WorkerReport
    now: string
  }): void {
    const { ticket, assignment, report, now } = options
    const reportAt = isoTime(report.at)
    assignment.report = { ...report, at: reportAt }

    if (report.state === 'attention') {
      ticket.attention = {
        id: key('att', ticket.id, assignment.id, reportAt),
        question: report.question ?? report.summary,
        at: reportAt,
      }
      return
    }

    if (report.state === 'failed') {
      assignment.state = 'failed'
      assignment.endedAt = now
      return
    }

    if (report.state === TicketWorkerState.Blocked || report.state === TicketWorkerState.Dropped) {
      assignment.state = 'completed'
      assignment.endedAt = now
      return
    }

    this.markReportAnswered(ticket, now)
    if (report.state === 'ready' || report.state === 'waiting') {
      assignment.state = 'completed'
      assignment.endedAt = now
    }
  }

  private markReportAnswered(ticket: Ticket, now: string): void {
    const answeredAt = ticket.attention?.answeredAt
    if (ticket.attention !== undefined && (answeredAt === undefined || answeredAt === '')) {
      ticket.attention.answeredAt = now
    }
  }

  private markDeliveredInputsRead(ticket: Ticket, now: string): void {
    const readIds = new Set<string>()
    for (const input of ticket.inputs) {
      const isDelivered = input.deliveredAt !== undefined && input.deliveredAt !== ''
      const isUnread = input.readAt === undefined || input.readAt === ''
      if (isDelivered && isUnread) {
        input.readAt = now
        readIds.add(input.id)
      }
    }
    if (readIds.size > 0) {
      ticket.undelivered = ticket.undelivered.filter(id => !readIds.has(id))
    }
  }

  private countTrailingInterruptions(ticket: Ticket): number {
    let count = 0
    for (let index = ticket.assignments.length - 1; index >= 0; index -= 1) {
      if (ticket.assignments[index].state !== 'interrupted') {
        break
      }
      count += 1
    }
    return count
  }

  assignmentStarted(ticketId: string, assignmentId: string): void {
    const ticket = this.tickets.require(ticketId)
    const assignment = ticket.assignments.find(a => a.id === assignmentId)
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
      if (idSet.has(input.id) && (input.deliveredAt === undefined || input.deliveredAt === '')) {
        input.deliveredAt = now
      }
    }
    ticket.undelivered = ticket.undelivered.filter(id => !idSet.has(id))
    ticket.delivery = undefined
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: TICKET_UPDATED_EVENT, ticketId, at: now })
  }

  inputsRead(ticketId: string, inputIds: string[]): void {
    const ticket = this.tickets.require(ticketId)
    const now = isoTime(this.deps.now())
    const idSet = new Set(inputIds)

    for (const input of ticket.inputs) {
      if (!idSet.has(input.id)) {
        continue
      }

      input.deliveredAt ??= now
      input.readAt = now
    }
    ticket.undelivered = ticket.undelivered.filter(id => !idSet.has(id))
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: TICKET_UPDATED_EVENT, ticketId, at: now })
  }

  turnEnded(ticketId: string, assignmentId: string): void {
    const ticket = this.tickets.require(ticketId)
    const assignment = ticket.assignments.find(a => a.id === assignmentId)
    if (!assignment)
      return
    if (assignment.state === 'running') {
      const now = isoTime(this.deps.now())
      const stallEvent = isStalledTurn(ticket, assignment) ? recordStalledTurn(this.deps, ticket, now) : undefined
      assignment.state = 'completed'
      assignment.endedAt = now
      ticket.updatedAt = now
      this.deps.repo.tickets.save(ticket)
      this.deps.events.emit({ type: TICKET_UPDATED_EVENT, ticketId, at: now })
      if (stallEvent) {
        this.deps.events.emit(stallEvent)
      }
    }
  }

  deliveryFailed(ticketId: string, _assignmentId: string, error: string): void {
    const ticket = this.tickets.require(ticketId)
    const now = isoTime(this.deps.now())
    ticket.delivery = { error, at: now }
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: TICKET_UPDATED_EVENT, ticketId, at: now })
  }

  report(ticketId: string, report: WorkerReport): Ticket {
    const ticket = this.tickets.require(ticketId)
    if (!isLiveTicket(ticket)) {
      throw new DomainError('ticketEnded', `Ticket ${ticketId} has ended`)
    }
    const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
    if (!assignment) {
      throw new DomainError('invalidReport', `Ticket ${ticketId} has no assignment`)
    }

    const now = isoTime(this.deps.now())
    applyReportWakeup(ticket, report, now)
    this.applyReportState({ ticket, assignment, report, now })
    this.markDeliveredInputsRead(ticket, now)

    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit(buildReportedEvent({ ticketId, assignmentId: assignment.id, report, now }))
    sendProgressNotifyIfEnabled({
      replies: this.replies,
      ticket,
      assignmentId: assignment.id,
      report,
      now,
    })
    updateGoalFailureState({ dependencies: this.deps, ticket, report, now })

    if (report.state === 'ready') {
      const hasOpenFollows = ticket.follows?.some(f => f.closed !== true) ?? false
      if (!hasOpenFollows) {
        const ended = this.tickets.endTicket(ticketId, 'ready')
        this.deps.executor.stopTicket(ticketId, 'ready')
        return ended
      }
    }
    else if (report.state === TicketWorkerState.Dropped) {
      const ended = this.tickets.endTicket(ticketId, TicketWorkerState.Dropped)
      this.deps.executor.stopTicket(ticketId, TicketWorkerState.Dropped)
      return ended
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
    if (disp?.acked === true || !trigger.channel) {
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
    updateDisposition(this.deps, { triggerId, patch: { acked: true }, at: now })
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
    const handbacks = new Set(disp?.handbacks)
    handbacks.add(ticketId)
    updateDisposition(this.deps, { triggerId, patch: { handbacks: [...handbacks] }, at: now })

    const handedBackInputIds = new Set(
      ticket.inputs.filter(index => index.triggerId === triggerId).map(index => index.id),
    )
    if (handedBackInputIds.size > 0) {
      ticket.undelivered = ticket.undelivered.filter(id => !handedBackInputIds.has(id))
      ticket.updatedAt = now
      this.deps.repo.tickets.save(ticket)
      this.deps.events.emit({ type: TICKET_UPDATED_EVENT, ticketId, at: now })
    }

    const primaryReference = trigger.threads[0] ?? { source: trigger.source, id: trigger.id }
    enqueueForEval(this.deps, { reference: primaryReference, triggerId: trigger.id, at: now })
    return true
  }

  assignmentInterrupted(ticketId: string, assignmentId: string): void {
    const ticket = this.tickets.require(ticketId)
    if (!isLiveTicket(ticket)) {
      return
    }
    const assignment = ticket.assignments.find(a => a.id === assignmentId)
    if (!assignment) {
      throw new DomainError('invalidReport', `Unknown assignment ${assignmentId} on ticket ${ticketId}`)
    }

    const now = isoTime(this.deps.now())
    assignment.state = 'interrupted'
    assignment.endedAt = now

    const undeliveredSet = new Set(ticket.undelivered)
    for (const input of ticket.inputs) {
      if ((input.readAt !== undefined && input.readAt !== '') || isHandedBackFromTicket(this.deps, ticketId, input.triggerId)) {
        continue
      }

      input.deliveredAt = undefined
      if (!undeliveredSet.has(input.id)) {
        ticket.undelivered.push(input.id)
        undeliveredSet.add(input.id)
      }
    }

    if (this.countTrailingInterruptions(ticket) >= 3) {
      ticket.delivery = {
        error: 'Worker interrupted 3 consecutive times; use retry to resume',
        at: now,
      }
      ticket.updatedAt = now
      this.deps.repo.tickets.save(ticket)
      this.deps.events.emit({ type: TICKET_UPDATED_EVENT, ticketId, at: now })
      return
    }

    const replacement: Assignment = {
      id: key('asg', ticketId, String(ticket.assignments.length + 1), now),
      state: 'queued',
      ...inheritAssignmentConfig(assignment),
      createdAt: now,
    }
    ticket.assignments.push(replacement)
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: TICKET_UPDATED_EVENT, ticketId, at: now })

    this.deps.executor.resumeTicket(ticketId, replacement.id)
  }

  stopTicket(ticketId: string, reason?: string): Ticket {
    const ticket = this.tickets.require(ticketId)
    if (!isLiveTicket(ticket)) {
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
      ...inheritAssignmentConfig(latestAssignment(ticket)),
      createdAt: now,
    }
    ticket.assignments.push(assignment)
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: TICKET_UPDATED_EVENT, ticketId, at: now })

    this.deps.executor.resumeTicket(ticketId, assignment.id)
    return ticket
  }
}
