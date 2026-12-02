import type { Assignment, ChannelReference, OutboundAttachment, Ticket } from '../domain/model.ts'
import type { PartDependencies } from './part.ts'
import { isoTime, key } from '../../shared/ids.ts'
import { latestAssignment, runningAssignment } from '../domain/model.ts'

export type ReplyPurpose = 'direct_reply' | 'ack' | 'attention' | 'result' | 'proactive'

export interface ReplyRequest {
  ticketId?: string
  assignmentId?: string
  channel: ChannelReference
  purpose: ReplyPurpose
  text: string
  attachments?: OutboundAttachment[]
  card?: Record<string, unknown>
  idempotencyKey?: string
}

export type ReplyResult
  = | { status: 'enqueued', idempotencyKey: string }
    | { status: 'would_reply', idempotencyKey: string }
    | { status: 'already_delivered', idempotencyKey: string }

function isLaterIso(candidateIso: string, currentIso: string | undefined): boolean {
  if (currentIso === undefined) {
    return true
  }
  return Date.parse(candidateIso) > Date.parse(currentIso)
}

function latestExternalInputAt(ticket: Ticket): string | undefined {
  let latest: string | undefined
  for (const input of ticket.inputs) {
    const isExternal = input.kind === 'trigger' || input.kind === 'answer'
    if (isExternal && isLaterIso(input.at, latest)) {
      latest = input.at
    }
  }
  return latest
}

function resolveTargetAssignment(ticket: Ticket, assignmentId: string | undefined): Assignment | undefined {
  if (assignmentId !== undefined && assignmentId !== '') {
    return ticket.assignments.find(item => item.id === assignmentId)
  }
  return runningAssignment(ticket) ?? latestAssignment(ticket)
}

function isDeliveredAtOrAfterExternal(deliveredAt: string, latestExternalAt: string | undefined): boolean {
  if (latestExternalAt === undefined) {
    return true
  }
  return !isLaterIso(latestExternalAt, deliveredAt)
}

interface AssignmentResultLockCheck {
  deps: PartDependencies
  ticket: Ticket
  assignment: Assignment
  latestExternalAt: string | undefined
}

function isAssignmentResultAlreadyDelivered(options: AssignmentResultLockCheck): boolean {
  const { deps, ticket, assignment, latestExternalAt } = options
  if (latestAssignment(ticket)?.id !== assignment.id) {
    return assignment.resultDeliveredAt !== undefined
      || deps.outbox.hasAssignmentResult?.(ticket.id, assignment.id) === true
  }
  if (assignment.resultDeliveredAt !== undefined && isDeliveredAtOrAfterExternal(assignment.resultDeliveredAt, latestExternalAt)) {
    return true
  }
  return deps.outbox.hasAssignmentResult?.(ticket.id, assignment.id, latestExternalAt) === true
}

/**
 * Handles outbound reply enqueueing, single-result per-assignment lock, and observe-mode interception.
 */
export class Replies {
  private readonly deps: PartDependencies

  constructor(dependencies: PartDependencies) {
    this.deps = dependencies
  }

  private guardAndRecordResultDelivery(
    request: ReplyRequest,
    now: string,
  ): { isBlocked: true } | { isBlocked: false, assignmentId?: string } {
    if (request.purpose !== 'result' || request.ticketId === undefined || request.ticketId === '') {
      return { isBlocked: false, assignmentId: request.assignmentId }
    }

    const ticket = this.deps.repo.tickets.get(request.ticketId)
    if (!ticket) {
      return { isBlocked: false, assignmentId: request.assignmentId }
    }

    if (ticket.silentWhenReady === true) {
      return { isBlocked: true }
    }

    const assignment = resolveTargetAssignment(ticket, request.assignmentId)
    if (!assignment) {
      return { isBlocked: false, assignmentId: request.assignmentId }
    }

    const latestExternalAt = latestExternalInputAt(ticket)
    if (isAssignmentResultAlreadyDelivered({ deps: this.deps, ticket, assignment, latestExternalAt })) {
      return { isBlocked: true }
    }

    assignment.resultDeliveredAt = now
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    return { isBlocked: false, assignmentId: assignment.id }
  }

  send(request: ReplyRequest): ReplyResult {
    const now = isoTime(this.deps.now())
    const idempotencyKey
      = request.idempotencyKey
        ?? key(
          'reply',
          request.ticketId ?? 'none',
          request.purpose,
          request.channel.source,
          request.channel.thread.id,
          request.text,
          now,
        )

    if (request.purpose === 'proactive' && this.deps.policy.sourceMode(request.channel.source) === 'observe') {
      return { status: 'would_reply', idempotencyKey }
    }

    const deliveryCheck = this.guardAndRecordResultDelivery(request, now)
    if (deliveryCheck.isBlocked) {
      return { status: 'already_delivered', idempotencyKey }
    }

    const resolvedAssignmentId = deliveryCheck.assignmentId
    this.deps.outbox.enqueue({
      idempotencyKey,
      ticketId: request.ticketId,
      ...(resolvedAssignmentId !== undefined && resolvedAssignmentId !== '' && { assignmentId: resolvedAssignmentId }),
      channel: request.channel,
      kind: request.purpose,
      text: request.text,
      ...(request.attachments !== undefined && { attachments: request.attachments }),
      ...(request.card !== undefined && { card: request.card }),
      at: now,
    })

    this.deps.events.emit({
      type: 'reply.enqueued',
      idempotencyKey,
      ticketId: request.ticketId,
      kind: request.purpose,
      at: now,
    })

    return { status: 'enqueued', idempotencyKey }
  }
}
