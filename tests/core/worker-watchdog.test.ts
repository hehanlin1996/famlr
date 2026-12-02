import type { DomainEvent, Ticket } from '../../src/core/index.ts'
import { describe, expect, it } from 'vitest'
import { buildPolicyView, Engine, MemoryRepositories } from '../../src/core/index.ts'
import { logDomainEvent } from '../../src/daemon/helpers.ts'
import { noticeFromDomainEvent } from '../../src/daemon/notices.ts'
import { createMcpTools } from '../../src/mcp/tools.ts'
import { PolicyConfigSchema } from '../../src/store/index.ts'

const START = '2026-11-29T10:00:00.000Z'

function addSeconds(iso: string, seconds: number): string {
  return new Date(Date.parse(iso) + seconds * 1000).toISOString()
}

function createHarness(policyOverrides: Record<string, unknown> = {}, options: { withoutWatchdogPolicy?: boolean } = {}) {
  const clock = { now: START }
  const repo = new MemoryRepositories()
  const events: DomainEvent[] = []
  const started: string[] = []
  const resumed: Array<{ ticketId: string, assignmentId: string }> = []
  const delivered: Array<{ ticketId: string, inputIds: string[] }> = []
  const policy = PolicyConfigSchema.parse(policyOverrides)
  const view = buildPolicyView(policy, new Map())
  const viewWithoutWatchdog = { ...view, stallWatchdog: undefined }
  const engine = new Engine({
    repo,
    policy: options.withoutWatchdogPolicy === true ? viewWithoutWatchdog : view,
    assessor: { enqueue: () => {}, cancel: () => {}, isBusy: () => false },
    executor: {
      startTicket: (ticketId) => { started.push(ticketId) },
      deliverInputs: (ticketId, inputIds) => { delivered.push({ ticketId, inputIds }) },
      resumeTicket: (ticketId, assignmentId) => { resumed.push({ ticketId, assignmentId }) },
      stopTicket: () => {},
    },
    outbox: { enqueue: () => {} },
    events: (event) => { events.push(event) },
    now: () => clock.now,
    config: { evalWindowMs: 0 },
  })
  const ticket = engine.dispatchCreate({ title: 'Watchdog Ticket', scope: 'Do the work' })
  const get = (): Ticket => repo.tickets.get(ticket.id)!
  const startLatest = (): string => {
    const assignment = get().assignments.at(-1)!
    engine.assignmentStarted(ticket.id, assignment.id)
    return assignment.id
  }
  const advance = (seconds: number): void => {
    clock.now = addSeconds(clock.now, seconds)
  }
  return { clock, repo, events, started, resumed, delivered, engine, ticketId: ticket.id, get, startLatest, advance }
}

describe('e2e worker stall watchdog and self-scheduled wakeups', () => {
  it('nudges a stalled worker twice with a cooldown, then escalates once to main', () => {
    const h = createHarness()
    let assignmentId = h.startLatest()

    h.engine.turnEnded(h.ticketId, assignmentId)
    expect(h.get().stallNudges).toBe(1)
    expect(h.get().wakeup).toMatchObject({ reason: 'watchdog', at: addSeconds(START, 30) })
    expect(h.engine.fireDueWakeups()).toBe(0)

    h.advance(30)
    expect(h.engine.fireDueWakeups()).toBe(1)
    const nudgeInput = h.get().inputs.at(-1)!
    expect(nudgeInput.kind).toBe('system')
    expect(nudgeInput.text).toContain('[Famlr Watchdog]')
    expect(nudgeInput.text).toContain('famlr_complete')
    expect(nudgeInput.text).toContain('famlr_progress')
    expect(nudgeInput.text).toContain('nudge 1/2')
    expect(h.get().wakeup).toBeUndefined()
    expect(h.resumed).toHaveLength(1)

    assignmentId = h.startLatest()
    h.engine.turnEnded(h.ticketId, assignmentId)
    expect(h.get().stallNudges).toBe(2)
    h.advance(30)
    expect(h.engine.fireDueWakeups()).toBe(1)
    expect(h.get().inputs.at(-1)!.text).toContain('nudge 2/2')

    assignmentId = h.startLatest()
    h.engine.turnEnded(h.ticketId, assignmentId)
    const stalled = h.events.filter(event => event.type === 'ticket.stalled')
    expect(stalled).toEqual([{ type: 'ticket.stalled', ticketId: h.ticketId, nudges: 2, at: h.clock.now }])
    expect(h.get().stalledAt).toBe(h.clock.now)
    expect(h.get().wakeup).toBeUndefined()

    // Further stalls after escalation do not re-emit.
    h.repo.tickets.save({ ...h.get(), assignments: [...h.get().assignments, { id: 'asg-extra', state: 'running', createdAt: h.clock.now }] })
    h.engine.turnEnded(h.ticketId, 'asg-extra')
    expect(h.events.filter(event => event.type === 'ticket.stalled')).toHaveLength(1)

    // A main follow-up (non-system input) resets stall tracking.
    h.engine.dispatchFollowup({ ticketId: h.ticketId, text: 'Continue with step 3 and report ready.' })
    expect(h.get().stallNudges).toBeUndefined()
    expect(h.get().stalledAt).toBeUndefined()
  })

  it('does not treat attention or terminal reports as stalls and clears pending watchdog nudges on report', () => {
    const h = createHarness()
    let assignmentId = h.startLatest()
    h.engine.report(h.ticketId, { state: 'attention', summary: 'Need input', question: 'Which env?', at: h.clock.now })
    h.engine.turnEnded(h.ticketId, assignmentId)
    expect(h.get().stallNudges).toBeUndefined()
    expect(h.get().wakeup).toBeUndefined()

    h.engine.dispatchFollowup({ ticketId: h.ticketId, text: 'Use PPE.' })
    assignmentId = h.startLatest()
    h.engine.turnEnded(h.ticketId, assignmentId)
    expect(h.get().wakeup?.reason).toBe('watchdog')

    h.engine.report(h.ticketId, { state: 'progress', summary: 'Picked it back up', at: h.clock.now })
    expect(h.get().wakeup).toBeUndefined()
    expect(h.get().stallNudges).toBeUndefined()

    // turnEnded for an unknown or already-completed assignment is a no-op.
    h.engine.turnEnded(h.ticketId, 'asg-missing')
    h.engine.turnEnded(h.ticketId, assignmentId)
    expect(h.get().stallNudges).toBeUndefined()
  })

  it('wakes a worker at its self-scheduled waiting time and validates wakeAt', () => {
    const h = createHarness()
    const assignmentId = h.startLatest()

    expect(() => h.engine.report(h.ticketId, { state: 'progress', summary: 'x', wakeAt: addSeconds(START, 60), at: START }))
      .toThrow(/only valid with state "waiting"/)
    expect(() => h.engine.report(h.ticketId, { state: 'waiting', summary: 'x', wakeAt: 'not-a-date', at: START }))
      .toThrow(/Invalid wakeAt/)
    expect(() => h.engine.report(h.ticketId, { state: 'waiting', summary: 'x', wakeAt: addSeconds(START, 8 * 24 * 3600), at: START }))
      .toThrow(/within 7 days/)

    h.engine.report(h.ticketId, { state: 'waiting', summary: 'Re-check Argos logs', wakeAt: addSeconds(START, 25), at: START })
    expect(h.get().wakeup).toMatchObject({ reason: 'self', at: addSeconds(START, 25) })
    h.engine.turnEnded(h.ticketId, assignmentId)
    expect(h.get().stallNudges).toBeUndefined()

    h.advance(10)
    expect(h.engine.fireDueWakeups()).toBe(0)
    h.advance(15)
    expect(h.engine.fireDueWakeups()).toBe(1)
    const wakeInput = h.get().inputs.at(-1)!
    expect(wakeInput.kind).toBe('system')
    expect(wakeInput.text).toContain('[Famlr Wakeup]')
    expect(wakeInput.text).toContain('famlr_progress')
    expect(wakeInput.text).toContain('Re-check Argos logs')
    expect(h.resumed.at(-1)?.ticketId).toBe(h.ticketId)

    // Past wakeAt is clamped to now; self wakeups are delivered to a running assignment directly.
    h.startLatest()
    h.engine.report(h.ticketId, { state: 'waiting', summary: '', wakeAt: addSeconds(h.clock.now, -60), at: h.clock.now })
    expect(h.get().wakeup?.at).toBe(h.clock.now)
    const ticket = h.get()
    ticket.assignments.at(-1)!.state = 'running'
    h.repo.tickets.save(ticket)
    expect(h.engine.fireDueWakeups()).toBe(1)
    expect(h.delivered.at(-1)?.ticketId).toBe(h.ticketId)
    expect(h.get().inputs.at(-1)!.text).not.toContain('Your waiting note was')

    // Waiting without wakeAt clears any previously scheduled self wakeup.
    h.engine.report(h.ticketId, { state: 'waiting', summary: 'later', wakeAt: addSeconds(h.clock.now, 60), at: h.clock.now })
    h.engine.report(h.ticketId, { state: 'waiting', summary: 'external event', at: h.clock.now })
    expect(h.get().wakeup).toBeUndefined()
  })

  it('skips wakeups for running watchdog targets, delivery errors, and ended tickets', () => {
    const h = createHarness()
    const assignmentId = h.startLatest()
    h.engine.turnEnded(h.ticketId, assignmentId)
    h.advance(30)

    // Worker resumed on its own: the watchdog nudge is dropped without adding an input.
    const resumedTicket = h.get()
    resumedTicket.assignments.push({ id: 'asg-self-resumed', state: 'running', createdAt: h.clock.now })
    h.repo.tickets.save(resumedTicket)
    const inputCount = h.get().inputs.length
    expect(h.engine.fireDueWakeups()).toBe(1)
    expect(h.get().inputs).toHaveLength(inputCount)
    expect(h.get().wakeup).toBeUndefined()

    // Delivery errors block wakeups until retried.
    const blocked = h.get()
    blocked.wakeup = { at: h.clock.now, reason: 'self', note: 'n', scheduledAt: h.clock.now }
    blocked.delivery = { error: 'boom', at: h.clock.now }
    h.repo.tickets.save(blocked)
    expect(h.engine.fireDueWakeups()).toBe(0)

    // Ended tickets never wake up.
    const ended = h.get()
    ended.delivery = undefined
    ended.ended = { reason: 'ready', at: h.clock.now }
    h.repo.tickets.save(ended)
    expect(h.engine.fireDueWakeups()).toBe(0)
  })

  it('honors maxStallNudges=0 and falls back to defaults when policy omits the watchdog', () => {
    const immediate = createHarness({ maxStallNudges: 0 })
    immediate.engine.turnEnded(immediate.ticketId, immediate.startLatest())
    expect(immediate.events.some(event => event.type === 'ticket.stalled')).toBe(true)
    expect(immediate.get().wakeup).toBeUndefined()

    const defaults = createHarness({ stallNudgeDelayMs: 1000 }, { withoutWatchdogPolicy: true })
    defaults.engine.turnEnded(defaults.ticketId, defaults.startLatest())
    expect(defaults.get().wakeup?.at).toBe(addSeconds(START, 30))
  })

  it('formats [Worker Stalled] notices with updated orthogonal tool names and logs the event', async () => {
    const h = createHarness({ maxStallNudges: 0 })
    h.engine.turnEnded(h.ticketId, h.startLatest())
    const stalledEvent = h.events.find(event => event.type === 'ticket.stalled')!
    const store = { tickets: h.repo.tickets }
    const notice = noticeFromDomainEvent(stalledEvent, store)
    expect(notice?.text).toContain('[Worker Stalled]')
    expect(notice?.text).toContain('watchdog-ticket')
    expect(notice?.text).toContain('famlr_complete')
    expect(notice?.text).toContain('Last report state: none')
    expect(notice?.text).toContain('famlr_followup_ticket')
    expect(notice?.text).toContain('famlr_dispatch_ticket')

    const unknownNotice = noticeFromDomainEvent({ type: 'ticket.stalled', ticketId: 'ticket_gone', nudges: 2, at: START }, store)
    expect(unknownNotice?.text).toContain('ticket_gone')

    logDomainEvent(stalledEvent, () => PolicyConfigSchema.parse({}))

    const payloads: Array<Record<string, unknown>> = []
    const tools = createMcpTools({
      client: {
        rpc: async <T = unknown>(payload: Record<string, unknown>): Promise<T> => {
          await Promise.resolve()
          payloads.push(payload)
          return { id: 'ticket_w', wakeup: { reason: 'self', at: '2026-11-29T10:10:00.000Z' } } as T
        },
      },
      role: 'executor',
      ticketId: 'ticket_w',
    })
    const sleepTool = tools.find(tool => tool.name === 'famlr_progress' || tool.name === 'famlr_report')!
    expect(sleepTool).toBeDefined()
    const before = Date.now()
    const sleepInput = sleepTool.name === 'famlr_progress'
      ? { mode: 'sleep', summary: 'later', wakeInSec: 600 }
      : { state: 'waiting', summary: 'later', wakeInSec: 600 }
    const result = await sleepTool.handler(sleepInput) as Record<string, unknown>
    const sentWakeAt = Date.parse((payloads[0].report as { wakeAt: string }).wakeAt)
    expect(sentWakeAt).toBeGreaterThanOrEqual(before + 600_000)
    expect(sentWakeAt).toBeLessThanOrEqual(Date.now() + 600_000)
    expect(result.wakeAt).toBe('2026-11-29T10:10:00.000Z')
  })
})
