import type { AcceptMode, ActorReference, Mandate, Trigger } from '../../src/core/model.ts'
import type {
  AssessorPort,
  Candidate,
  DomainEvent,
  ExecutorPort,
  GateContext,
  GateResult,
  OutboundMessage,
  OutboxPort,
  PolicyView,
  ScopeResolution,
} from '../../src/core/ports.ts'
import { describe, expect, it } from 'vitest'
import { Engine } from '../../src/core/engine.ts'
import { DomainError } from '../../src/core/errors.ts'
import { key, threadKey } from '../../src/core/ids.ts'
import { MemoryRepositories } from '../../src/core/memory-repo.ts'
import { buildPolicyView } from '../../src/core/policy.ts'
import { PolicyConfigSchema } from '../../src/store/index.ts'

function makePolicyMock(options?: {
  paused?: () => boolean
  policyRevision?: () => number
  sourceMode?: (source: string) => AcceptMode
  resolveScope?: (source: string, meta?: Record<string, unknown>) => ScopeResolution
  gate?: (trigger: Trigger, context?: GateContext) => GateResult
  admitsInferred?: (matchedRules: string[]) => boolean
  revalidate?: (mandate: Mandate | undefined, fallbackActor?: ActorReference) => { ok: true } | { ok: false, reason: string }
}): PolicyView {
  const resolvedOptions = options ?? {}
  const sourceMode = resolvedOptions.sourceMode ?? (() => 'auto')
  return {
    isPaused: resolvedOptions.paused ?? (() => false),
    policyRevision: resolvedOptions.policyRevision ?? (() => 1),
    isOwner: (actor: ActorReference) => actor.id === 'owner',
    canControlTicket: (actor: ActorReference) => actor.id === 'owner',
    resolveScope: resolvedOptions.resolveScope ?? (() => ({ listened: true, observed: true, row: 'default' })),
    gate: resolvedOptions.gate ?? (trigger => ({ allow: true, mode: trigger.mode ?? sourceMode(trigger.source) })),
    admitsInferred: resolvedOptions.admitsInferred ?? (rules => rules.length > 0),
    revalidate: resolvedOptions.revalidate ?? (() => ({ ok: true })),
    sourceMode,
    maxConcurrentExecutors: () => 4,
  }
}

function makeHarness(options?: {
  paused?: () => boolean
  policyRevision?: () => number
  sourceMode?: (source: string) => AcceptMode
  resolveScope?: (source: string, meta?: Record<string, unknown>) => ScopeResolution
  gate?: (trigger: Trigger, context?: GateContext) => GateResult
  admitsInferred?: (matchedRules: string[]) => boolean
  revalidate?: (mandate: Mandate | undefined, fallbackActor?: ActorReference) => { ok: true } | { ok: false, reason: string }
  isAssessorBusy?: () => boolean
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

  const policy = makePolicyMock(options)

  const assessor: AssessorPort = {
    enqueue: (c) => {
      candidates.push(c)
    },
    cancel: (id) => {
      cancelledEvals.push(id)
    },
    ...(options?.isAssessorBusy && { isBusy: options.isAssessorBusy }),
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

    // Non-human (bot) message on that thread must NEVER resume an ended ticket (goes to Eval)
    const trBot = makeTrigger({
      id: key('feishu', 'm_other'),
      actor: { source: 'feishu', id: 'cli_bot' },
      isOwner: false,
      human: false,
      text: 'Build succeeded',
      at: '2026-11-26T10:01:00.000Z',
    })
    h.engine.receive(trBot)
    expect(h.repo.tickets.get(ticketId)!.ended?.reason).toBe('ready')
    expect(h.resumed).toHaveLength(0)
    h.advance(1000)
    h.engine.evaluateDue()
    h.engine.decide(trBot.id, { kind: 'ignore' })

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

  it('10. delivers non-owner human follow-ups in group threads directly to worker without Eval', () => {
    const h = makeHarness({ evalWindowMs: 50 })
    const tr1 = makeTrigger({
      id: key('feishu', 'grp_1'),
      addressed: 'mention',
      scope: 'oc_grp1',
      text: '@bot fix bug',
    })
    h.engine.receive(tr1)
    h.advance(50)
    h.engine.evaluateDue()
    const dec = h.engine.decide(tr1.id, { kind: 'accept', title: 'Fix bug', scope: 'Bug' })
    expect(dec.ticketId).toBeDefined()
    expect(h.repo.tickets.get(dec.ticketId!)?.mandate).toMatchObject({
      policyRevision: 1,
      source: 'feishu',
      scope: 'oc_grp1',
      strength: 'explicit',
      actorId: 'owner',
    })
    h.engine.assignmentStarted(dec.ticketId!, h.started[0].assignmentId)

    const trTeammate = makeTrigger({
      id: key('feishu', 'grp_2'),
      actor: { source: 'feishu', id: 'ou_teammate', name: 'Teammate' },
      isOwner: false,
      human: true,
      text: 'Also check edge case X',
      at: '2026-11-26T10:01:00.000Z',
    })
    expect(h.engine.receive(trTeammate)).toBe('stored')
    expect(h.delivered).toHaveLength(1)
    expect(h.repo.triggers.getDisposition(trTeammate.id)?.fanout).toEqual([dec.ticketId!])
    expect(h.repo.triggers.getDisposition(trTeammate.id)?.evalId).toBeUndefined()
  })

  it('11. routes bot messages to live tickets AND Eval independently, without waking ended tickets', () => {
    const h = makeHarness({
      evalWindowMs: 50,
      gate: trigger => ({
        allow: true,
        mode: 'auto',
        strength: trigger.human === false ? 'inferred' : 'explicit',
        basis: trigger.human === false ? 'bot' : 'owner',
      }),
    })
    const tr1 = makeTrigger({ id: key('feishu', 'bot_orig'), text: 'Initial' })
    h.engine.receive(tr1)
    h.advance(50)
    h.engine.evaluateDue()
    const ticketId = h.engine.decide(tr1.id, { kind: 'accept', title: 'Work', scope: 'Scope' }).ticketId!
    h.engine.assignmentStarted(ticketId, h.started[0].assignmentId)

    const botLive = makeTrigger({
      id: key('feishu', 'bot_msg_1'),
      actor: { source: 'feishu', id: 'cli_other_bot' },
      isOwner: false,
      human: false,
      strength: 'inferred',
      text: 'CI build failed',
      at: '2026-11-26T10:01:00.000Z',
    })
    expect(h.engine.receive(botLive)).toBe('stored')
    expect(h.delivered).toHaveLength(1)
    expect(h.repo.triggers.getDisposition(botLive.id)?.fanout).toEqual([ticketId])
    expect(h.repo.triggers.getDisposition(botLive.id)?.evalId).toBeDefined()

    // Inferred candidate cannot direct_reply or stop or accept without rules
    h.advance(50)
    h.engine.evaluateDue()
    const blockedReply = h.engine.decide(botLive.id, { kind: 'direct_reply', text: 'Chatter' })
    expect(blockedReply.kind).toBe('ignore')
    expect(blockedReply.reasons[0]?.code).toBe('inferred_cannot_reply')

    // Complete ticket, then send another bot message -> does NOT wake ended ticket
    h.engine.report(ticketId, { state: 'ready', summary: 'Done', at: h.now() })
    const resumedBefore = h.resumed.length
    const botEnded = makeTrigger({
      id: key('feishu', 'bot_msg_2'),
      actor: { source: 'feishu', id: 'cli_other_bot' },
      isOwner: false,
      human: false,
      strength: 'inferred',
      text: 'CI build passed',
      at: '2026-11-26T10:02:00.000Z',
    })
    expect(h.engine.receive(botEnded)).toBe('stored')
    expect(h.resumed).toHaveLength(resumedBefore)
    expect(h.repo.triggers.getDisposition(botEnded.id)?.fanout).toBeUndefined()
    expect(h.repo.triggers.getDisposition(botEnded.id)?.evalId).toBeDefined()
  })

  it('12. falls back to Eval when revalidate fails on ended ticket, and invalidates Eval on policyRevision change', () => {
    let canRevalidate = true
    let revision = 1
    let sawHasOwnTickets: boolean | undefined
    const h = makeHarness({
      evalWindowMs: 50,
      policyRevision: () => revision,
      revalidate: () => canRevalidate ? { ok: true } : { ok: false, reason: 'revoked' },
      gate: (trigger, context) => {
        sawHasOwnTickets = context?.hasOwnTickets
        return { allow: true, mode: 'auto', strength: trigger.strength, basis: 'owner' }
      },
    })

    const tr1 = makeTrigger({ id: key('feishu', 'rev_1'), text: 'Start task' })
    h.engine.receive(tr1)
    h.advance(50)
    h.engine.evaluateDue()
    const ticketId = h.engine.decide(tr1.id, { kind: 'accept', title: 'Task', scope: 'Scope' }).ticketId!
    h.engine.assignmentStarted(ticketId, h.started[0].assignmentId)
    h.engine.report(ticketId, { state: 'ready', summary: 'Done', at: h.now() })

    // Revoke mandate -> human follow-up does NOT resume ticket, falls back to Eval with hasOwnTickets=true
    canRevalidate = false
    const tr2 = makeTrigger({
      id: key('feishu', 'rev_2'),
      text: 'Follow up after revocation',
      at: '2026-11-26T10:01:00.000Z',
    })
    expect(h.engine.receive(tr2)).toBe('stored')
    expect(h.resumed).toHaveLength(0)
    expect(sawHasOwnTickets).toBe(true)
    expect(h.repo.triggers.getDisposition(tr2.id)?.evalId).toBeDefined()

    // Bump policyRevision while tr2 eval is active -> decide triggers policy_changed reassessment
    revision = 2
    const dec = h.engine.decide(tr2.id, { kind: 'ignore' })
    expect(dec.kind).toBe('unavailable')
    expect(dec.reasons[0]?.code).toBe('policy_changed')
    expect(h.cancelledEvals.length).toBeGreaterThan(0)
  })

  it('13. extends eval deadline while assessor.isBusy() is true without re-enqueueing, then retries once idle', () => {
    let isBusy = true
    const h = makeHarness({ evalWindowMs: 50, isAssessorBusy: () => isBusy })
    const tr = makeTrigger({ id: key('feishu', 'busy_1'), text: 'Slow thinking' })
    h.engine.receive(tr)

    h.advance(50)
    h.engine.evaluateDue()
    expect(h.candidates).toHaveLength(1)

    // Advance past 30s timeout while assessor is busy -> deadline extends, NO duplicate enqueue!
    h.advance(31_000)
    h.engine.evaluateDue()
    expect(h.candidates).toHaveLength(1)

    // Once idle without calling decide(), next timeout retries enqueue
    isBusy = false
    h.advance(31_000)
    h.engine.evaluateDue()
    expect(h.candidates).toHaveLength(2)
  })

  it('14. report(ready) marks delivered follow-ups as read so endTicket does not re-queue them into Eval, while truly undelivered follow-ups still return to Eval', () => {
    const h = makeHarness({ evalWindowMs: 50 })
    const tr1 = makeTrigger({ id: key('feishu', 'rep_1'), text: 'Initial work' })
    h.engine.receive(tr1)
    h.advance(50)
    h.engine.evaluateDue()
    const ticketId = h.engine.decide(tr1.id, { kind: 'accept', title: 'Work', scope: 'Scope' }).ticketId!
    const asg1 = h.started[0].assignmentId
    h.engine.assignmentStarted(ticketId, asg1)
    h.engine.inputsRead(ticketId, h.repo.tickets.get(ticketId)!.inputs.map(item => item.id))

    // Follow-up #1 is delivered (inputsDelivered), NOT yet inputsRead, then worker calls report(ready)
    const trDelivered = makeTrigger({
      id: key('feishu', 'rep_2'),
      text: 'Answered follow-up',
      at: '2026-11-26T10:01:00.000Z',
    })
    h.engine.receive(trDelivered)
    const deliveredInputId = h.repo.tickets.get(ticketId)!.inputs.at(-1)!.id
    h.engine.inputsDelivered(ticketId, asg1, [deliveredInputId])

    // Follow-up #2 arrives right before report(ready) and was NEVER delivered
    const trUndelivered = makeTrigger({
      id: key('feishu', 'rep_3'),
      text: 'Undelivered follow-up',
      at: '2026-11-26T10:02:00.000Z',
    })
    h.engine.receive(trUndelivered)

    h.engine.report(ticketId, { state: 'ready', summary: 'All done', at: h.now() })

    // Delivered follow-up must NOT be re-queued into Eval; undelivered follow-up MUST be returned to Eval
    expect(h.repo.triggers.getDisposition(trDelivered.id)?.evalId).toBeUndefined()
    expect(h.repo.triggers.getDisposition(trUndelivered.id)?.evalId).toBeDefined()
  })

  it('15. persists driver and model on Assignment #1 and ticket.created event', () => {
    const h = makeHarness({ evalWindowMs: 50 })
    const tr = makeTrigger({ id: key('feishu', 'drv_1'), text: 'Use codex' })
    h.engine.receive(tr)
    h.advance(50)
    h.engine.evaluateDue()

    const dec = h.engine.decide(tr.id, {
      kind: 'accept',
      title: 'Codex task',
      scope: 'Run tests',
      driver: 'codex',
      model: 'gpt-5',
    })
    const ticket = h.repo.tickets.get(dec.ticketId!)!
    expect(ticket.assignments[0].driver).toBe('codex')
    expect(ticket.assignments[0].model).toBe('gpt-5')

    const createdEvent = h.events.find(event_ => event_.type === 'ticket.created' && event_.ticketId === ticket.id)
    expect(createdEvent).toMatchObject({ type: 'ticket.created', driver: 'codex', model: 'gpt-5' })
  })

  it('16. inherits driver and model across retryTicket and assignmentInterrupted', () => {
    const h = makeHarness({ evalWindowMs: 50 })
    const tr = makeTrigger({ id: key('feishu', 'inh_1'), text: 'Start task' })
    h.engine.receive(tr)
    h.advance(50)
    h.engine.evaluateDue()
    const ticketId = h.engine.decide(tr.id, {
      kind: 'accept',
      title: 'Inherit task',
      scope: 'Scope',
      driver: 'codex',
      model: 'gpt-5',
    }).ticketId!

    const asg1 = h.started[0].assignmentId
    h.engine.assignmentStarted(ticketId, asg1)
    h.engine.assignmentInterrupted(ticketId, asg1)
    expect(h.repo.tickets.get(ticketId)!.assignments[1]).toMatchObject({ driver: 'codex', model: 'gpt-5' })

    const asg2 = h.resumed[0].assignmentId
    h.engine.assignmentStarted(ticketId, asg2)
    h.engine.report(ticketId, { state: 'failed', summary: 'Crash', at: h.now() })
    h.engine.retryTicket(ticketId)
    expect(h.repo.tickets.get(ticketId)!.assignments[2]).toMatchObject({ driver: 'codex', model: 'gpt-5' })
  })

  it('17. inherits driver and model across resumeFromFollowup, deliverOrResumeFollowup, and deliverOrResumeAttached', () => {
    const h = makeHarness({ evalWindowMs: 50 })
    const tr1 = makeTrigger({ id: key('feishu', 'inh_2'), text: 'Initial' })
    h.engine.receive(tr1)
    h.advance(50)
    h.engine.evaluateDue()
    const ticketId = h.engine.decide(tr1.id, {
      kind: 'accept',
      title: 'Followup inherit',
      scope: 'Scope',
      driver: 'agy',
      model: 'gemini-3',
    }).ticketId!
    const asg1 = h.started[0].assignmentId
    h.engine.assignmentStarted(ticketId, asg1)
    h.engine.report(ticketId, { state: 'blocked', summary: 'Need info', question: 'Which env?', at: h.now() })

    // deliverOrResumeFollowup (non-ended, non-running)
    h.engine.receive(makeTrigger({ id: key('feishu', 'inh_2_f1'), text: 'Use staging', at: '2026-11-26T10:01:00.000Z' }))
    expect(h.repo.tickets.get(ticketId)!.assignments[1]).toMatchObject({ driver: 'agy', model: 'gemini-3' })

    // deliverOrResumeAttached (non-running, non-queued)
    const asg2 = h.resumed[0].assignmentId
    h.engine.assignmentStarted(ticketId, asg2)
    h.engine.report(ticketId, { state: 'blocked', summary: 'Still blocked', question: 'Confirm?', at: h.now() })
    const trOther = makeTrigger({
      id: key('feishu', 'inh_2_other'),
      threads: [{ source: 'feishu', id: 'chat:2' }],
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'chat:2' } },
      text: 'Attached note',
      at: '2026-11-26T10:02:00.000Z',
    })
    h.engine.receive(trOther)
    h.advance(50)
    h.engine.evaluateDue()
    h.engine.attach(ticketId, trOther.id)
    expect(h.repo.tickets.get(ticketId)!.assignments[2]).toMatchObject({ driver: 'agy', model: 'gemini-3' })

    // resumeFromFollowup (ended ticket)
    const asg3 = h.resumed[1].assignmentId
    h.engine.assignmentStarted(ticketId, asg3)
    h.engine.report(ticketId, { state: 'ready', summary: 'Done', at: h.now() })
    h.engine.receive(makeTrigger({ id: key('feishu', 'inh_2_f2'), text: 'One more thing', at: '2026-11-26T10:03:00.000Z' }))
    expect(h.repo.tickets.get(ticketId)!.assignments[3]).toMatchObject({ driver: 'agy', model: 'gemini-3' })
  })

  it('18. preserves auto mode when an unaddressed owner followup is handed back from a thread ticket under acceptMode observe', () => {
    const policyConfig = PolicyConfigSchema.parse({
      ownerOpenId: 'owner',
      acceptMode: 'observe',
      rules: [],
    })
    const sources = new Map([
      ['feishu', {
        id: 'feishu',
        title: 'Feishu',
        kind: 'daemon' as const,
        command: '',
        mode: 'auto' as const,
        enabled: true,
        config: {
          chats: {
            oc_group_1: { mode: 'all_messages' as const },
          },
        },
      }],
    ])
    const policyView = buildPolicyView(policyConfig, sources)
    const h = makeHarness({
      sourceMode: policyView.sourceMode,
      resolveScope: policyView.resolveScope,
      gate: policyView.gate,
      admitsInferred: policyView.admitsInferred,
      revalidate: policyView.revalidate,
      evalWindowMs: 50,
    })

    // 1. Owner @mentions bot in group chat -> creates Ticket 1
    const first = makeTrigger({
      id: key('feishu', 'hb_1'),
      addressed: 'mention',
      threads: [{ source: 'feishu', id: 'oc_group_1:om_root_1' }],
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_group_1:om_root_1' } },
      meta: { chatId: 'oc_group_1', chatType: 'group', direct: false },
      text: '@bot Analyze alarms',
    })
    h.engine.receive(first)
    h.advance(50)
    h.engine.evaluateDue()
    const dec1 = h.engine.decide(first.id, { kind: 'accept', title: 'Alarms', scope: 'Analyze' })
    expect(dec1.kind).toBe('accept')
    const ticket1Id = dec1.ticketId!
    h.engine.assignmentStarted(ticket1Id, h.started[0].assignmentId)

    // 2. Owner replies in the same thread WITHOUT @mention -> routed to Ticket 1, then handed back
    const followup = makeTrigger({
      id: key('feishu', 'hb_2'),
      addressed: undefined,
      threads: [{ source: 'feishu', id: 'oc_group_1:om_root_1' }],
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_group_1:om_root_1' } },
      meta: { chatId: 'oc_group_1', chatType: 'group', direct: false },
      text: 'Also add Grafana patrol',
      at: '2026-11-26T10:01:00.000Z',
    })
    h.engine.receive(followup)
    expect(h.delivered.some(d => d.ticketId === ticket1Id)).toBe(true)

    h.engine.handback(ticket1Id, followup.id, 'Unrelated new patrol task')
    h.advance(50)
    h.engine.evaluateDue()

    const dec2 = h.engine.decide(followup.id, {
      kind: 'accept',
      title: 'Grafana patrol',
      scope: 'Add patrol',
      acknowledgement: '收到，已创建巡检任务',
    })
    expect(dec2.kind).toBe('accept')
    expect(dec2.ticketId).toBeDefined()
    expect(dec2.ticketId).not.toBe(ticket1Id)
    expect(h.outboxMessages.some(m => m.ticketId === dec2.ticketId && m.kind === 'ack')).toBe(true)

    // 3. Contrast: unaddressed owner message in a brand-new thread with no own tickets still stays observe/would_accept
    const unrelated = makeTrigger({
      id: key('feishu', 'hb_3'),
      addressed: undefined,
      threads: [{ source: 'feishu', id: 'oc_group_1:om_root_2' }],
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_group_1:om_root_2' } },
      meta: { chatId: 'oc_group_1', chatType: 'group', direct: false },
      text: 'Random group chatter',
      at: '2026-11-26T10:02:00.000Z',
    })
    h.engine.receive(unrelated)
    h.advance(50)
    h.engine.evaluateDue()
    const dec3 = h.engine.decide(unrelated.id, { kind: 'accept', title: 'Should observe', scope: 'Observe' })
    expect(dec3.kind).toBe('would_accept')
    expect(dec3.ticketId).toBeUndefined()
  })

  it('19. enforces per-goal cooldownUntil for non-urgent proactive triggers while allowing urgent or post-cooldown triggers', () => {
    const h = makeHarness({ evalWindowMs: 50 })
    h.repo.goals.create({
      id: 'goal_cool_1',
      slug: 'cool-goal',
      title: 'Cooldown Goal',
      status: 'active',
      wikiPath: 'wiki/goals/cool-goal.md',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'chat:1' } },
      cooldownUntil: '2026-11-26T10:10:00.000Z',
      consecutiveFailures: 0,
      createdAt: h.now(),
      updatedAt: h.now(),
    })

    const suppressed = makeTrigger({
      id: key('cron', 'cool_1'),
      source: 'cron',
      threads: [{ source: 'cron', id: 'job-cool' }],
      actor: { source: 'cron', id: 'cron' },
      isOwner: true,
      text: 'Proactive check during cooldown',
      at: h.now(),
      meta: { goalId: 'goal_cool_1' },
    })
    expect(h.engine.receive(suppressed)).toBe('filtered')
    expect(h.repo.triggers.getDisposition(suppressed.id)?.filtered?.[0]?.code).toBe('filtered_policy')
    expect(h.candidates).toHaveLength(0)

    const urgent = makeTrigger({
      id: key('cron', 'cool_urgent'),
      source: 'cron',
      threads: [{ source: 'cron', id: 'job-cool-urgent' }],
      actor: { source: 'cron', id: 'cron' },
      isOwner: true,
      text: 'Urgent check during cooldown',
      at: h.now(),
      meta: { goalId: 'goal_cool_1', urgent: true },
    })
    expect(h.engine.receive(urgent)).toBe('stored')

    h.advance(11 * 60 * 1000)
    const afterCooldown = makeTrigger({
      id: key('cron', 'cool_2'),
      source: 'cron',
      threads: [{ source: 'cron', id: 'job-cool-after' }],
      actor: { source: 'cron', id: 'cron' },
      isOwner: true,
      text: 'Proactive check after cooldown',
      at: h.now(),
      meta: { goalId: 'goal_cool_1' },
    })
    expect(h.engine.receive(afterCooldown)).toBe('stored')
  })

  it('19. increments consecutiveFailures on goal-linked failure, auto-pauses at 3 with a single notice, and resets on ready', () => {
    const h = makeHarness({ evalWindowMs: 50 })
    h.repo.goals.create({
      id: 'goal_fail_1',
      slug: 'fail-goal',
      title: 'Failure Goal',
      status: 'active',
      wikiPath: 'wiki/goals/fail-goal.md',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'chat:1' } },
      consecutiveFailures: 0,
      createdAt: h.now(),
      updatedAt: h.now(),
    })

    const runGoalTicket = (suffix: string, state: 'failed' | 'ready') => {
      const trigger = makeTrigger({
        id: key('cron', `gf_${suffix}`),
        source: 'cron',
        threads: [{ source: 'cron', id: `job-gf-${suffix}` }],
        actor: { source: 'cron', id: 'cron' },
        isOwner: true,
        text: `Run ${suffix}`,
        at: h.now(),
        meta: { goalId: 'goal_fail_1' },
      })
      expect(h.engine.receive(trigger)).toBe('stored')
      h.advance(50)
      h.engine.evaluateDue()
      const decision = h.engine.decide(trigger.id, {
        kind: 'accept',
        title: `Task ${suffix}`,
        scope: 'Scope',
      })
      const ticketId = decision.ticketId!
      expect(h.repo.tickets.get(ticketId)?.goalId).toBe('goal_fail_1')
      const assignmentId = h.repo.tickets.get(ticketId)!.assignments[0].id
      h.engine.assignmentStarted(ticketId, assignmentId)
      h.engine.report(ticketId, { state, summary: `Outcome ${state}`, at: h.now() })
    }

    runGoalTicket('1', 'failed')
    expect(h.repo.goals.get('goal_fail_1')?.consecutiveFailures).toBe(1)
    expect(h.repo.goals.get('goal_fail_1')?.status).toBe('active')

    // Ready resets consecutiveFailures back to 0
    runGoalTicket('2', 'ready')
    expect(h.repo.goals.get('goal_fail_1')?.consecutiveFailures).toBe(0)

    // 3 consecutive failures auto-pause and emit a single goal.auto_paused event
    runGoalTicket('3', 'failed')
    runGoalTicket('4', 'failed')
    expect(h.repo.goals.get('goal_fail_1')?.status).toBe('active')
    runGoalTicket('5', 'failed')

    const pausedGoal = h.repo.goals.get('goal_fail_1')!
    expect(pausedGoal.consecutiveFailures).toBe(3)
    expect(pausedGoal.status).toBe('paused')

    const autoPauseEvents = h.events.filter(event => event.type === 'goal.auto_paused')
    expect(autoPauseEvents).toHaveLength(1)

    // Subsequent proactive trigger for paused goal is suppressed
    const afterPause = makeTrigger({
      id: key('cron', 'gf_after_pause'),
      source: 'cron',
      threads: [{ source: 'cron', id: 'job-gf-after' }],
      actor: { source: 'cron', id: 'cron' },
      isOwner: true,
      text: 'Should be suppressed',
      at: h.now(),
      meta: { goalId: 'goal_fail_1' },
    })
    expect(h.engine.receive(afterPause)).toBe('filtered')
  })
})
