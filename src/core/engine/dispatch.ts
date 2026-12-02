import type { TicketDeliveryModeValue } from '../../shared/constants.ts'
import type { Assignment, ChannelReference, Ticket, TicketInput } from '../domain/model.ts'
import type { PartDependencies } from './part.ts'
import type { Tickets } from './tickets.ts'
import { TicketDeliveryMode } from '../../shared/constants.ts'
import { isoTime, key } from '../../shared/ids.ts'
import { slugifyTitle } from '../../shared/slug.ts'
import { DomainError } from '../domain/errors.ts'
import { inheritAssignmentConfig, latestAssignment, runningAssignment } from '../domain/model.ts'

export interface DispatchCreateOptions {
  title: string
  scope: string
  slug?: string
  parentTicketId?: string
  goalId?: string
  driver?: string
  model?: string
  repo?: string
  deliveryMode?: TicketDeliveryModeValue
  silentWhenReady?: boolean
  channel?: ChannelReference
  autonomousHops?: number
}

export interface DispatchFollowupOptions {
  ticketId: string
  text: string
  driver?: string
  model?: string
  autonomousHops?: number
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' ? value : undefined
}

function resolveParentTicket(dependencies: PartDependencies, parentTicketId: string | undefined): Ticket | undefined {
  const id = nonEmpty(parentTicketId)
  if (id === undefined) {
    return undefined
  }
  const parent = dependencies.repo.tickets.get(id)
  if (!parent) {
    throw new DomainError('unknownTicket', `Unknown parent ticket: ${id}`)
  }
  return parent
}

function resolveDispatchChannels(channel: ChannelReference | undefined, parent: Ticket | undefined): ChannelReference[] {
  if (channel) {
    return [channel]
  }
  return parent ? [...parent.channels] : []
}

function resolveDispatchDeliveryMode(
  explicitMode: TicketDeliveryModeValue | undefined,
  goalId: string | undefined,
  parent: Ticket | undefined,
): TicketDeliveryModeValue {
  if (explicitMode !== undefined) {
    return explicitMode
  }
  return goalId !== undefined || parent !== undefined
    ? TicketDeliveryMode.MainReview
    : TicketDeliveryMode.EngineAuto
}

function buildDispatchOptionalFields(
  options: DispatchCreateOptions,
  goalId: string | undefined,
  parent: Ticket | undefined,
): Partial<Ticket> {
  const repo = nonEmpty(options.repo)
  return {
    ...(goalId !== undefined && { goalId }),
    ...(parent && { parentTicketId: parent.id }),
    ...(options.autonomousHops !== undefined && { autonomousHops: options.autonomousHops }),
    ...(repo !== undefined && { repo }),
    ...(options.silentWhenReady !== undefined && { silentWhenReady: options.silentWhenReady }),
  }
}

function buildInitialQueuedAssignment(
  assignmentId: string,
  options: Pick<DispatchCreateOptions, 'driver' | 'model'>,
  now: string,
): Assignment {
  const driver = nonEmpty(options.driver)
  const model = nonEmpty(options.model)
  return {
    id: assignmentId,
    state: 'queued',
    ...(driver !== undefined && { driver }),
    ...(model !== undefined && { model }),
    createdAt: now,
  }
}

function buildDispatchTicket(
  options: DispatchCreateOptions,
  parent: Ticket | undefined,
  now: string,
): { ticket: Ticket, assignmentId: string } {
  const ticketId = key('ticket', options.title, now)
  const triggerId = key('dispatch', ticketId, now)
  const assignmentId = key('asg', ticketId, '1', now)
  const inputId = key('input', ticketId, now)
  const goalId = nonEmpty(options.goalId) ?? parent?.goalId

  const ticket: Ticket = {
    id: ticketId,
    slug: nonEmpty(options.slug) ?? slugifyTitle(options.title),
    title: options.title,
    scope: options.scope,
    ...buildDispatchOptionalFields(options, goalId, parent),
    deliveryMode: resolveDispatchDeliveryMode(options.deliveryMode, goalId, parent),
    origin: { triggerId, triggerIds: [] },
    channels: resolveDispatchChannels(options.channel, parent),
    inputs: [{
      id: inputId,
      kind: 'note',
      text: options.scope,
      at: now,
      isOwner: false,
    }],
    undelivered: [inputId],
    assignments: [buildInitialQueuedAssignment(assignmentId, options, now)],
    createdAt: now,
    updatedAt: now,
  }
  return { ticket, assignmentId }
}

/**
 * Creates a standalone or child Ticket autonomously (without an inbound Trigger).
 */
export function dispatchCreateTicket(
  dependencies: PartDependencies,
  options: DispatchCreateOptions,
): Ticket {
  const parent = resolveParentTicket(dependencies, options.parentTicketId)
  const now = isoTime(dependencies.now())
  const { ticket, assignmentId } = buildDispatchTicket(options, parent, now)

  dependencies.repo.tickets.save(ticket)
  dependencies.events.emit({
    type: 'ticket.created',
    ticketId: ticket.id,
    slug: ticket.slug,
    driver: options.driver,
    model: options.model,
    at: now,
  })
  dependencies.executor.startTicket(ticket.id, assignmentId)
  return ticket
}

function reopenReadyTicket(existing: Ticket): void {
  if (existing.ended === undefined) {
    return
  }
  if (existing.ended.byOwner === true || existing.ended.reason === 'stopped') {
    throw new DomainError('ticketStopped', `Ticket ${existing.id} was stopped`)
  }
  if (existing.ended.reason !== 'ready') {
    throw new DomainError('ticketEnded', `Ticket ${existing.id} has ended`)
  }
  existing.ended = undefined
}

function ensureQueuedAssignment(
  dependencies: PartDependencies,
  ticket: Ticket,
  options: Pick<DispatchFollowupOptions, 'ticketId' | 'driver' | 'model'>,
): void {
  if (latestAssignment(ticket)?.state === 'queued') {
    return
  }
  const now = isoTime(dependencies.now())
  const inherited = inheritAssignmentConfig(latestAssignment(ticket))
  const driver = nonEmpty(options.driver)
  const model = nonEmpty(options.model)
  const assignment: Assignment = {
    id: key('asg', options.ticketId, String(ticket.assignments.length + 1), now),
    state: 'queued',
    ...inherited,
    ...(driver !== undefined && { driver }),
    ...(model !== undefined && { model }),
    createdAt: now,
  }
  ticket.assignments.push(assignment)
  ticket.updatedAt = now
  dependencies.repo.tickets.save(ticket)
  dependencies.executor.resumeTicket(options.ticketId, assignment.id)
}

export interface ResumeInputOptions {
  ticketId: string
  text: string
  kind: TicketInput['kind']
  inputId?: string
  driver?: string
  model?: string
}

/**
 * Adds a non-owner input to a live Ticket and either delivers it to the running worker or queues a resumed assignment.
 */
export function deliverOrResumeInput(
  dependencies: PartDependencies,
  tickets: Tickets,
  options: ResumeInputOptions,
): Ticket {
  const now = isoTime(dependencies.now())
  const { ticket: updated, input } = tickets.addInput(options.ticketId, {
    id: options.inputId ?? key('input', options.ticketId, now),
    kind: options.kind,
    text: options.text,
    at: now,
    isOwner: false,
  })

  if (runningAssignment(updated)) {
    dependencies.executor.deliverInputs(options.ticketId, [input.id])
    return tickets.require(options.ticketId)
  }

  ensureQueuedAssignment(dependencies, updated, options)
  return tickets.require(options.ticketId)
}

/**
 * Sends an autonomous follow-up instruction to an open or `ready`-ended Ticket.
 */
export function dispatchFollowupTicket(
  dependencies: PartDependencies,
  tickets: Tickets,
  options: DispatchFollowupOptions,
): Ticket {
  const existing = tickets.require(options.ticketId)
  reopenReadyTicket(existing)
  const now = isoTime(dependencies.now())
  if (options.autonomousHops !== undefined) {
    existing.autonomousHops = options.autonomousHops
  }
  existing.updatedAt = now
  dependencies.repo.tickets.save(existing)

  return deliverOrResumeInput(dependencies, tickets, {
    ticketId: options.ticketId,
    text: options.text,
    kind: 'note',
    driver: options.driver,
    model: options.model,
  })
}
