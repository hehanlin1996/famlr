import type { Assignment, Mandate, ThreadReference, Ticket, TicketEnded, TicketInput, Trigger } from './model.ts'
import type { PartDependencies } from './part.ts'
import type { Replies } from './replies.ts'
import { DomainError } from './errors.ts'
import { isoTime, key, threadKey } from './ids.ts'
import {
  inheritAssignmentConfig,
  isLiveTicket,
  latestAssignment,
  runningAssignment,
} from './model.ts'
import { enqueueForEval, getOrCreateThread, isHandedBackFromTicket } from './part.ts'

function extractGoalId(trigger: Trigger): string | undefined {
  return typeof trigger.meta.goalId === 'string' && trigger.meta.goalId !== ''
    ? trigger.meta.goalId
    : undefined
}

function trimDashes(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value[start] === '-') {
    start += 1
  }
  while (end > start && value[end - 1] === '-') {
    end -= 1
  }
  return value.slice(start, end)
}

function slugify(title: string): string {
  const normalized = title.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-')
  const slug = trimDashes(normalized).slice(0, 48)
  return slug || 'ticket'
}

function hasClosedMatchingFollows(ticket: Ticket, tKey: string, closedAt: string): boolean {
  if (!ticket.follows || ticket.follows.length === 0) {
    return false
  }
  let isChanged = false
  for (const follow of ticket.follows) {
    if (threadKey(follow.ref) !== tKey || follow.closed === true) {
      continue
    }
    follow.closed = true
    follow.closedAt = closedAt
    isChanged = true
  }
  return isChanged
}

/**
 * Owns Ticket lifecycle, thread subscriptions/follows, inputs, and ending/resumption invariants.
 */
export class Tickets {
  private readonly deps: PartDependencies
  private readonly replies: Replies

  constructor(dependencies: PartDependencies, replies: Replies) {
    this.deps = dependencies
    this.replies = replies
  }

  private isUnreadOwnerTriggerInput(input: TicketInput): boolean {
    if (!input.isOwner || input.kind !== 'trigger') {
      return false
    }
    return (input.readAt === undefined || input.readAt === '') && input.triggerId !== undefined && input.triggerId !== ''
  }

  private collectUnreadOwnerTriggers(ticket: Ticket, ticketId: string): string[] {
    const originSet = new Set(ticket.origin.triggerIds)
    const returnedTriggerIds: string[] = []
    const returnedInputIds = new Set<string>()
    for (const input of ticket.inputs) {
      if (!this.isUnreadOwnerTriggerInput(input)) {
        continue
      }
      const triggerId = input.triggerId!
      if (originSet.has(triggerId) || isHandedBackFromTicket(this.deps, ticketId, triggerId)) {
        continue
      }
      returnedTriggerIds.push(triggerId)
      returnedInputIds.add(input.id)
    }
    if (returnedInputIds.size > 0) {
      ticket.undelivered = ticket.undelivered.filter(id => !returnedInputIds.has(id))
    }
    return returnedTriggerIds
  }

  private collectTriggerInputs(ticketId: string, trigger: Trigger, triggerIds: string[]): TicketInput[] {
    const inputs: TicketInput[] = []
    for (const tid of triggerIds) {
      const t = this.deps.repo.triggers.get(tid) ?? (tid === trigger.id ? trigger : undefined)
      if (!t) {
        continue
      }
      inputs.push({
        id: key('input', ticketId, t.id),
        kind: 'trigger',
        triggerId: t.id,
        text: t.text,
        at: t.at,
        isOwner: t.isOwner,
      })
    }
    return inputs
  }

  require(ticketId: string): Ticket {
    const ticket = this.deps.repo.tickets.get(ticketId)
    if (!ticket) {
      throw new DomainError('unknownTicket', `Unknown ticket: ${ticketId}`)
    }
    return ticket
  }

  createFromTrigger(
    trigger: Trigger,
    triggerIds: string[],
    options: { title: string, scope: string, slug?: string, mandate?: Mandate, driver?: string, model?: string },
  ): Ticket {
    const now = isoTime(this.deps.now())
    const ticketId = key('ticket', trigger.id)
    const slug = options.slug ?? slugify(options.title)
    const goalId = extractGoalId(trigger)

    const allTriggerIds = triggerIds.length > 0 ? triggerIds : [trigger.id]
    const inputs = this.collectTriggerInputs(ticketId, trigger, allTriggerIds)

    const ticket: Ticket = {
      id: ticketId,
      slug,
      title: options.title,
      scope: options.scope,
      ...(goalId !== undefined && { goalId }),
      ...(options.mandate !== undefined && { mandate: options.mandate }),
      origin: {
        triggerId: trigger.id,
        triggerIds: allTriggerIds,
      },
      channels: trigger.channel ? [trigger.channel] : [],
      inputs,
      undelivered: inputs.map(index => index.id),
      assignments: [],
      createdAt: now,
      updatedAt: now,
    }

    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({
      type: 'ticket.created',
      ticketId,
      slug,
      ...(options.driver !== undefined && { driver: options.driver }),
      ...(options.model !== undefined && { model: options.model }),
      at: now,
    })

    for (const reference of trigger.threads) {
      this.bindThread(ticketId, reference, true)
    }

    return ticket
  }

  bindThread(ticketId: string, threadReference: ThreadReference, isOwn: boolean): Ticket {
    const ticket = this.require(ticketId)
    const now = isoTime(this.deps.now())
    const thread = getOrCreateThread(this.deps, threadReference, now)

    if (!thread.subscriptions.includes(ticketId)) {
      thread.subscriptions.push(ticketId)
    }

    if (isOwn) {
      if (thread.context) {
        thread.context = thread.context.filter(id => id !== ticketId)
      }
    }
    else {
      thread.context ??= []
      if (!thread.context.includes(ticketId)) {
        thread.context.push(ticketId)
      }
    }

    this.deps.repo.threads.save(thread)
    return ticket
  }

  threadClosed(threadReference: ThreadReference, _outcome: 'merged' | 'closed', at: string): void {
    const tKey = threadKey(threadReference)
    const closedAt = isoTime(at)

    for (const ticket of this.deps.repo.tickets.list()) {
      if (!hasClosedMatchingFollows(ticket, tKey, closedAt)) {
        continue
      }

      ticket.updatedAt = isoTime(this.deps.now())
      this.deps.repo.tickets.save(ticket)

      if (
        isLiveTicket(ticket)
        && latestAssignment(ticket)?.report?.state === 'ready'
        && (ticket.follows?.every(f => f.closed) ?? false)
      ) {
        this.endTicket(ticket.id, 'ready')
      }
    }
  }

  addInput(
    ticketId: string,
    input: Omit<TicketInput, 'id'> & { id?: string },
  ): { ticket: Ticket, input: TicketInput } {
    const ticket = this.require(ticketId)
    if (input.id !== undefined && input.id !== '') {
      const existing = ticket.inputs.find(index => index.id === input.id)
      if (existing) {
        return { ticket, input: existing }
      }
    }
    const now = isoTime(this.deps.now())
    const created: TicketInput = {
      ...input,
      id: input.id ?? key('input', ticketId, String(ticket.inputs.length + 1), now),
    }
    ticket.inputs.push(created)
    ticket.undelivered.push(created.id)
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: 'ticket.updated', ticketId, at: now })
    return { ticket, input: created }
  }

  markAttentionAnswered(ticketId: string, at?: string): Ticket {
    const ticket = this.require(ticketId)
    if (ticket.attention === undefined || (ticket.attention.answeredAt !== undefined && ticket.attention.answeredAt !== '')) {
      return ticket
    }
    const now = isoTime(at ?? this.deps.now())
    ticket.attention.answeredAt = now
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: 'ticket.updated', ticketId, at: now })
    return ticket
  }

  appendChannel(ticketId: string, trigger: Trigger): void {
    if (!trigger.channel)
      return
    const ticket = this.require(ticketId)
    const cKey = threadKey(trigger.channel.thread)
    const existing = ticket.channels.find(
      c => c.source === trigger.channel!.source && threadKey(c.thread) === cKey,
    )
    if (!existing) {
      ticket.channels.push(trigger.channel)
      ticket.updatedAt = isoTime(this.deps.now())
      this.deps.repo.tickets.save(ticket)
      return
    }
    if (trigger.human !== false && trigger.channel.replyTo !== undefined && trigger.channel.replyTo !== '') {
      existing.replyTo = trigger.channel.replyTo
      existing.meta = { ...existing.meta, reactToMessageId: trigger.channel.replyTo }
      ticket.updatedAt = isoTime(this.deps.now())
      this.deps.repo.tickets.save(ticket)
    }
  }

  note(ticketId: string, text: string): Ticket {
    const ticket = this.require(ticketId)
    if (!isLiveTicket(ticket)) {
      throw new DomainError('ticketEnded', `Ticket ${ticketId} has ended`)
    }
    const now = isoTime(this.deps.now())
    const { input } = this.addInput(ticketId, {
      kind: 'note',
      text,
      at: now,
      isOwner: true,
    })
    const answered = this.markAttentionAnswered(ticketId, now)

    if (runningAssignment(answered)) {
      this.deps.executor.deliverInputs(ticketId, [input.id])
    }
    return answered
  }

  requestStatus(ticketId: string): boolean {
    const ticket = this.require(ticketId)
    if (!isLiveTicket(ticket)) {
      return false
    }
    const now = isoTime(this.deps.now())
    const { ticket: updated, input } = this.addInput(ticketId, {
      kind: 'system',
      text: 'status_requested',
      at: now,
      isOwner: true,
    })
    if (runningAssignment(updated)) {
      this.deps.executor.deliverInputs(ticketId, [input.id])
      return true
    }
    return false
  }

  followForContext(ticketId: string, threadReference: ThreadReference): boolean {
    const ticket = this.require(ticketId)
    if (!isLiveTicket(ticket)) {
      return false
    }
    const now = isoTime(this.deps.now())
    const tKey = threadKey(threadReference)
    ticket.follows ??= []
    if (ticket.follows.every(f => threadKey(f.ref) !== tKey)) {
      ticket.follows.push({
        id: key('follow', ticketId, tKey),
        ref: threadReference,
        createdAt: now,
      })
      ticket.updatedAt = now
      this.deps.repo.tickets.save(ticket)
      this.deps.events.emit({ type: 'ticket.updated', ticketId, at: now })
    }
    this.bindThread(ticketId, threadReference, false)
    return true
  }

  markUnrelated(ticketId: string, tKey: string, _reason: string): void {
    const ticket = this.require(ticketId)
    const now = isoTime(this.deps.now())
    const thread = this.deps.repo.threads.get(tKey)
    if (thread) {
      thread.subscriptions = thread.subscriptions.filter(id => id !== ticketId)
      if (thread.context) {
        thread.context = thread.context.filter(id => id !== ticketId)
      }
      this.deps.repo.threads.save(thread)
    }
    if (ticket.follows) {
      ticket.follows = ticket.follows.filter(f => threadKey(f.ref) !== tKey)
    }
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: 'ticket.updated', ticketId, at: now })
  }

  unsubscribe(tKey: string): boolean {
    const thread = this.deps.repo.threads.get(tKey)
    if (!thread || thread.subscriptions.length === 0) {
      return false
    }
    thread.subscriptions = []
    thread.context = []
    this.deps.repo.threads.save(thread)
    return true
  }

  resumeFromFollowup(ticketId: string, trigger: Trigger): { ticket: Ticket, input: TicketInput, assignment: Assignment } {
    const ticket = this.require(ticketId)
    const now = isoTime(this.deps.now())
    ticket.ended = undefined
    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)

    const { input } = this.addInput(ticketId, {
      id: key('input', ticketId, trigger.id),
      kind: 'trigger',
      triggerId: trigger.id,
      text: trigger.text,
      at: trigger.at,
      isOwner: trigger.isOwner,
    })

    const latest = this.require(ticketId)
    const assignment: Assignment = {
      id: key('asg', ticketId, String(latest.assignments.length + 1), now),
      state: 'queued',
      ...inheritAssignmentConfig(latestAssignment(latest)),
      createdAt: now,
    }
    latest.assignments.push(assignment)
    latest.updatedAt = now
    this.deps.repo.tickets.save(latest)
    this.deps.events.emit({ type: 'ticket.updated', ticketId, at: now })

    return { ticket: latest, input, assignment }
  }

  endTicket(
    ticketId: string,
    reason: TicketEnded['reason'],
    isByOwner?: boolean,
  ): Ticket {
    const ticket = this.require(ticketId)
    if (ticket.ended) {
      return ticket
    }
    const now = isoTime(this.deps.now())
    ticket.ended = {
      reason,
      at: now,
      ...((isByOwner !== undefined) && { byOwner: isByOwner }),
    }

    for (const assignment of ticket.assignments) {
      if (assignment.state !== 'queued' && assignment.state !== 'running') {
        continue
      }
      assignment.state = reason === 'ready' ? 'completed' : 'cancelled'
      assignment.endedAt = now
    }

    // Return any unread owner follow-up triggers to Eval.
    const returnedTriggerIds = this.collectUnreadOwnerTriggers(ticket, ticketId)

    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: 'ticket.ended', ticketId, reason, at: now })

    for (const tid of returnedTriggerIds) {
      const trigger = this.deps.repo.triggers.get(tid)
      if (!trigger) {
        continue
      }
      const primaryReference = trigger.threads[0] ?? { source: trigger.source, id: trigger.id }
      enqueueForEval(this.deps, { reference: primaryReference, triggerId: trigger.id, at: now })
    }

    return ticket
  }

  /**
  Exposed for replies dependency check if needed.
   */
  getReplies(): Replies {
    return this.replies
  }
}
