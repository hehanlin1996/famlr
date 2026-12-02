import type { HandbackScopeRelationValue } from '../../shared/constants.ts'
import type { Assignment, Ticket, TicketInput, WorkerReport } from '../domain/model.ts'
import type { PartDependencies } from './part.ts'
import type { Replies } from './replies.ts'
import type { Tickets } from './tickets.ts'
import {
  HandbackScopeRelation,
  TicketWorkerState,
} from '../../shared/constants.ts'
import { isoTime, key } from '../../shared/ids.ts'
import { DomainError } from '../domain/errors.ts'
import {
  inheritAssignmentConfig,
  isLiveTicket,
  latestAssignment,
  runningAssignment,
} from '../domain/model.ts'
import { canRetry } from '../domain/stage.ts'
import {
  buildReportedEvent,
  didAutoDeliverReport,
  isTicketSubscribedToThreadKey,
  resolveTriggerPrimaryThreadKey,
  sendProgressNotifyIfEnabled,
  updateGoalFailureState,
} from './assignments-report.ts'
import { enqueueForEval, isHandedBackFromTicket, updateDisposition } from './part.ts'
import { applyReportWakeup, isStalledTurn, recordStalledTurn } from './watchdog.ts'

const TICKET_UPDATED_EVENT = 'ticket.updated'

export interface HandbackByInputOptions {
  ticketId: string
  inputId: string
  reason: string
  scopeRelation?: HandbackScopeRelationValue
}

export interface HandbackByInputResult {
  handedBack: boolean
  triggerId?: string
}

interface ApplyReportStateOptions {
  ticket: Ticket
  assignment: Assignment
  report: WorkerReport
  now: string
}

function nonEmptyTriggerId(input: TicketInput): string | undefined {
  return input.triggerId !== undefined && input.triggerId !== '' ? input.triggerId : undefined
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

  private applyReportState(options: ApplyReportStateOptions): string {
    const { ticket, assignment, report, now } = options
    const reportAt = isoTime(report.at)
    assignment.report = { ...report, at: reportAt }

    if (report.state === TicketWorkerState.Attention) {
      ticket.attention = {
        id: key('att', ticket.id, assignment.id, reportAt),
        question: report.question ?? report.summary,
        at: reportAt,
      }
      return reportAt
    }

    if (report.state === TicketWorkerState.Failed) {
      assignment.state = 'failed'
      assignment.endedAt = now
      return reportAt
    }

    if (report.state === TicketWorkerState.Blocked || report.state === TicketWorkerState.Dropped) {
      assignment.state = 'completed'
      assignment.endedAt = now
      return reportAt
    }

    this.markReportAnswered(ticket, now)
    if (report.state === TicketWorkerState.Ready || report.state === TicketWorkerState.Waiting) {
      assignment.state = 'completed'
      assignment.endedAt = now
    }
    return reportAt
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

  private didMarkTriggerThreadUnrelated(ticket: Ticket, triggerId: string, reason: string): boolean {
    const resolvedThreadKey = resolveTriggerPrimaryThreadKey(this.deps, triggerId)
    if (resolvedThreadKey === undefined) {
      return false
    }
    if (!isTicketSubscribedToThreadKey(this.deps, ticket, resolvedThreadKey)) {
      return false
    }
    this.tickets.markUnrelated(ticket.id, resolvedThreadKey, reason)
    return true
  }

  private consumeInputForHandback(ticket: Ticket, inputId: string, now: string): TicketInput {
    const input = ticket.inputs.find(item => item.id === inputId)
    if (!input) {
      throw new DomainError('unknownInput', `Unknown input ${inputId} on ticket ${ticket.id}`)
    }
    input.deliveredAt ??= now
    input.readAt = now
    ticket.undelivered = ticket.undelivered.filter(id => id !== input.id)
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    return input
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
    const reportAt = this.applyReportState({ ticket, assignment, report, now })
    this.markDeliveredInputsRead(ticket, now)

    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)

    const isAutoDelivered = didAutoDeliverReport({
      replies: this.replies,
      ticket,
      assignment,
      report,
      reportAt,
    })

    this.deps.events.emit(buildReportedEvent({
      ticketId,
      assignmentId: assignment.id,
      report,
      isAutoDelivered,
      now,
    }))
    sendProgressNotifyIfEnabled({
      replies: this.replies,
      ticket,
      assignmentId: assignment.id,
      report,
      now,
    })
    updateGoalFailureState({ dependencies: this.deps, ticket, report, now })

    if (report.state === TicketWorkerState.Ready) {
      const hasOpenFollows = ticket.follows?.some(f => f.closed !== true) ?? false
      if (!hasOpenFollows) {
        const ended = this.tickets.endTicket(ticketId, TicketWorkerState.Ready)
        this.deps.executor.stopTicket(ticketId, TicketWorkerState.Ready)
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

  handbackByInput(options: HandbackByInputOptions): HandbackByInputResult {
    const ticket = this.tickets.require(options.ticketId)
    const now = isoTime(this.deps.now())
    const input = this.consumeInputForHandback(ticket, options.inputId, now)
    const triggerId = nonEmptyTriggerId(input)
    const relation = options.scopeRelation ?? HandbackScopeRelation.HandbackToMain

    if (relation === HandbackScopeRelation.IgnoreUnrelated) {
      const didMarkUnrelated = triggerId !== undefined
        && this.didMarkTriggerThreadUnrelated(ticket, triggerId, options.reason)
      if (!didMarkUnrelated) {
        this.deps.events.emit({ type: TICKET_UPDATED_EVENT, ticketId: options.ticketId, at: now })
      }
      return triggerId === undefined ? { handedBack: false } : { handedBack: false, triggerId }
    }

    if (triggerId !== undefined) {
      this.handback(options.ticketId, triggerId, options.reason)
      return { handedBack: true, triggerId }
    }

    this.deps.events.emit({ type: TICKET_UPDATED_EVENT, ticketId: options.ticketId, at: now })
    return { handedBack: false }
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
