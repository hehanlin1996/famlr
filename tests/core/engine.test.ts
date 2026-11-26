import type { AcceptMode, ActorReference, Trigger } from '../../src/core/model.ts'
import type {
  AssessorPort,
  Candidate,
  DomainEvent,
  ExecutorPort,
  GateResult,
  OutboundMessage,
  OutboxPort,
  PolicyView,
} from '../../src/core/ports.ts'
import { describe, expect, it } from 'vitest'
import { Engine } from '../../src/core/engine.ts'
import { DomainError } from '../../src/core/errors.ts'
import { key, threadKey } from '../../src/core/ids.ts'
import { MemoryRepositories } from '../../src/core/memory-repo.ts'

function makeHarness(options?: {
  paused?: () => boolean
  sourceMode?: (source: string) => AcceptMode
  gate?: (trigger: Trigger) => GateResult
  evalWindowMs?: number
}) {
  const repo = new MemoryRepositories()
  let clockMs = Date.parse('2026-11-26T10:00:00.000Z')
  const now = () => new Date(clockMs).toISOString()
  const advance = (ms: number) => {
    clockMs += ms
  }

  const candidates: Candidate[] = []
  const cancelledEvals: string[] = []
  const started: Array<{ ticketId: string, assignmentId: string }> = []
  const delivered: Array<{ ticketId: string, inputIds: string[] }> = []
  const stopped: Array<{ ticketId: string, reason?: string }> = []
  const resumed: Array<{ ticketId: string, assignmentId: string }> = []
  const outboxMessages: OutboundMessage[] = []
  const withdrawn: string[] = []
  const events: DomainEvent[] = []

  const policy: PolicyView = {
    isPaused: options?.paused ?? (() => false),
    isOwner: (actor: ActorReference) => actor.id === 'owner',
    gate: options?.gate ?? (trigger => ({ allow: true, mode: trigger.mode ?? policy.sourceMode(trigger.source) })),
    sourceMode: options?.sourceMode ?? (() => 'auto'),
    maxConcurrentExecutors: () => 4,
  }

  const assessor: AssessorPort = {
    enqueue: (c) => {
      candidates.push(c)
    },
    cancel: (id) => {
      cancelledEvals.push(id)
    },
  }

  const executor: ExecutorPort = {
    startTicket: (ticketId, assignmentId) => {
      started.push({ ticketId, assignmentId })
    },
    deliverInputs: (ticketId, inputIds) => {
      delivered.push({ ticketId, inputIds })
    },
    stopTicket: (ticketId, reason) => {
      stopped.push({ ticketId, reason })
    },
    resumeTicket: (ticketId, assignmentId) => {
      resumed.push({ ticketId, assignmentId })
    },
  }

  const outbox: OutboxPort = {
    enqueue: (message) => {
      outboxMessages.push(message)
    },
    withdraw: (k) => {
      withdrawn.push(k)
    },
  }

  const engine = new Engine({
    repo,
    policy,
    assessor,
    executor,
    outbox,
    events: (event) => {
      events.push(event)
    },
    now,
    config: { evalWindowMs: options?.evalWindowMs ?? 5000 },
  })

  return {
    repo,
    engine,
    now,
    advance,
    candidates,
    cancelledEvals,
    started,
    delivered,
    stopped,
    resumed,
    outboxMessages,
    withdrawn,
    events,
  }
}

function makeTrigger(overrides: Partial<Trigger> & { id: string }): Trigger {
  return {
    source: 'feishu',
    threads: [{ source: 'feishu', id: 'chat:1' }],
    actor: { source: 'feishu', id: 'owner' },
    isOwner: true,
    strength: 'explicit',
    at: '2026-11-26T10:00:00.000Z',
    text: 'Please check this',
    channel: { source: 'feishu', thread: { source: 'feishu', id: 'chat:1' } },
    meta: {},
    ...overrides,
  }
}

describe('engine core state machine', () => {
  it('1. deduplicates repeated triggers, buffers concurrent arrivals into pending (at most 1 active Eval per Thread), and shifts deadlines across paused: true', () => {
    let isPaused = false
    const h = makeHarness({ paused: () => isPaused, evalWindowMs: 5000 })

    const tr1 = makeTrigger({ id: key('feishu', 'm1'), text: 'First' })
    const tr2 = makeTrigger({ id: key('feishu', 'm2'), text: 'Second', at: '2026-11-26T10:00:01.000Z' })

    expect(h.engine.receive(tr1)).toBe('stored')
    expect(h.engine.receive(tr1)).toBe('duplicate')
    expect(h.engine.receive(tr2)).toBe('stored')

    const th = h.repo.threads.get(threadKey({ source: 'feishu', id: 'chat:1' }))!
    expect(th.evaluating?.triggerIds).toEqual([tr1.id])
    expect(th.pending).toEqual([tr2.id])

    // Advance to deadline while paused=true: deadline shifts, candidate not enqueued
    isPaused = true
    h.advance(5000)
    h.engine.evaluateDue()
    expect(h.candidates).toHaveLength(0)

    const thPaused = h.repo.threads.get(threadKey({ source: 'feishu', id: 'chat:1' }))!
    expect(Date.parse(thPaused.evaluating!.deadlineAt)).toBeGreaterThan(Date.parse(h.now()))

    // Unpause, still before shifted deadline
    isPaused = false
    h.advance(1000)
    h.engine.evaluateDue()
    expect(h.candidates).toHaveLength(0)

    // Advance past shifted deadline
    h.advance(5000)
    h.engine.evaluateDue()
    expect(h.candidates).toHaveLength(1)
    expect(h.candidates[0].triggerIds).toEqual([tr1.id])
  })

  it('2. decide(direct_reply) queues an Outbox reply and settles the Eval without creating a Ticket', () => {
    const h = makeHarness({ evalWindowMs: 1000 })
    const tr = makeTrigger({ id: key('feishu', 'm_dr'), text: 'What time is it?' })
    h.engine.receive(tr)
    h.advance(1000)
    h.engine.evaluateDue()

    const decision = h.engine.decide(tr.id, { kind: 'direct_reply', text: 'It is 10:00.' })
    expect(decision.kind).toBe('direct_reply')
    expect(decision.ticketId).toBeUndefined()
    expect(h.repo.tickets.list()).toHaveLength(0)
    expect(h.outboxMessages).toHaveLength(1)
    expect(h.outboxMessages[0].kind).toBe('direct_reply')
    expect(h.outboxMessages[0].text).toBe('It is 10:00.')

    const th = h.repo.threads.get(threadKey({ source: 'feishu', id: 'chat:1' }))!
    expect(th.evaluating).toBeUndefined()
  })

  it('3. decide(accept) creates Ticket + Assignment + Subscription + Outbox ack; owner follow-up fans out directly and resumes completed ticket, while stopped or non-owner does not', () => {
    const h = makeHarness({ evalWindowMs: 1000 })
    const tr1 = makeTrigger({ id: key('feishu', 'm_acc'), text: 'Fix login bug' })
    h.engine.receive(tr1)
    h.advance(1000)
    h.engine.evaluateDue()

    const decision = h.engine.decide(tr1.id, {
      kind: 'accept',
      title: 'Fix login bug',
      scope: 'Fix OAuth callback',
      acknowledgement: 'On it!',
    })
    expect(decision.kind).toBe('accept')
    const ticketId = decision.ticketId!
    expect(ticketId).toBeDefined()
    expect(h.started).toHaveLength(1)
    expect(h.started[0].ticketId).toBe(ticketId)
    expect(h.outboxMessages).toHaveLength(1)
    expect(h.outboxMessages[0].kind).toBe('ack')

    // Complete the ticket via worker report(ready)
    const asgId = h.started[0].assignmentId
    h.engine.assignmentStarted(ticketId, asgId)
    h.engine.inputsRead(ticketId, h.repo.tickets.get(ticketId)!.inputs.map(index => index.id))
    const completed = h.engine.report(ticketId, { state: 'ready', summary: 'Fixed', at: h.now() })
    expect(completed.ended?.reason).toBe('ready')

    // Non-owner message on that thread must NEVER resume an ended ticket (goes to Eval)
    const trNonOwner = makeTrigger({
      id: key('feishu', 'm_other'),
      actor: { source: 'feishu', id: 'guest' },
      isOwner: false,
      text: 'Thanks!',
      at: '2026-11-26T10:01:00.000Z',
    })
    h.engine.receive(trNonOwner)
    expect(h.repo.tickets.get(ticketId)!.ended?.reason).toBe('ready')
    expect(h.resumed).toHaveLength(0)
    h.advance(1000)
    h.engine.evaluateDue()
    h.engine.decide(trNonOwner.id, { kind: 'ignore' })

    // Owner follow-up on that thread skips Eval and auto-resumes completed ticket
    const trOwnerFollowup = makeTrigger({
      id: key('feishu', 'm_follow'),
      isOwner: true,
      text: 'Also check logout',
      at: '2026-11-26T10:02:00.000Z',
    })
    h.engine.receive(trOwnerFollowup)
    const resumedTicket = h.repo.tickets.get(ticketId)!
    expect(resumedTicket.ended).toBeUndefined()
    expect(h.resumed).toHaveLength(1)
    expect(h.resumed[0].ticketId).toBe(ticketId)
    h.engine.assignmentStarted(ticketId, h.resumed[0].assignmentId)
    h.engine.inputsRead(ticketId, [resumedTicket.inputs.at(-1)!.id])

    // Owner stops the ticket; subsequent owner message must NOT resume a stopped ticket
    h.engine.stopTicket(ticketId, 'Done enough')
    expect(h.repo.tickets.get(ticketId)!.ended?.reason).toBe('stopped')
    expect(h.repo.tickets.get(ticketId)!.ended?.byOwner).toBe(true)

    const trAfterStop = makeTrigger({
      id: key('feishu', 'm_after_stop'),
      isOwner: true,
      text: 'New unrelated request',
      at: '2026-11-26T10:03:00.000Z',
    })
    h.engine.receive(trAfterStop)
    expect(h.repo.tickets.get(ticketId)!.ended?.reason).toBe('stopped')
    expect(h.resumed).toHaveLength(1) // still 1, not resumed again
    const th = h.repo.threads.get(threadKey({ source: 'feishu', id: 'chat:1' }))!
    expect(th.evaluating?.triggerIds).toEqual([trAfterStop.id])
  })

  it('4. handback returns out-of-scope owner follow-up to Eval, and attach back to that same ticketId throws DomainError(handedBackHere)', () => {
    const h = makeHarness({ evalWindowMs: 1000 })
    const tr1 = makeTrigger({ id: key('feishu', 'm_1'), text: 'Task A' })
    h.engine.receive(tr1)
    h.advance(1000)
    h.engine.evaluateDue()
    const ticketId = h.engine.decide(tr1.id, { kind: 'accept', title: 'Task A', scope: 'Scope A' }).ticketId!
    h.engine.assignmentStarted(ticketId, h.started[0].assignmentId)

    const tr2 = makeTrigger({ id: key('feishu', 'm_2'), text: 'Actually do Task B', at: '2026-11-26T10:01:00.000Z' })
    h.engine.receive(tr2)
    expect(h.delivered).toHaveLength(1)

    expect(h.engine.handback(ticketId, tr2.id, 'Out of scope')).toBe(true)
    const th = h.repo.threads.get(threadKey({ source: 'feishu', id: 'chat:1' }))!
    expect(th.evaluating?.triggerIds).toContain(tr2.id)

    expect(() => h.engine.attach(ticketId, tr2.id)).toThrow(DomainError)
    try {
      h.engine.attach(ticketId, tr2.id)
    }
    catch (error) {
      expect((error as DomainError).code).toBe('handedBackHere')
    }

    // Interrupting or ending the ticket must NOT re-queue or re-evaluate the handed-back trigger
    h.engine.inputsRead(ticketId, [h.repo.tickets.get(ticketId)!.inputs[0].id])
    h.engine.assignmentInterrupted(ticketId, h.started[0].assignmentId)
    expect(h.repo.tickets.get(ticketId)!.undelivered).toEqual([])
    h.engine.stopTicket(ticketId, 'Done')
    const thAfterStop = h.repo.threads.get(threadKey({ source: 'feishu', id: 'chat:1' }))!
    expect(thAfterStop.evaluating?.triggerIds).toEqual([tr2.id])
    expect(thAfterStop.pending).toEqual([])
  })

  it('5. observe mode intercepts decide(accept) as would_accept and reply(proactive) as would_reply without calling executor or outbox', () => {
    const h = makeHarness({ sourceMode: () => 'observe', evalWindowMs: 1000 })
    const tr = makeTrigger({ id: key('feishu', 'm_obs'), text: 'Observe this' })
    h.engine.receive(tr)
    h.advance(1000)
    h.engine.evaluateDue()

    const decision = h.engine.decide(tr.id, {
      kind: 'accept',
      title: 'Observed task',
      scope: 'Should not run',
      acknowledgement: 'Should not send',
    })
    expect(decision.kind).toBe('would_accept')
    expect(decision.ticketId).toBeUndefined()
    expect(h.started).toHaveLength(0)
    expect(h.outboxMessages).toHaveLength(0)

    const replyResult = h.engine.reply({
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'chat:1' } },
      purpose: 'proactive',
      text: 'Proactive update',
    })
    expect(replyResult.status).toBe('would_reply')
    expect(h.outboxMessages).toHaveLength(0)
  })

  it('6. assignmentInterrupted re-queues delivered-but-unread inputs while excluding read inputs; ending a ticket with unread owner follow-up returns it to Eval', () => {
    const h = makeHarness({ evalWindowMs: 1000 })
    const tr1 = makeTrigger({ id: key('feishu', 'm_init'), text: 'Initial' })
    h.engine.receive(tr1)
    h.advance(1000)
    h.engine.evaluateDue()
    const ticketId = h.engine.decide(tr1.id, { kind: 'accept', title: 'Initial', scope: 'Scope' }).ticketId!
    const asg1 = h.started[0].assignmentId
    h.engine.assignmentStarted(ticketId, asg1)

    // Initial input is delivered and read
    const initInputId = h.repo.tickets.get(ticketId)!.inputs[0].id
    h.engine.inputsDelivered(ticketId, asg1, [initInputId])
    h.engine.inputsRead(ticketId, [initInputId])

    // Follow-up input is delivered (deliveredAt set) but NOT read (readAt === undefined)
    const tr2 = makeTrigger({ id: key('feishu', 'm_unread'), text: 'Follow-up unread', at: '2026-11-26T10:01:00.000Z' })
    h.engine.receive(tr2)
    const followupInputId = h.repo.tickets.get(ticketId)!.inputs[1].id
    h.engine.inputsDelivered(ticketId, asg1, [followupInputId])
    expect(h.repo.tickets.get(ticketId)!.undelivered).toEqual([])

    // Interrupt assignment -> unread input re-queued into undelivered; read input stays out
    h.engine.assignmentInterrupted(ticketId, asg1)
    const afterInterrupt = h.repo.tickets.get(ticketId)!
    expect(afterInterrupt.undelivered).toEqual([followupInputId])
    expect(afterInterrupt.inputs[0].readAt).toBeDefined()
    expect(afterInterrupt.inputs[1].deliveredAt).toBeUndefined()
    expect(afterInterrupt.assignments).toHaveLength(2)
    expect(afterInterrupt.assignments[0].state).toBe('interrupted')
    expect(afterInterrupt.assignments[1].state).toBe('queued')

    // End the ticket while followupInputId is still unread -> returns tr2 to Eval
    h.engine.stopTicket(ticketId, 'Stopping now')
    const th = h.repo.threads.get(threadKey({ source: 'feishu', id: 'chat:1' }))!
    expect(th.evaluating?.triggerIds).toContain(tr2.id)

    // Interruption callback arriving after ticket ended must be a no-op
    const resumedCountBefore = h.resumed.length
    const assignmentsBefore = h.repo.tickets.get(ticketId)!.assignments.length
    h.engine.assignmentInterrupted(ticketId, afterInterrupt.assignments[1].id)
    expect(h.resumed).toHaveLength(resumedCountBefore)
    expect(h.repo.tickets.get(ticketId)!.assignments).toHaveLength(assignmentsBefore)
  })

  it('7. evaluateDue retries on timeout and settles as unavailable after max attempts, promoting pending', () => {
    const h = makeHarness({ evalWindowMs: 50 })
    const tr1 = makeTrigger({ id: key('feishu', 'm_to_1'), text: 'First' })
    const tr2 = makeTrigger({ id: key('feishu', 'm_to_2'), text: 'Second', at: '2026-11-26T10:00:00.010Z' })

    h.engine.receive(tr1)
    h.advance(50)
    h.engine.evaluateDue()
    expect(h.candidates).toHaveLength(1)

    // Enqueue second trigger while first eval is active -> goes to pending
    h.engine.receive(tr2)
    const tKey = threadKey({ source: 'feishu', id: 'chat:1' })
    expect(h.repo.threads.get(tKey)!.evaluating?.attempts).toBe(1)
    expect(h.repo.threads.get(tKey)!.pending).toEqual([tr2.id])

    // Advance past 30s evalTimeoutMs -> retries (attempts = 2)
    h.advance(30_000)
    h.engine.evaluateDue()
    expect(h.candidates).toHaveLength(2)
    expect(h.repo.threads.get(tKey)!.evaluating?.attempts).toBe(2)

    // Advance past another 30s -> settles as unavailable and promotes tr2
    h.advance(30_000)
    h.engine.evaluateDue()
    expect(h.cancelledEvals).toHaveLength(1)
    const th = h.repo.threads.get(tKey)!
    expect(th.evaluating?.triggerIds).toEqual([tr2.id])
    expect(th.pending).toEqual([])
    const decidedEvent = h.events.find(event => event.type === 'eval.decided')
    expect(decidedEvent?.type === 'eval.decided' ? decidedEvent.kind : undefined).toBe('unavailable')
    if (decidedEvent?.type === 'eval.decided') {
      const dec = h.repo.decisions.get(decidedEvent.decisionId)
      expect(dec?.kind).toBe('unavailable')
      expect(dec?.reasons).toEqual([{ code: 'timeout' }])
    }
  })

  it('8. ticket.attention.answeredAt is cleared on owner follow-up and worker progress/waiting/ready', () => {
    const h = makeHarness({ evalWindowMs: 50 })
    const tr1 = makeTrigger({ id: key('feishu', 'm_att_1'), text: 'Need help' })
    h.engine.receive(tr1)
    h.advance(50)
    h.engine.evaluateDue()
    const ticketId = h.engine.decide(tr1.id, { kind: 'accept', title: 'Help', scope: 'Help' }).ticketId!
    h.engine.assignmentStarted(ticketId, h.started[0].assignmentId)

    h.engine.report(ticketId, {
      state: 'attention',
      summary: 'Need confirmation',
      question: 'Proceed?',
      at: h.now(),
    })
    expect(h.repo.tickets.get(ticketId)!.attention?.answeredAt).toBeUndefined()

    // Owner follow-up marks attention answered
    const trOwner = makeTrigger({
      id: key('feishu', 'm_att_2'),
      isOwner: true,
      text: 'Yes proceed',
      at: '2026-11-26T10:01:00.000Z',
    })
    h.engine.receive(trOwner)
    expect(h.repo.tickets.get(ticketId)!.attention?.answeredAt).toBeDefined()
  })

  it('9. stops auto-requeueing after 3 consecutive interrupted assignments', () => {
    const h = makeHarness({ evalWindowMs: 50 })
    const tr = makeTrigger({ id: key('local', 'm_int_1'), text: 'Loop guard' })
    h.engine.receive(tr)
    h.advance(50)
    h.engine.evaluateDue()
    const ticketId = h.engine.decide(tr.id, { kind: 'accept', title: 'Loop guard', scope: 'Scope' }).ticketId!

    for (let index = 0; index < 3; index += 1) {
      const latest = h.repo.tickets.get(ticketId)!.assignments.at(-1)!
      h.engine.assignmentInterrupted(ticketId, latest.id)
    }

    const ticket = h.repo.tickets.get(ticketId)!
    expect(ticket.assignments).toHaveLength(3)
    expect(ticket.assignments.every(a => a.state === 'interrupted')).toBe(true)
    expect(ticket.delivery?.error).toContain('3 consecutive times')
  })
})
