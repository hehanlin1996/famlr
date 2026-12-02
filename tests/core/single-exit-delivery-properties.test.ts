import type {
  Candidate,
  ChannelReference,
  DomainEvent,
  Ticket,
  Trigger,
} from '../../src/core/index.ts'
import type { SqliteStore } from '../../src/store/index.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildPolicyView,
  DomainError,
  Engine,
  latestAssignment,
  resolveTicketDeliveryMode,
  threadKey,
} from '../../src/core/index.ts'
import { createEngineProxy } from '../../src/daemon/helpers.ts'
import { noticeFromDomainEvent } from '../../src/daemon/notices.ts'
import { HandbackScopeRelation, TicketDeliveryMode, TicketWorkerState } from '../../src/shared/constants.ts'
import {
  DurableOutbox,
  openSqliteStore,
  PolicyConfigSchema,
  SourceRecordSchema,
  toCompactTicket,
} from '../../src/store/index.ts'

const temporaryDirectories: string[] = []
const openStores: SqliteStore[] = []

function createTemporaryStore(isInMemory = false): { store: SqliteStore, outbox: DurableOutbox } {
  if (isInMemory) {
    const store = openSqliteStore(':memory:')
    openStores.push(store)
    return { store, outbox: new DurableOutbox(store) }
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-ws1-prop-'))
  temporaryDirectories.push(directory)
  const store = openSqliteStore(path.join(directory, 'state.db'))
  openStores.push(store)
  const outbox = new DurableOutbox(store)
  return { store, outbox }
}

afterEach(() => {
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    }
    catch {
      // ignore already closed
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

function createPrng(seed: number): () => number {
  let state = seed >>> 0
  return (): number => {
    state = (state + 0x6D_2B_79_F5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const DEFAULT_CHANNEL: ChannelReference = {
  source: 'feishu',
  thread: { source: 'feishu', id: 'oc_prop_chat' },
  replyTo: 'om_prop_root',
}

interface RealSqliteHarness {
  store: SqliteStore
  outbox: DurableOutbox
  engine: Engine
  events: DomainEvent[]
  candidates: Candidate[]
  advanceMs: (ms: number) => void
  now: () => string
}

function createSqliteEngineHarness(initialIso = '2026-12-03T00:00:00.000Z', isInMemory = false): RealSqliteHarness {
  const { store, outbox } = createTemporaryStore(isInMemory)
  let clockMs = Date.parse(initialIso)
  const now = (): string => new Date(clockMs).toISOString()
  const advanceMs = (ms: number): void => {
    clockMs += ms
  }

  const feishuSource = SourceRecordSchema.parse({
    id: 'feishu',
    title: 'Feishu',
    kind: 'daemon',
    mode: 'auto',
    enabled: true,
    config: {},
  })
  const cronSource = SourceRecordSchema.parse({
    id: 'cron',
    title: 'Cron',
    kind: 'interval',
    mode: 'auto',
    enabled: true,
    config: {},
  })
  store.sources.save(feishuSource)
  store.sources.save(cronSource)

  const policy = PolicyConfigSchema.parse({
    ownerOpenId: 'ou_owner',
    acceptMode: 'auto',
    rules: [{ id: 'r_allow', enabled: true, action: 'auto' }],
  })
  const sourceMap = new Map([
    ['feishu', feishuSource],
    ['cron', cronSource],
  ])
  const policyView = buildPolicyView(policy, sourceMap, 1)

  const events: DomainEvent[] = []
  const candidates: Candidate[] = []

  const engine = new Engine({
    repo: store,
    policy: policyView,
    assessor: {
      enqueue: (candidate) => {
        candidates.push(candidate)
      },
      cancel: () => {},
      isBusy: () => false,
    },
    executor: {
      startTicket: () => {},
      deliverInputs: () => {},
      stopTicket: () => {},
      resumeTicket: () => {},
    },
    outbox,
    events: (event) => {
      events.push(event)
    },
    now,
    config: { evalWindowMs: 10, evalTimeoutMs: 5000 },
  })

  return { store, outbox, engine, events, candidates, advanceMs, now }
}

function makeOwnerTrigger(id: string, at: string, overrides: Partial<Trigger> = {}): Trigger {
  const threadId = overrides.threads?.[0]?.id ?? 'oc_prop_chat'
  return {
    id,
    source: 'feishu',
    threads: [{ source: 'feishu', id: threadId }],
    actor: { source: 'feishu', id: 'ou_owner', name: 'Owner' },
    isOwner: true,
    strength: 'explicit',
    addressed: 'direct',
    human: true,
    at,
    text: `Trigger ${id}`,
    channel: { source: 'feishu', thread: { source: 'feishu', id: threadId }, replyTo: `om_${id}` },
    meta: {},
    ...overrides,
  }
}

function countOutboxResultsForTicket(outbox: DurableOutbox, ticketId: string): number {
  return outbox
    .list({ excludeWithdrawn: true, limit: 500 })
    .items
    .filter(row => row.ticketId === ticketId && row.kind === 'result')
    .length
}

function countOutboxResultsForAssignment(outbox: DurableOutbox, ticketId: string, assignmentId: string): number {
  return outbox
    .list({ excludeWithdrawn: true, limit: 500 })
    .items
    .filter(row => row.ticketId === ticketId && row.assignmentId === assignmentId && row.kind === 'result')
    .length
}

type ScenarioMode = 'engine_auto' | 'main_review' | 'silent_when_ready'

interface SeedRunState {
  seed: number
  scenario: ScenarioMode
  harness: RealSqliteHarness
  ticketId: string
  rand: () => number
  maxAllowedByAsg: Map<string, number>
  expectedByAsg: Map<string, number>
  externalSeq: number
  actionSeq: number
  reopenDeliveries: number
}

function executeReadyAction(state: SeedRunState, current: Ticket, latestAsgId: string): void {
  if (current.ended !== undefined) {
    return
  }
  const { harness, ticketId, scenario, actionSeq, expectedByAsg, maxAllowedByAsg } = state
  const eventsBefore = harness.events.length
  harness.engine.report(ticketId, {
    state: 'ready',
    summary: `Completed ${actionSeq}`,
    attachments: [{ path: `/workspace/artifacts/out_${actionSeq}.txt`, kind: 'file', name: 'out.txt' }],
    at: harness.now(),
  })
  const reportedEvent = harness.events.slice(eventsBefore).find(event_ => event_.type === 'assignment.reported')!
  const notice = noticeFromDomainEvent(reportedEvent, harness.store)

  if (scenario === 'main_review') {
    expect(notice?.fallback?.assignmentId).toBe(latestAsgId)
    return
  }

  expect(notice).toBeUndefined()
  if (scenario === 'engine_auto') {
    const delivered = expectedByAsg.get(latestAsgId) ?? 0
    const allowed = maxAllowedByAsg.get(latestAsgId) ?? 1
    if (delivered < allowed) {
      expectedByAsg.set(latestAsgId, delivered + 1)
    }
  }
}

function executeDirectReplyAction(state: SeedRunState, latestAsgId: string): void {
  const { harness, ticketId, scenario, seed, actionSeq, expectedByAsg, maxAllowedByAsg } = state
  const firstReply = harness.engine.reply({
    ticketId,
    assignmentId: latestAsgId,
    channel: DEFAULT_CHANNEL,
    purpose: 'result',
    text: `Main reply ${actionSeq}`,
    idempotencyKey: `manual_res_${seed}_${actionSeq}_a`,
  })
  const secondReply = harness.engine.reply({
    ticketId,
    assignmentId: latestAsgId,
    channel: DEFAULT_CHANNEL,
    purpose: 'result',
    text: `Duplicate main reply ${actionSeq}`,
    idempotencyKey: `manual_res_${seed}_${actionSeq}_b`,
  })
  expect(secondReply.status).toBe('already_delivered')

  if (scenario === 'silent_when_ready') {
    expect(firstReply.status).toBe('already_delivered')
    return
  }

  const delivered = expectedByAsg.get(latestAsgId) ?? 0
  const allowed = maxAllowedByAsg.get(latestAsgId) ?? 1
  if (delivered < allowed) {
    expect(firstReply.status).toBe('enqueued')
    expectedByAsg.set(latestAsgId, delivered + 1)
  }
  else {
    expect(firstReply.status).toBe('already_delivered')
  }
}

function maybeDeliverOnReopen(state: SeedRunState, newAsgId: string): void {
  const { harness, ticketId, scenario, actionSeq, rand, expectedByAsg } = state
  if (scenario === 'silent_when_ready' || rand() >= 0.5) {
    return
  }
  harness.advanceMs(500)
  if (scenario === 'engine_auto') {
    harness.engine.report(ticketId, { state: 'ready', summary: `Reopened ready ${actionSeq}`, at: harness.now() })
  }
  else {
    const replyResult = harness.engine.reply({
      ticketId,
      assignmentId: newAsgId,
      channel: DEFAULT_CHANNEL,
      purpose: 'result',
      text: `Reopened reviewed result ${actionSeq}`,
    })
    expect(replyResult.status).toBe('enqueued')
  }
  expectedByAsg.set(newAsgId, 1)
  state.reopenDeliveries += 1
}

function executeExternalTriggerAction(state: SeedRunState, current: Ticket): void {
  const { harness, ticketId, seed, maxAllowedByAsg, expectedByAsg } = state
  const wasEnded = current.ended !== undefined
  const previousAsg = latestAssignment(current)!
  const previousDelivered = expectedByAsg.get(previousAsg.id) ?? 0
  const previousAllowed = maxAllowedByAsg.get(previousAsg.id) ?? 1

  state.externalSeq += 1
  const inboundTrigger = makeOwnerTrigger(`tr_seed_${seed}_ext_${state.externalSeq}`, harness.now())
  expect(harness.engine.receive(inboundTrigger)).toBe('stored')

  const afterTrigger = harness.store.tickets.get(ticketId)!
  const newAsg = latestAssignment(afterTrigger)!
  if (newAsg.id !== previousAsg.id) {
    harness.engine.assignmentStarted(ticketId, newAsg.id)
    maxAllowedByAsg.set(newAsg.id, 1)
    expectedByAsg.set(newAsg.id, 0)
    if (wasEnded && previousDelivered >= 1) {
      maybeDeliverOnReopen(state, newAsg.id)
    }
    return
  }

  if (previousDelivered === previousAllowed) {
    maxAllowedByAsg.set(previousAsg.id, previousAllowed + 1)
  }
}

function assertSingleResultInvariant(state: SeedRunState): void {
  const { harness, ticketId, scenario, expectedByAsg, maxAllowedByAsg } = state
  if (scenario === 'silent_when_ready') {
    expect(countOutboxResultsForTicket(harness.outbox, ticketId)).toBe(0)
    return
  }
  for (const [asgId, expectedCount] of expectedByAsg) {
    const actualCount = countOutboxResultsForAssignment(harness.outbox, ticketId, asgId)
    expect(actualCount).toBe(expectedCount)
    expect(actualCount).toBeLessThanOrEqual(maxAllowedByAsg.get(asgId)!)
  }
}

function executeRandomStep(state: SeedRunState): void {
  state.harness.advanceMs(1000)
  state.actionSeq += 1
  const current = state.harness.store.tickets.get(state.ticketId)!
  const latestAsg = latestAssignment(current)!
  const roll = Math.floor(state.rand() * 6)

  switch (roll) {
    case 0: {
      if (current.ended === undefined) {
        state.harness.engine.report(state.ticketId, {
          state: 'progress',
          summary: `Progress ${state.actionSeq}`,
          notify: true,
          at: state.harness.now(),
        })
      }
      break
    }
    case 1: {
      executeReadyAction(state, current, latestAsg.id)
      break
    }
    case 2:
    case 3: {
      executeDirectReplyAction(state, latestAsg.id)
      break
    }
    case 4: {
      if (current.ended === undefined) {
        state.harness.engine.note(state.ticketId, `Internal note ${state.actionSeq}`)
      }
      break
    }
    default: {
      executeExternalTriggerAction(state, current)
      break
    }
  }

  assertSingleResultInvariant(state)
}

function runSingleSeedProperty(seed: number, scenario: ScenarioMode): number {
  const rand = createPrng(seed * 7919)
  const harness = createSqliteEngineHarness('2026-12-03T00:00:00.000Z', seed > 6)
  const initTrigger = makeOwnerTrigger(
    `tr_seed_${seed}_0`,
    harness.now(),
    scenario === 'silent_when_ready' ? { meta: { silentUpkeep: true } } : {},
  )
  expect(harness.engine.receive(initTrigger)).toBe('stored')
  harness.advanceMs(20)
  harness.engine.evaluateDue()
  const candidate = harness.engine.candidate(initTrigger.id)!

  const decision = harness.engine.decideCandidate({
    evalId: candidate.evalId,
    triggerId: initTrigger.id,
    decision: {
      kind: 'accept',
      title: `Seed ${seed} Task`,
      scope: 'Verify single-result invariant',
      ...(scenario === 'main_review' && { deliveryMode: TicketDeliveryMode.MainReview }),
    },
  }) as { ticketId: string }

  const ticketId = decision.ticketId
  const firstAsg = latestAssignment(harness.store.tickets.get(ticketId)!)!
  harness.engine.assignmentStarted(ticketId, firstAsg.id)

  const state: SeedRunState = {
    seed,
    scenario,
    harness,
    ticketId,
    rand,
    maxAllowedByAsg: new Map([[firstAsg.id, 1]]),
    expectedByAsg: new Map([[firstAsg.id, 0]]),
    externalSeq: 0,
    actionSeq: 0,
    reopenDeliveries: 0,
  }

  const steps = 16 + Math.floor(rand() * 10)
  for (let step = 0; step < steps; step += 1) {
    executeRandomStep(state)
  }
  harness.store.close()
  return state.reopenDeliveries
}

describe('single-exit delivery state machine & outbox assignment lock', () => {
  it('enforces Blueprint §4.1.1 Single-Result Invariant across 150 deterministic pseudo-random action sequences', () => {
    const modes: readonly ScenarioMode[] = ['engine_auto', 'main_review', 'silent_when_ready']
    let totalReopenDeliveries = 0

    for (let seed = 1; seed <= 150; seed += 1) {
      const scenario = modes[(seed - 1) % modes.length]
      totalReopenDeliveries += runSingleSeedProperty(seed, scenario)
    }

    expect(totalReopenDeliveries).toBeGreaterThan(10)
  }, 30_000)

  it('resolves TicketDeliveryMode defaults accurately and persists repo, deliveryMode, and silentWhenReady across accept & dispatchCreate', () => {
    expect(resolveTicketDeliveryMode({})).toBe(TicketDeliveryMode.EngineAuto)
    expect(resolveTicketDeliveryMode({ goalId: '' })).toBe(TicketDeliveryMode.EngineAuto)
    expect(resolveTicketDeliveryMode({ goalId: 'goal_1' })).toBe(TicketDeliveryMode.MainReview)
    expect(resolveTicketDeliveryMode({ parentTicketId: 't_parent' })).toBe(TicketDeliveryMode.MainReview)
    expect(resolveTicketDeliveryMode({ goalId: 'goal_1', deliveryMode: TicketDeliveryMode.EngineAuto })).toBe(
      TicketDeliveryMode.EngineAuto,
    )
    expect(resolveTicketDeliveryMode({ deliveryMode: TicketDeliveryMode.MainReview })).toBe(
      TicketDeliveryMode.MainReview,
    )

    const h = createSqliteEngineHarness()

    // 1. Upkeep trigger defaults silentWhenReady: true, unless explicitly overridden to false
    const upkeepTrigger = makeOwnerTrigger('tr_upkeep_1', h.now(), {
      source: 'cron',
      actor: { source: 'cron', id: 'cron' },
      threads: [{ source: 'cron', id: 'job:memory-upkeep' }],
      meta: { upkeep: true },
    })
    h.engine.receive(upkeepTrigger)
    h.advanceMs(20)
    h.engine.evaluateDue()
    const cand1 = h.engine.candidate(upkeepTrigger.id)!
    const dec1 = h.engine.decideCandidate({
      evalId: cand1.evalId,
      triggerId: upkeepTrigger.id,
      decision: {
        kind: 'accept',
        title: 'Upkeep Auto Silent',
        scope: 'Consolidate wiki',
        repo: 'famlr',
      },
    }) as { ticketId: string }
    const upkeepTicket = h.store.tickets.get(dec1.ticketId)!
    expect(upkeepTicket.silentWhenReady).toBe(true)
    expect(upkeepTicket.repo).toBe('famlr')
    expect(upkeepTicket.deliveryMode).toBe(TicketDeliveryMode.EngineAuto)

    const overrideUpkeepTrigger = makeOwnerTrigger('tr_upkeep_2', h.now(), {
      source: 'cron',
      actor: { source: 'cron', id: 'cron' },
      threads: [{ source: 'cron', id: 'job:explicit-loud' }],
      meta: { silentUpkeep: true },
    })
    h.engine.receive(overrideUpkeepTrigger)
    h.advanceMs(20)
    h.engine.evaluateDue()
    const cand2 = h.engine.candidate(overrideUpkeepTrigger.id)!
    const dec2 = h.engine.decideCandidate({
      evalId: cand2.evalId,
      triggerId: overrideUpkeepTrigger.id,
      decision: {
        kind: 'accept',
        title: 'Explicit Loud Upkeep',
        scope: 'Report findings',
        silentWhenReady: false,
        deliveryMode: TicketDeliveryMode.MainReview,
      },
    }) as { ticketId: string }
    const loudTicket = h.store.tickets.get(dec2.ticketId)!
    expect(loudTicket.silentWhenReady).toBe(false)
    expect(loudTicket.deliveryMode).toBe(TicketDeliveryMode.MainReview)

    // 2. dispatchCreate defaults: standalone -> engine_auto; goalId or parentTicketId -> main_review
    const standalone = h.engine.dispatchCreate({
      title: 'Standalone Dispatch',
      scope: 'Fix lint',
      repo: 'my-repo',
    })
    expect(standalone.deliveryMode).toBe(TicketDeliveryMode.EngineAuto)
    expect(standalone.repo).toBe('my-repo')

    const childTicket = h.engine.dispatchCreate({
      title: 'Child Verification',
      scope: 'Verify PR',
      parentTicketId: standalone.id,
      silentWhenReady: true,
    })
    expect(childTicket.deliveryMode).toBe(TicketDeliveryMode.MainReview)
    expect(childTicket.silentWhenReady).toBe(true)

    const goalTicket = h.engine.dispatchCreate({
      title: 'Goal Step',
      scope: 'Run benchmark',
      goalId: 'g_perf',
    })
    expect(goalTicket.deliveryMode).toBe(TicketDeliveryMode.MainReview)
  })

  it('validates decideCandidate active evalId matching, supports attach, and rejects stale/missing candidates with noActiveCandidate', () => {
    const h = createSqliteEngineHarness()
    const target = h.engine.dispatchCreate({ title: 'Existing Target', scope: 'Base work', channel: DEFAULT_CHANNEL })

    expect(() =>
      h.engine.decideCandidate({
        evalId: 'eval_nonexistent',
        triggerId: 'tr_missing',
        decision: { kind: 'ignore' },
      }),
    ).toThrow(DomainError)

    try {
      h.engine.decideCandidate({
        evalId: 'eval_nonexistent',
        triggerId: 'tr_missing',
        decision: { kind: 'ignore' },
      })
    }
    catch (error) {
      expect(error).toBeInstanceOf(DomainError)
      expect((error as DomainError).code).toBe('noActiveCandidate')
      expect((error as DomainError).message).toContain('famlr_dispatch_ticket')
      expect((error as DomainError).message).toContain('famlr_followup_ticket')
    }

    const trAttach = makeOwnerTrigger('tr_cand_attach', h.now(), {
      threads: [{ source: 'feishu', id: 'oc_attach_cand' }],
    })
    h.engine.receive(trAttach)
    const activeCand = h.engine.candidate(trAttach.id)!
    expect(activeCand).toBeDefined()

    // Mismatched evalId throws noActiveCandidate without settling the real candidate
    expect(() =>
      h.engine.decideCandidate({
        evalId: 'eval_wrong_id',
        triggerId: trAttach.id,
        decision: { kind: 'ignore' },
      }),
    ).toThrow(/No active candidate evaluation matches evalId\/triggerId/)
    expect(h.engine.candidate(trAttach.id)?.evalId).toBe(activeCand.evalId)

    // Matching evalId with kind: 'attach' attaches to target ticket and cancels active eval
    const attached = h.engine.decideCandidate({
      evalId: activeCand.evalId,
      triggerId: trAttach.id,
      decision: { kind: 'attach', ticketId: target.id, note: 'merge into existing' },
    }) as Ticket
    expect(attached.id).toBe(target.id)
    expect(attached.inputs.at(-1)?.text).toContain('merge into existing')
    expect(h.engine.candidate(trAttach.id)).toBeUndefined()
  })

  it('delivers media attachments & cards on engine_auto and emits requestTicket-only notices without fallback', () => {
    const h = createSqliteEngineHarness()
    const attachmentList = [{ path: '/workspace/artifacts/shot.png', kind: 'image' as const, name: 'shot.png' }]

    const mediaTicket = h.engine.dispatchCreate({
      title: 'Screenshot Deliverable',
      scope: 'Capture screenshot and spawn follow-up',
      channel: DEFAULT_CHANNEL,
    })
    h.engine.assignmentStarted(mediaTicket.id, mediaTicket.assignments[0].id)
    h.engine.report(mediaTicket.id, {
      state: 'ready',
      summary: ' '.repeat(3),
      attachments: attachmentList,
      card: { header: { title: 'Report Card' } },
      requestTicket: {
        title: 'Archive Screenshot',
        scope: 'Upload to S3',
        driver: 'codex',
        model: 'gpt-5',
        reason: 'async archival',
      },
      at: h.now(),
    })

    const outboxRows = h.outbox.list({ limit: 10 }).items
    expect(outboxRows).toHaveLength(1)
    expect(outboxRows[0]).toMatchObject({
      ticketId: mediaTicket.id,
      assignmentId: mediaTicket.assignments[0].id,
      kind: 'result',
    })
    expect(outboxRows[0].message.attachments).toEqual(attachmentList)
    expect(outboxRows[0].message.card).toEqual({ header: { title: 'Report Card' } })

    const mediaReportedEvent = h.events.findLast(event_ => event_.type === 'assignment.reported')!
    expect(mediaReportedEvent).toMatchObject({ type: 'assignment.reported', autoDelivered: true })
    const requestOnlyNotice = noticeFromDomainEvent(mediaReportedEvent, h.store)
    expect(requestOnlyNotice?.text).toContain('[Worker Ticket Request] title: Archive Screenshot')
    expect(requestOnlyNotice?.text).toContain('famlr_dispatch_ticket')
    expect(requestOnlyNotice?.text).not.toContain('[Worker Report]')
    expect(requestOnlyNotice?.fallback).toBeUndefined()

    // Missing ticket in noticeForAutoDeliveredReport still formats originating ticket id cleanly
    expect(
      noticeFromDomainEvent(
        { ...mediaReportedEvent, ticketId: 'tkt_deleted' },
        h.store,
      )?.text,
    ).toContain('Originating Ticket: tkt_deleted')

    // engine_auto attention delivers question + card directly and suppresses Main notice
    const attTicket = h.engine.dispatchCreate({
      title: 'Attention Auto',
      scope: 'Ask owner directly',
      channel: DEFAULT_CHANNEL,
    })
    h.engine.assignmentStarted(attTicket.id, attTicket.assignments[0].id)
    h.engine.report(attTicket.id, {
      state: 'attention',
      summary: '',
      question: 'Approve staging deploy?',
      card: { action: 'confirm' },
      at: h.now(),
    })
    const attRow = h.outbox.list({ limit: 10 }).items.find(row => row.ticketId === attTicket.id)!
    expect(attRow).toMatchObject({
      kind: 'attention',
      assignmentId: attTicket.assignments[0].id,
    })
    expect(attRow.message.text).toBe('Approve staging deploy?')
    const attEvent = h.events.findLast(event_ => event_.type === 'assignment.reported')!
    expect(noticeFromDomainEvent(attEvent, h.store)).toBeUndefined()

    // engine_auto attention & ready with blank text, zero media, or silent/no-channel skip outbox enqueue cleanly
    const blankAuto = h.engine.dispatchCreate({
      title: 'Blank Auto',
      scope: 'Blank payload guard',
      channel: DEFAULT_CHANNEL,
    })
    h.engine.assignmentStarted(blankAuto.id, blankAuto.assignments[0].id)
    h.engine.report(blankAuto.id, { state: 'attention', summary: '', question: '  ', at: h.now() })
    h.engine.report(blankAuto.id, { state: 'attention', summary: 'silent q', silent: true, at: h.now() })
    h.engine.report(blankAuto.id, { state: 'ready', summary: '  ', at: h.now() })
    expect(h.outbox.list({ limit: 20 }).items.filter(row => row.ticketId === blankAuto.id)).toHaveLength(0)

    // engine_auto blocked sets autoDelivered: false and wakes Main with fallback carrying assignmentId
    h.engine.report(attTicket.id, {
      state: 'blocked',
      summary: 'Missing staging VPN credentials',
      at: h.now(),
    })
    const blockedEvent = h.events.findLast(event_ => event_.type === 'assignment.reported')!
    expect(blockedEvent).toMatchObject({ type: 'assignment.reported', autoDelivered: false })
    const blockedNotice = noticeFromDomainEvent(blockedEvent, h.store)
    expect(blockedNotice?.text).toContain('[Worker Report]')
    expect(blockedNotice?.fallback).toMatchObject({
      ticketId: attTicket.id,
      assignmentId: attTicket.assignments[0].id,
      purpose: 'attention',
    })
  })

  it('enforces outbox SQL fallback lock, note-only ticket lock, non-ticket/missing-assignment replies, and notice fallback guards', () => {
    const h = createSqliteEngineHarness()

    // 1. Dispatched ticket with zero external inputs (latestExternalAt === undefined) still enforces single-result lock!
    const lockTicket = h.engine.dispatchCreate({
      title: 'Outbox Lock Verification',
      scope: 'Test DB-level assignment lock',
      deliveryMode: TicketDeliveryMode.MainReview,
      channel: DEFAULT_CHANNEL,
    })
    const asg1Id = lockTicket.assignments[0].id
    h.engine.assignmentStarted(lockTicket.id, asg1Id)
    h.advanceMs(1000)
    const firstSend = h.engine.reply({
      ticketId: lockTicket.id,
      assignmentId: asg1Id,
      channel: DEFAULT_CHANNEL,
      purpose: 'result',
      text: 'First result',
    })
    expect(firstSend.status).toBe('enqueued')

    // Second send hits domain check with latestExternalAt === undefined
    const blockedByDomainNoExternal = h.engine.reply({
      ticketId: lockTicket.id,
      assignmentId: asg1Id,
      channel: DEFAULT_CHANNEL,
      purpose: 'result',
      text: 'Blocked by domain check without external inputs',
    })
    expect(blockedByDomainNoExternal.status).toBe('already_delivered')

    // Simulate clearing domain resultDeliveredAt on ticket so ONLY DurableOutbox.hasAssignmentResult guards it
    const rawTicket = h.store.tickets.get(lockTicket.id)!
    rawTicket.assignments[0].resultDeliveredAt = undefined
    h.store.tickets.save(rawTicket)

    const blockedByOutboxSql = h.engine.reply({
      ticketId: lockTicket.id,
      assignmentId: asg1Id,
      channel: DEFAULT_CHANNEL,
      purpose: 'result',
      text: 'Second result after clearing domain field',
    })
    expect(blockedByOutboxSql.status).toBe('already_delivered')
    expect(countOutboxResultsForTicket(h.outbox, lockTicket.id)).toBe(1)

    // Unknown ticketId or unknown assignmentId on purpose: 'result' enqueues cleanly without crashing
    expect(h.engine.reply({
      ticketId: 'tkt_unknown_id',
      channel: DEFAULT_CHANNEL,
      purpose: 'result',
      text: 'Unlinked result',
    }).status).toBe('enqueued')
    expect(h.engine.reply({
      ticketId: lockTicket.id,
      assignmentId: 'asg_nonexistent',
      channel: DEFAULT_CHANNEL,
      purpose: 'result',
      text: 'Unmatched assignment result',
    }).status).toBe('enqueued')

    // Complete asg1, reopen with a newer external trigger creating asg2, and verify stale assignmentId=asg1Id is STILL blocked!
    h.engine.report(lockTicket.id, { state: 'ready', summary: 'Done v1', at: h.now() })
    h.advanceMs(2000)
    const reopenTrigger = makeOwnerTrigger('tr_reopen_stale_check', h.now(), {
      threads: [{ source: 'feishu', id: 'oc_reopen_stale' }],
    })
    h.engine.receive(reopenTrigger)
    h.engine.attach(lockTicket.id, reopenTrigger.id)
    expect(h.store.tickets.get(lockTicket.id)!.assignments).toHaveLength(2)

    const staleAsgAttempt = h.engine.reply({
      ticketId: lockTicket.id,
      assignmentId: asg1Id,
      channel: DEFAULT_CHANNEL,
      purpose: 'result',
      text: 'Late fallback for superseded asg1',
    })
    expect(staleAsgAttempt.status).toBe('already_delivered')

    const freshAsg2Send = h.engine.reply({
      ticketId: lockTicket.id,
      channel: DEFAULT_CHANNEL,
      purpose: 'result',
      text: 'Fresh result for asg2',
    })
    expect(freshAsg2Send.status).toBe('enqueued')
    expect(countOutboxResultsForTicket(h.outbox, lockTicket.id)).toBe(3) // 1 for asg1 + 1 for asg_nonexistent + 1 for asg2

    // Notice fallback guards: no channels, silentWhenReady, dropped state, blank text, event.silent, and report.silent
    const silentReview = h.engine.dispatchCreate({
      title: 'Silent Review',
      scope: 'Upkeep under review',
      deliveryMode: TicketDeliveryMode.MainReview,
      silentWhenReady: true,
      channel: DEFAULT_CHANNEL,
    })
    h.engine.assignmentStarted(silentReview.id, silentReview.assignments[0].id)
    h.engine.report(silentReview.id, { state: 'ready', summary: 'All quiet', at: h.now() })
    const silentReviewEvent = h.events.findLast(event_ => event_.type === 'assignment.reported')!
    expect(noticeFromDomainEvent(silentReviewEvent, h.store)?.fallback).toBeUndefined()
    expect(noticeFromDomainEvent({ ...silentReviewEvent, silent: true }, h.store)).toBeUndefined()

    const persistedSilentTicket = h.store.tickets.get(silentReview.id)!
    persistedSilentTicket.assignments[0].report = { state: 'ready', summary: 'muted', silent: true, at: h.now() }
    h.store.tickets.save(persistedSilentTicket)
    expect(noticeFromDomainEvent({ ...silentReviewEvent, silent: false }, h.store)).toBeUndefined()

    const noChanReview = h.engine.dispatchCreate({
      title: 'No Channel Review',
      scope: 'Review without channel',
      deliveryMode: TicketDeliveryMode.MainReview,
    })
    expect(toCompactTicket({ ...noChanReview, assignments: [] }).status).toBe('open')
    h.engine.assignmentStarted(noChanReview.id, noChanReview.assignments[0].id)
    h.engine.report(noChanReview.id, { state: 'blocked', summary: 'No channel blocked', at: h.now() })
    expect(noticeFromDomainEvent(h.events.findLast(event_ => event_.type === 'assignment.reported')!, h.store)?.fallback).toBeUndefined()

    const droppedReview = h.engine.dispatchCreate({
      title: 'Dropped Review',
      scope: 'Drop in review',
      deliveryMode: TicketDeliveryMode.MainReview,
      channel: DEFAULT_CHANNEL,
    })
    h.engine.assignmentStarted(droppedReview.id, droppedReview.assignments[0].id)
    h.engine.report(droppedReview.id, { state: TicketWorkerState.Blocked, summary: '', at: h.now() })
    expect(noticeFromDomainEvent(h.events.findLast(event_ => event_.type === 'assignment.reported')!, h.store)?.fallback).toBeUndefined()
    h.engine.report(droppedReview.id, { state: TicketWorkerState.Dropped, summary: 'Dropped task', at: h.now() })
    expect(noticeFromDomainEvent(h.events.findLast(event_ => event_.type === 'assignment.reported')!, h.store)?.fallback).toBeUndefined()
  })

  it('implements handbackByInput (handback_to_main & ignore_unrelated) and exposes new methods via createEngineProxy', () => {
    const h = createSqliteEngineHarness()
    const proxy = createEngineProxy(() => h.engine)

    const t1Trigger = makeOwnerTrigger('tr_hb_root', h.now(), {
      threads: [{ source: 'feishu', id: 'oc_hb_thread_1' }],
    })
    h.engine.receive(t1Trigger)
    h.advanceMs(20)
    h.engine.evaluateDue()
    const cand = proxy.candidate(t1Trigger.id)!
    const accepted = proxy.decideCandidate({
      evalId: cand.evalId,
      triggerId: t1Trigger.id,
      decision: { kind: 'accept', title: 'Scoped Ticket', scope: 'Only auth bug' },
    }) as { ticketId: string }
    const ticketId = accepted.ticketId
    proxy.assignmentStarted(ticketId, h.store.tickets.get(ticketId)!.assignments[0].id)

    // Unknown inputId throws DomainError('unknownInput')
    expect(() =>
      proxy.handbackByInput({ ticketId, inputId: 'inp_missing', reason: 'not found' }),
    ).toThrow(DomainError)
    try {
      proxy.handbackByInput({ ticketId, inputId: 'inp_missing', reason: 'not found' })
    }
    catch (error) {
      expect((error as DomainError).code).toBe('unknownInput')
    }

    // 1. handback_to_main on trigger input returns trigger to Eval and marks input read
    h.advanceMs(1000)
    const followupTrigger = makeOwnerTrigger('tr_hb_unrelated_1', h.now(), {
      threads: [{ source: 'feishu', id: 'oc_hb_thread_1' }],
      text: 'Deploy billing service instead',
    })
    h.engine.receive(followupTrigger)
    const followupInput = h.store.tickets.get(ticketId)!.inputs.find(item => item.triggerId === followupTrigger.id)!
    expect(h.store.tickets.get(ticketId)!.undelivered).toContain(followupInput.id)

    const hbResult = proxy.handbackByInput({
      ticketId,
      inputId: followupInput.id,
      reason: 'Different service',
    })
    expect(hbResult).toEqual({ handedBack: true, triggerId: followupTrigger.id })
    expect(h.store.tickets.get(ticketId)!.undelivered).not.toContain(followupInput.id)
    expect(h.store.tickets.get(ticketId)!.inputs.find(item => item.id === followupInput.id)?.readAt).toBeDefined()
    expect(proxy.candidate(followupTrigger.id)).toBeDefined()

    // 2. Synthetic note input (no triggerId), dangling triggerId, and channel-only/threadless triggers in ignore_unrelated
    const noted = proxy.note(ticketId, 'Synthetic note')
    const noteInputId = noted.inputs.at(-1)!.id
    expect(proxy.handbackByInput({
      ticketId,
      inputId: noteInputId,
      reason: 'Already handled',
    })).toEqual({ handedBack: false })
    expect(
      proxy.handbackByInput({
        ticketId,
        inputId: noteInputId,
        reason: 'Ignore synthetic note',
        scopeRelation: HandbackScopeRelation.IgnoreUnrelated,
      }),
    ).toEqual({ handedBack: false })

    const channelFallbackThread = { source: 'feishu', id: 'oc_channel_fallback' }
    h.store.triggers.save({
      ...makeOwnerTrigger('tr_chan_only', h.now()),
      threads: [],
      channel: { source: 'feishu', thread: channelFallbackThread },
    })
    h.store.triggers.save({
      ...makeOwnerTrigger('tr_threadless', h.now()),
      threads: [],
      channel: undefined,
    })

    const ticketWithEdgeInputs = h.store.tickets.get(ticketId)!
    ticketWithEdgeInputs.follows = [{ id: 'fol_only', ref: channelFallbackThread, createdAt: h.now() }]
    ticketWithEdgeInputs.inputs.push(
      {
        id: 'inp_dangling_tr',
        kind: 'trigger',
        triggerId: 'tr_not_in_store',
        text: 'orphan trigger ref',
        at: h.now(),
        isOwner: false,
      },
      {
        id: 'inp_chan_only',
        kind: 'trigger',
        triggerId: 'tr_chan_only',
        text: 'channel-only trigger ref',
        at: h.now(),
        isOwner: false,
      },
      {
        id: 'inp_threadless',
        kind: 'trigger',
        triggerId: 'tr_threadless',
        text: 'threadless trigger ref',
        at: h.now(),
        isOwner: false,
      },
    )
    h.store.tickets.save(ticketWithEdgeInputs)

    expect(
      proxy.handbackByInput({
        ticketId,
        inputId: 'inp_dangling_tr',
        reason: 'Missing trigger record',
        scopeRelation: HandbackScopeRelation.IgnoreUnrelated,
      }),
    ).toEqual({ handedBack: false, triggerId: 'tr_not_in_store' })

    expect(
      proxy.handbackByInput({
        ticketId,
        inputId: 'inp_chan_only',
        reason: 'Remove follow-only channel thread',
        scopeRelation: HandbackScopeRelation.IgnoreUnrelated,
      }),
    ).toEqual({ handedBack: false, triggerId: 'tr_chan_only' })
    expect(h.store.tickets.get(ticketId)?.follows).toEqual([])

    expect(
      proxy.handbackByInput({
        ticketId,
        inputId: 'inp_threadless',
        reason: 'No thread ref at all',
        scopeRelation: HandbackScopeRelation.IgnoreUnrelated,
      }),
    ).toEqual({ handedBack: false, triggerId: 'tr_threadless' })

    // 3. ignore_unrelated unsubscribes ticket from followed/subscribed thread WITHOUT re-enqueueing to Eval
    const noisyThread = { source: 'feishu', id: 'oc_noisy_thread' }
    const noisyKey = threadKey(noisyThread)
    proxy.followForContext(ticketId, noisyThread)
    expect(h.store.threads.get(noisyKey)?.subscriptions).toContain(ticketId)

    h.advanceMs(1000)
    const noisyTrigger = makeOwnerTrigger('tr_noisy_1', h.now(), {
      threads: [noisyThread],
      isOwner: false,
      actor: { source: 'feishu', id: 'ou_chatter' },
      addressed: undefined,
      text: 'Lunch plans?',
    })
    h.engine.receive(noisyTrigger)
    const noisyInput = h.store.tickets.get(ticketId)!.inputs.find(item => item.triggerId === noisyTrigger.id)!
    const ignoreResult = proxy.handbackByInput({
      ticketId,
      inputId: noisyInput.id,
      reason: 'Off-topic lunch thread',
      scopeRelation: HandbackScopeRelation.IgnoreUnrelated,
    })
    expect(ignoreResult).toEqual({ handedBack: false, triggerId: noisyTrigger.id })
    expect(h.store.threads.get(noisyKey)?.subscriptions).not.toContain(ticketId)
    expect(h.store.tickets.get(ticketId)?.follows).toEqual([])
    expect(proxy.candidate(noisyTrigger.id)).toBeUndefined()

    // Calling ignore_unrelated again when already unsubscribed is idempotent and returns { handedBack: false, triggerId }
    expect(
      proxy.handbackByInput({
        ticketId,
        inputId: noisyInput.id,
        reason: 'Still off-topic',
        scopeRelation: HandbackScopeRelation.IgnoreUnrelated,
      }),
    ).toEqual({ handedBack: false, triggerId: noisyTrigger.id })
  })
})
