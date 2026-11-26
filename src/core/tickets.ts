import { DomainError } from './errors.ts'
import { isoTime, key, threadKey } from './ids.ts'
import {
  latestAssignment,
  liveTicket,
  runningAssignment,
  type Assignment,
  type ThreadRef,
  type Ticket,
  type TicketEnded,
  type TicketInput,
  type Trigger,
} from './model.ts'
import { enqueueForEval, getOrCreateThread, isHandedBackFromTicket, type PartDeps } from './part.ts'
import type { Replies } from './replies.ts'

function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug || 'ticket'
}

/**
 * Owns Ticket lifecycle, thread subscriptions/follows, inputs, and ending/resumption invariants.
 */
export class Tickets {
  private readonly deps: PartDeps
  private readonly replies: Replies

  constructor(deps: PartDeps, replies: Replies) {
    this.deps = deps
    this.replies = replies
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
    opts: { title: string; scope: string; slug?: string },
  ): Ticket {
    const now = isoTime(this.deps.now())
    const ticketId = key('ticket', trigger.id)
    const slug = opts.slug ?? slugify(opts.title)

    const allTriggerIds = triggerIds.length > 0 ? triggerIds : [trigger.id]
    const inputs: TicketInput[] = []
    for (const tid of allTriggerIds) {
      const t = this.deps.repo.triggers.get(tid) ?? (tid === trigger.id ? trigger : undefined)
      if (!t) continue
      inputs.push({
        id: key('input', ticketId, t.id),
        kind: 'trigger',
        triggerId: t.id,
        text: t.text,
        at: t.at,
        isOwner: t.isOwner,
      })
    }

    const ticket: Ticket = {
      id: ticketId,
      slug,
      title: opts.title,
      scope: opts.scope,
      origin: {
        triggerId: trigger.id,
        triggerIds: allTriggerIds,
      },
      channels: trigger.channel ? [trigger.channel] : [],
      inputs,
      undelivered: inputs.map((i) => i.id),
      assignments: [],
      createdAt: now,
      updatedAt: now,
    }

    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: 'ticket.created', ticketId, slug, at: now })

    for (const ref of trigger.threads) {
      this.bindThread(ticketId, ref, true)
    }

    return ticket
  }

  bindThread(ticketId: string, threadRef: ThreadRef, own: boolean): Ticket {
    const ticket = this.require(ticketId)
    const now = isoTime(this.deps.now())
    const thread = getOrCreateThread(this.deps, threadRef, now)

    if (!thread.subscriptions.includes(ticketId)) {
      thread.subscriptions.push(ticketId)
    }

    if (own) {
      if (thread.context) {
        thread.context = thread.context.filter((id) => id !== ticketId)
      }
    } else {
      thread.context ??= []
      if (!thread.context.includes(ticketId)) {
        thread.context.push(ticketId)
      }
    }

    this.deps.repo.threads.save(thread)
    return ticket
  }

  threadClosed(threadRef: ThreadRef, _outcome: 'merged' | 'closed', at: string): void {
    const tKey = threadKey(threadRef)
    const closedAt = isoTime(at)

    for (const ticket of this.deps.repo.tickets.list()) {
      if (!ticket.follows || ticket.follows.length === 0) continue
      let changed = false
      for (const follow of ticket.follows) {
        if (threadKey(follow.ref) === tKey && !follow.closed) {
          follow.closed = true
          follow.closedAt = closedAt
          changed = true
        }
      }
      if (!changed) continue

      ticket.updatedAt = isoTime(this.deps.now())
      this.deps.repo.tickets.save(ticket)

      if (
        liveTicket(ticket) &&
        latestAssignment(ticket)?.report?.state === 'ready' &&
        ticket.follows.every((f) => f.closed)
      ) {
        this.endTicket(ticket.id, 'ready')
      }
    }
  }

  addInput(
    ticketId: string,
    input: Omit<TicketInput, 'id'> & { id?: string },
  ): { ticket: Ticket; input: TicketInput } {
    const ticket = this.require(ticketId)
    if (input.id) {
      const existing = ticket.inputs.find((i) => i.id === input.id)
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
    if (!ticket.attention || ticket.attention.answeredAt) {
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
    if (!trigger.channel) return
    const ticket = this.require(ticketId)
    const cKey = threadKey(trigger.channel.thread)
    const exists = ticket.channels.some(
      (c) => c.source === trigger.channel!.source && threadKey(c.thread) === cKey,
    )
    if (!exists) {
      ticket.channels.push(trigger.channel)
      ticket.updatedAt = isoTime(this.deps.now())
      this.deps.repo.tickets.save(ticket)
    }
  }

  note(ticketId: string, text: string): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) {
      throw new DomainError('ticketEnded', `Ticket ${ticketId} has ended`)
    }
    const now = isoTime(this.deps.now())
    const { ticket: updated, input } = this.addInput(ticketId, {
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
    if (!liveTicket(ticket)) {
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

  followForContext(ticketId: string, threadRef: ThreadRef): boolean {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) {
      return false
    }
    const now = isoTime(this.deps.now())
    const tKey = threadKey(threadRef)
    ticket.follows ??= []
    if (!ticket.follows.some((f) => threadKey(f.ref) === tKey)) {
      ticket.follows.push({
        id: key('follow', ticketId, tKey),
        ref: threadRef,
        createdAt: now,
      })
      ticket.updatedAt = now
      this.deps.repo.tickets.save(ticket)
      this.deps.events.emit({ type: 'ticket.updated', ticketId, at: now })
    }
    this.bindThread(ticketId, threadRef, false)
    return true
  }

  markUnrelated(ticketId: string, tKey: string, _reason: string): void {
    const ticket = this.require(ticketId)
    const now = isoTime(this.deps.now())
    const thread = this.deps.repo.threads.get(tKey)
    if (thread) {
      thread.subscriptions = thread.subscriptions.filter((id) => id !== ticketId)
      if (thread.context) {
        thread.context = thread.context.filter((id) => id !== ticketId)
      }
      this.deps.repo.threads.save(thread)
    }
    if (ticket.follows) {
      ticket.follows = ticket.follows.filter((f) => threadKey(f.ref) !== tKey)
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

  resumeFromFollowup(ticketId: string, trigger: Trigger): { ticket: Ticket; input: TicketInput; assignment: Assignment } {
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
    byOwner?: boolean,
  ): Ticket {
    const ticket = this.require(ticketId)
    if (ticket.ended) {
      return ticket
    }
    const now = isoTime(this.deps.now())
    ticket.ended = {
      reason,
      at: now,
      ...(byOwner !== undefined ? { byOwner } : {}),
    }

    for (const assignment of ticket.assignments) {
      if (assignment.state === 'queued' || assignment.state === 'running') {
        assignment.state = reason === 'ready' ? 'completed' : 'cancelled'
        assignment.endedAt = now
      }
    }

    // Return any unread owner follow-up triggers to Eval.
    const originSet = new Set(ticket.origin.triggerIds)
    const returnedTriggerIds: string[] = []
    const returnedInputIds = new Set<string>()
    for (const input of ticket.inputs) {
      if (
        input.kind === 'trigger' &&
        input.isOwner &&
        !input.readAt &&
        input.triggerId &&
        !originSet.has(input.triggerId) &&
        !isHandedBackFromTicket(this.deps, ticketId, input.triggerId)
      ) {
        returnedTriggerIds.push(input.triggerId)
        returnedInputIds.add(input.id)
      }
    }
    if (returnedInputIds.size > 0) {
      ticket.undelivered = ticket.undelivered.filter((id) => !returnedInputIds.has(id))
    }

    ticket.updatedAt = now
    this.deps.repo.tickets.save(ticket)
    this.deps.events.emit({ type: 'ticket.ended', ticketId, reason, at: now })

    for (const tid of returnedTriggerIds) {
      const trigger = this.deps.repo.triggers.get(tid)
      if (!trigger) continue
      const primaryRef = trigger.threads[0] ?? { source: trigger.source, id: trigger.id }
      enqueueForEval(this.deps, primaryRef, trigger.id, now)
    }

    return ticket
  }

  /** Exposed for replies dependency check if needed. */
  getReplies(): Replies {
    return this.replies
  }
}
