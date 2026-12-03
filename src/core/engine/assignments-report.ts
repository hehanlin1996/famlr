import type { Assignment, ThreadReference, Ticket, WorkerReport } from '../domain/model.ts'
import type { DomainEvent } from '../domain/ports.ts'
import type { PartDependencies } from './part.ts'
import type { Replies } from './replies.ts'
import {
  GoalStatusValue,
  TicketDeliveryMode,
  TicketWorkerState,
} from '../../shared/constants.ts'
import { key, threadKey } from '../../shared/ids.ts'
import { resolveTicketDeliveryMode } from '../domain/model.ts'

interface RecordGoalFailureOptions {
  dependencies: PartDependencies
  goal: NonNullable<ReturnType<NonNullable<PartDependencies['repo']['goals']>['get']>>
  ticketId: string
  now: string
}

function recordGoalFailure(options: RecordGoalFailureOptions): void {
  const { dependencies, goal, ticketId, now } = options
  const nextFailures = goal.consecutiveFailures + 1
  const shouldAutoPause = nextFailures >= 3 && goal.status === GoalStatusValue.Active
  dependencies.repo.goals!.update({
    ...goal,
    consecutiveFailures: nextFailures,
    ...(shouldAutoPause && { status: GoalStatusValue.Paused }),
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

export interface UpdateGoalFailureStateOptions {
  dependencies: PartDependencies
  ticket: Ticket
  report: WorkerReport
  now: string
}

export function updateGoalFailureState(options: UpdateGoalFailureStateOptions): void {
  const { dependencies, ticket, report, now } = options
  if (ticket.goalId === undefined || ticket.goalId === '' || !dependencies.repo.goals) {
    return
  }
  const goal = dependencies.repo.goals.get(ticket.goalId)
  if (!goal) {
    return
  }
  if (report.state === TicketWorkerState.Failed) {
    recordGoalFailure({ dependencies, goal, ticketId: ticket.id, now })
    return
  }
  if (report.state === TicketWorkerState.Ready && goal.consecutiveFailures > 0) {
    dependencies.repo.goals.update({ ...goal, consecutiveFailures: 0, updatedAt: now })
  }
}

export interface BuildReportedEventOptions {
  ticketId: string
  assignmentId: string
  report: WorkerReport
  isAutoDelivered: boolean
  now: string
}

export function buildReportedEvent(
  options: BuildReportedEventOptions,
): Extract<DomainEvent, { type: 'assignment.reported' }> {
  const { ticketId, assignmentId, report, isAutoDelivered, now } = options
  return {
    type: 'assignment.reported',
    ticketId,
    assignmentId,
    state: report.state,
    autoDelivered: isAutoDelivered,
    ...(report.silent === true && { silent: true }),
    ...(report.notify === true && { notify: true }),
    ...(report.requestTicket !== undefined && { requestTicket: report.requestTicket }),
    at: now,
  }
}

function hasReportMedia(report: WorkerReport): boolean {
  return (report.attachments?.length ?? 0) > 0 || report.card !== undefined
}

function buildReplyMediaFields(
  report: WorkerReport,
): Pick<WorkerReport, 'attachments' | 'card'> {
  return {
    ...(report.attachments !== undefined && { attachments: report.attachments }),
    ...(report.card !== undefined && { card: report.card }),
  }
}

export interface AutoDeliverReportOptions {
  replies: Replies
  ticket: Ticket
  assignment: Assignment
  report: WorkerReport
  reportAt: string
}

function deliverAutoReady(options: AutoDeliverReportOptions): void {
  const { replies, ticket, assignment, report } = options
  if (ticket.silentWhenReady === true || report.silent === true || ticket.channels.length === 0) {
    return
  }
  if (report.summary.trim() === '' && !hasReportMedia(report)) {
    return
  }
  replies.send({
    ticketId: ticket.id,
    assignmentId: assignment.id,
    channel: ticket.channels[0],
    purpose: 'result',
    text: report.summary,
    ...buildReplyMediaFields(report),
    idempotencyKey: key('auto_result', ticket.id, assignment.id),
  })
}

function deliverAutoAttention(options: AutoDeliverReportOptions): void {
  const { replies, ticket, assignment, report, reportAt } = options
  if (report.silent === true || ticket.channels.length === 0) {
    return
  }
  const questionText = (report.question ?? report.summary).trim()
  if (questionText === '' && !hasReportMedia(report)) {
    return
  }
  replies.send({
    ticketId: ticket.id,
    assignmentId: assignment.id,
    channel: ticket.channels[0],
    purpose: 'attention',
    text: questionText,
    ...buildReplyMediaFields(report),
    idempotencyKey: key('auto_attention', ticket.id, assignment.id, reportAt),
  })
}

export function didAutoDeliverReport(options: AutoDeliverReportOptions): boolean {
  const { ticket, report } = options
  if (resolveTicketDeliveryMode(ticket) !== TicketDeliveryMode.EngineAuto) {
    return false
  }
  if (report.state === TicketWorkerState.Ready) {
    deliverAutoReady(options)
    return true
  }
  if (report.state === TicketWorkerState.Attention) {
    deliverAutoAttention(options)
    return true
  }
  return report.state === TicketWorkerState.Dropped
}

export interface SendProgressNotifyOptions {
  replies: Replies
  ticket: Ticket
  assignmentId: string
  report: WorkerReport
  now: string
}

export function sendProgressNotifyIfEnabled(options: SendProgressNotifyOptions): void {
  const { replies, ticket, assignmentId, report, now } = options
  const isNonTerminal = report.state === TicketWorkerState.Progress || report.state === TicketWorkerState.Waiting
  if (!isNonTerminal || report.notify !== true || report.silent === true || ticket.channels.length === 0) {
    return
  }
  const text = report.summary.trim()
  if (text === '') {
    return
  }
  replies.send({
    ticketId: ticket.id,
    assignmentId,
    channel: ticket.channels[0],
    purpose: 'proactive',
    text,
    idempotencyKey: key('progress_notify', ticket.id, assignmentId, now),
  })
}

export function resolveTriggerPrimaryThreadKey(
  dependencies: PartDependencies,
  triggerId: string,
): string | undefined {
  const trigger = dependencies.repo.triggers.get(triggerId)
  if (!trigger) {
    return undefined
  }
  const primaryReference: ThreadReference | undefined = trigger.threads.at(0) ?? trigger.channel?.thread
  return primaryReference === undefined ? undefined : threadKey(primaryReference)
}

export function isTicketSubscribedToThreadKey(
  dependencies: PartDependencies,
  ticket: Ticket,
  resolvedThreadKey: string,
): boolean {
  const thread = dependencies.repo.threads.get(resolvedThreadKey)
  if (thread?.subscriptions.includes(ticket.id) === true) {
    return true
  }
  return ticket.follows?.some(follow => threadKey(follow.ref) === resolvedThreadKey) ?? false
}
