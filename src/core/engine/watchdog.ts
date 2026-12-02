import type { Assignment, Ticket, TicketInput, WorkerReport } from '../domain/model.ts'
import type { DomainEvent, StallWatchdogConfig } from '../domain/ports.ts'
import type { PartDependencies } from './part.ts'
import type { Tickets } from './tickets.ts'
import { isoTime, key } from '../../shared/ids.ts'
import { DomainError } from '../domain/errors.ts'
import { isLiveTicket, runningAssignment } from '../domain/model.ts'
import { deliverOrResumeInput } from './dispatch.ts'

export const DEFAULT_STALL_WATCHDOG: StallWatchdogConfig = { maxNudges: 2, nudgeDelayMs: 30_000 }
export const MAX_SELF_WAKE_DELAY_MS = 7 * 24 * 60 * 60 * 1000

function addMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString()
}

function resolveWatchdogConfig(dependencies: PartDependencies): StallWatchdogConfig {
  return dependencies.policy.stallWatchdog?.() ?? DEFAULT_STALL_WATCHDOG
}

function resolveSelfWakeAt(report: WorkerReport, now: string): string | undefined {
  if (report.wakeAt === undefined || report.wakeAt === '') {
    return undefined
  }
  if (report.state !== 'waiting') {
    throw new DomainError('invalidReport', 'wakeAt is only valid with state "waiting"')
  }
  const wakeMs = Date.parse(report.wakeAt)
  if (Number.isNaN(wakeMs)) {
    throw new DomainError('invalidReport', `Invalid wakeAt: ${report.wakeAt}`)
  }
  const nowMs = Date.parse(now)
  if (wakeMs - nowMs > MAX_SELF_WAKE_DELAY_MS) {
    throw new DomainError('invalidReport', 'wakeAt must be within 7 days')
  }
  return new Date(Math.max(wakeMs, nowMs)).toISOString()
}

function clearStallState(ticket: Ticket): void {
  ticket.stallNudges = undefined
  ticket.stalledAt = undefined
  if (ticket.wakeup?.reason === 'watchdog') {
    ticket.wakeup = undefined
  }
}

function buildSelfWakeNote(summary: string): string {
  const trimmed = summary.trim()
  return [
    '[Famlr Wakeup] The wakeup you scheduled via famlr_progress({ mode: "sleep", wakeInSec, summary }) is due. Resume the ticket now.',
    ...(trimmed === '' ? [] : [`Your waiting note was: ${trimmed}`]),
  ].join('\n')
}

function buildNudgeText(nudge: number, maxNudges: number): string {
  return [
    `[Famlr Watchdog] Your previous turn ended without calling famlr_complete or famlr_progress({ mode: "sleep" }) (nudge ${nudge}/${maxNudges}). Resume the ticket now.`,
    '- If you were waiting on something short (under 2 minutes), sleep inline inside a single shell command and finish in the same turn.',
    '- For longer waits, call famlr_progress({ mode: "sleep", wakeInSec: <seconds>, summary }) so Famlr wakes you up.',
    '- Close your turn with famlr_complete: outcome "ready" when done, "attention" with a question if you need the Owner, or "blocked" / "failed" if you cannot proceed.',
  ].join('\n')
}

/**
 * Validates a worker report's self-scheduled wakeup and resets stall tracking. Must run before persisting the report.
 */
export function applyReportWakeup(ticket: Ticket, report: WorkerReport, now: string): void {
  const wakeAt = resolveSelfWakeAt(report, now)
  clearStallState(ticket)
  if (report.state !== 'waiting') {
    return
  }
  ticket.wakeup = wakeAt === undefined
    ? undefined
    : { at: wakeAt, reason: 'self', note: buildSelfWakeNote(report.summary), scheduledAt: now }
}

/**
 * Resets stall tracking when a real (non-system) input such as an owner or main follow-up arrives.
 */
export function resetStallOnExternalInput(ticket: Ticket, input: Pick<TicketInput, 'kind'>): void {
  if (input.kind !== 'system') {
    clearStallState(ticket)
  }
}

/**
 * Returns true when a worker turn ended while its assignment was still running without awaiting the owner.
 */
export function isStalledTurn(ticket: Ticket, assignment: Assignment): boolean {
  return isLiveTicket(ticket) && assignment.state === 'running' && assignment.report?.state !== 'attention'
}

/**
 * Schedules a delayed watchdog nudge for a stalled turn, or returns a `ticket.stalled` escalation event once nudges are exhausted.
 */
export function recordStalledTurn(dependencies: PartDependencies, ticket: Ticket, now: string): DomainEvent | undefined {
  const { maxNudges, nudgeDelayMs } = resolveWatchdogConfig(dependencies)
  const nudges = ticket.stallNudges ?? 0
  if (nudges < maxNudges) {
    ticket.stallNudges = nudges + 1
    ticket.wakeup = {
      at: addMs(now, nudgeDelayMs),
      reason: 'watchdog',
      note: buildNudgeText(nudges + 1, maxNudges),
      scheduledAt: now,
    }
    return undefined
  }
  if (ticket.stalledAt !== undefined) {
    return undefined
  }
  ticket.stalledAt = now
  return { type: 'ticket.stalled', ticketId: ticket.id, nudges, at: now }
}

function isWakeupDue(ticket: Ticket, nowMs: number): boolean {
  if (ticket.wakeup === undefined || !isLiveTicket(ticket) || ticket.delivery !== undefined) {
    return false
  }
  return Date.parse(ticket.wakeup.at) <= nowMs
}

interface FireWakeupOptions {
  dependencies: PartDependencies
  tickets: Tickets
  ticket: Ticket
  now: string
}

function fireWakeup(options: FireWakeupOptions): void {
  const { dependencies, tickets, ticket, now } = options
  const wakeup = ticket.wakeup!
  ticket.wakeup = undefined
  ticket.updatedAt = now
  dependencies.repo.tickets.save(ticket)
  if (wakeup.reason === 'watchdog' && runningAssignment(ticket)) {
    return
  }
  deliverOrResumeInput(dependencies, tickets, {
    ticketId: ticket.id,
    text: wakeup.note,
    kind: 'system',
    inputId: key('input', ticket.id, 'wakeup', wakeup.scheduledAt),
  })
}

/**
 * Delivers every due self-scheduled or watchdog wakeup to its live Ticket. Returns the number of wakeups fired.
 */
export function fireDueWakeups(dependencies: PartDependencies, tickets: Tickets): number {
  const now = isoTime(dependencies.now())
  const nowMs = Date.parse(now)
  let fired = 0
  for (const ticket of dependencies.repo.tickets.list()) {
    if (!isWakeupDue(ticket, nowMs)) {
      continue
    }
    fireWakeup({ dependencies, tickets, ticket, now })
    fired += 1
  }
  return fired
}
