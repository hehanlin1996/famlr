import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  PaneInfo,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import type {
  ActorReference,
  AdmissionCellName,
  AssessorPort,
  DomainEvent,
  ExecutorPort,
  GateResult,
  Mandate,
  OutboundMessage,
  OutboxPort,
  PolicyView,
  ScopeResolution,
  Ticket,
  Trigger,
} from '../../src/core/index.ts'
import type { WebServerHandle } from '../../src/web/index.ts'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { Replies } from '../../src/core/engine/replies.ts'
import { Tickets } from '../../src/core/engine/tickets.ts'
import {
  DomainError,
  Engine,
  key,
  MemoryRepositories,
  threadKey,
} from '../../src/core/index.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import {
  acquireLockFile,
  createTerminalHostForConfig,
  findEarliestEvalDeadlineMs,
  logDomainEvent,
  resolveDefaultBinaries,
  resolveDefaultBlockedAlertChannel,
} from '../../src/daemon/helpers.ts'
import { sleep } from '../../src/shared/runtime.ts'
import {
  openSqliteStore,
  PolicyConfigSchema,
  queryTraceOnDatabase,
} from '../../src/store/index.ts'
import { startWebServer } from '../../src/web/index.ts'

class MockTerminalHost implements TerminalHost {
  private readonly panes = new Map<string, PaneInfo>()
  private seq = 0

  async ensureSession(): Promise<void> {}

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    const existing = this.panes.get(spec.agentName)
    if (existing) {
      return existing
    }
    this.seq += 1
    const pane: PaneInfo = {
      paneId: `w1:p${this.seq}`,
      agentName: spec.agentName,
      state: 'idle',
      cwd: spec.cwd ?? os.tmpdir(),
      kind: spec.kind,
      sessionId: `sess-${this.seq}`,
    }
    this.panes.set(spec.agentName, pane)
    return pane
  }

  async getAgentState(agentName: string): Promise<AgentPaneState> {
    return this.panes.get(agentName)?.state ?? 'missing'
  }

  async getAgentInfo(agentName: string): Promise<PaneInfo | undefined> {
    return this.panes.get(agentName)
  }

  async submitPrompt(): Promise<void> {}
  async sendKeys(): Promise<void> {}
  async readOutput(): Promise<string> {
    return ''
  }

  async reportMetadata(): Promise<void> {}
  async closePane(): Promise<void> {}
  attachCommand(agentName: string): string[] {
    return ['herdr', 'agent', 'attach', agentName]
  }
}

const temporaryDirectories: string[] = []
const openStores: Array<{ close: () => void }> = []
const runningDaemons: FamlrDaemon[] = []
const runningWebServers: WebServerHandle[] = []
const originalFamlrHome = process.env.FAMLR_HOME
const originalArgv1 = process.argv[1]

function makeTemporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

function makeTrigger(id: string, overrides: Partial<Trigger> = {}): Trigger {
  return {
    id,
    source: 'feishu',
    threads: [{ source: 'feishu', id: `th-${id}` }],
    at: '2026-01-01T00:00:00.000Z',
    actor: { source: 'feishu', id: 'u1', name: 'Owner' },
    isOwner: true,
    strength: 'explicit',
    human: true,
    text: `text-${id}`,
    meta: {},
    ...overrides,
  }
}

function createTestEngine(overrides: {
  policy?: Partial<PolicyView>
  assessor?: Partial<AssessorPort>
  executor?: Partial<ExecutorPort>
  now?: () => string
  evalWindowMs?: number
  evalTimeoutMs?: number | (() => number)
} = {}): {
  engine: Engine
  tickets: Tickets
  repo: MemoryRepositories
  events: DomainEvent[]
  outboxMessages: OutboundMessage[]
  enqueuedEvals: string[]
  cancelledEvals: string[]
  deliveredInputs: Array<{ ticketId: string, inputIds: string[] }>
  resumedTickets: Array<{ ticketId: string, assignmentId: string }>
  stoppedTickets: Array<{ ticketId: string, reason?: string }>
} {
  const repo = new MemoryRepositories()
  const events: DomainEvent[] = []
  const outboxMessages: OutboundMessage[] = []
  const enqueuedEvals: string[] = []
  const cancelledEvals: string[] = []
  const deliveredInputs: Array<{ ticketId: string, inputIds: string[] }> = []
  const resumedTickets: Array<{ ticketId: string, assignmentId: string }> = []
  const stoppedTickets: Array<{ ticketId: string, reason?: string }> = []

  const policy: PolicyView = {
    isPaused: () => false,
    policyRevision: () => 1,
    isOwner: () => true,
    canControlTicket: () => true,
    resolveScope: () => ({ listened: true, observed: false }),
    gate: (): GateResult => ({ allow: true, mode: 'auto' }),
    admitsInferred: () => true,
    revalidate: (_mandate: Mandate | undefined, _fallback?: ActorReference) => ({ ok: true }),
    sourceMode: () => 'auto',
    maxConcurrentExecutors: () => 4,
    ...overrides.policy,
  }

  const assessor: AssessorPort = {
    enqueue: (candidate) => {
      enqueuedEvals.push(candidate.evalId)
    },
    cancel: (evalId) => {
      cancelledEvals.push(evalId)
    },
    ...overrides.assessor,
  }

  const executor: ExecutorPort = {
    startTicket: () => {},
    resumeTicket: (ticketId, assignmentId) => {
      resumedTickets.push({ ticketId, assignmentId })
    },
    deliverInputs: (ticketId, inputIds) => {
      deliveredInputs.push({ ticketId, inputIds })
    },
    stopTicket: (ticketId, reason) => {
      stoppedTickets.push({ ticketId, reason })
    },
    ...overrides.executor,
  }

  const outbox: OutboxPort = {
    enqueue: (message) => {
      outboxMessages.push(message)
    },
  }

  const now = overrides.now ?? (() => '2026-01-01T00:00:10.000Z')
  const config = {
    evalWindowMs: overrides.evalWindowMs ?? 50,
    evalTimeoutMs: overrides.evalTimeoutMs ?? 5000,
  }
  const emitEvent = (event: DomainEvent): void => {
    events.push(event)
  }

  const engine = new Engine({
    repo,
    policy,
    assessor,
    executor,
    outbox,
    config,
    now,
    events: emitEvent,
  })

  const dependencies = {
    repo,
    policy,
    assessor,
    executor,
    outbox,
    events: { emit: emitEvent },
    now,
    config,
  }
  const tickets = new Tickets(dependencies, new Replies(dependencies))

  return {
    engine,
    tickets,
    repo,
    events,
    outboxMessages,
    enqueuedEvals,
    cancelledEvals,
    deliveredInputs,
    resumedTickets,
    stoppedTickets,
  }
}

async function httpRequest(options: {
  url: string
  method?: string
  body?: unknown
}): Promise<{ status: number, headers: http.IncomingHttpHeaders, body: string }> {
  const target = new URL(options.url)
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: options.method ?? 'GET',
        headers: payload === undefined
          ? undefined
          : {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => {
          chunks.push(Buffer.from(chunk))
        })
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    request.on('error', reject)
    if (payload !== undefined) {
      request.write(payload)
    }
    request.end()
  })
}

afterEach(async () => {
  vi.restoreAllMocks()
  process.argv[1] = originalArgv1
  if (originalFamlrHome === undefined) {
    delete process.env.FAMLR_HOME
  }
  else {
    process.env.FAMLR_HOME = originalFamlrHome
  }

  for (const server of runningWebServers.splice(0)) {
    try {
      await server.close()
    }
    catch {
      // ignore
    }
  }
  for (const daemon of runningDaemons.splice(0)) {
    try {
      await daemon.stop()
    }
    catch {
      // ignore
    }
  }
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    }
    catch {
      // ignore
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('e2e gap branches 2', () => {
  it('covers assignments.ts uncovered error, goal, attention, handback, and interruption branches', () => {
    const { engine, tickets, repo } = createTestEngine()

    // Goal failure branches: missing goal, non-ready/non-failed report, ready with 0 failures, ready with >0 failures
    const tMissingGoal = makeTrigger('t-missing-goal', { meta: { goalId: 'goal-does-not-exist' } })
    engine.receive(tMissingGoal)
    const d1 = engine.decide(tMissingGoal.id, { kind: 'accept', title: 'Missing goal', scope: 's' })
    engine.assignmentStarted(d1.ticketId!, repo.tickets.get(d1.ticketId!)!.assignments[0].id)
    engine.report(d1.ticketId!, { state: 'failed', summary: 'fail without goal', at: '2026-01-01T00:00:11.000Z' })

    repo.goals.create({
      id: 'goal-1',
      slug: 'goal-1',
      title: 'Goal 1',
      wikiPath: 'goals/goal-1.md',
      status: 'active',
      channel: { source: 'local', thread: { source: 'local', id: 'th-goal-1' } },
      consecutiveFailures: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const tGoal = makeTrigger('t-goal', { meta: { goalId: 'goal-1' } })
    engine.receive(tGoal)
    const dGoal = engine.decide(tGoal.id, { kind: 'accept', title: 'Goal ticket', scope: 's' })
    const goalTicket = repo.tickets.get(dGoal.ticketId!)!
    engine.assignmentStarted(goalTicket.id, goalTicket.assignments[0].id)

    // attention report without question (falls back to summary)
    engine.report(goalTicket.id, { state: 'attention', summary: 'need answer', at: '2026-01-01T00:00:12.000Z' })
    expect(repo.tickets.get(goalTicket.id)!.attention?.question).toBe('need answer')

    // waiting report when attention already has answeredAt set (markReportAnswered false branch)
    const reloaded = repo.tickets.get(goalTicket.id)!
    reloaded.attention!.answeredAt = '2026-01-01T00:00:12.500Z'
    repo.tickets.save(reloaded)
    engine.report(goalTicket.id, { state: 'waiting', summary: 'still waiting', at: '2026-01-01T00:00:13.000Z' })

    // ready report when goal.consecutiveFailures === 0
    engine.report(goalTicket.id, { state: 'ready', summary: 'done 0', at: '2026-01-01T00:00:14.000Z' })
    expect(repo.goals.get('goal-1')!.consecutiveFailures).toBe(0)

    // ready report when goal.consecutiveFailures > 0
    const goal2 = repo.goals.get('goal-1')!
    goal2.consecutiveFailures = 2
    repo.goals.update(goal2)
    const tGoal2 = makeTrigger('t-goal-2', { meta: { goalId: 'goal-1' } })
    engine.receive(tGoal2)
    const dGoal2 = engine.decide(tGoal2.id, { kind: 'accept', title: 'Goal reset', scope: 's' })
    engine.assignmentStarted(dGoal2.ticketId!, repo.tickets.get(dGoal2.ticketId!)!.assignments[0].id)
    engine.report(dGoal2.ticketId!, { state: 'ready', summary: 'done reset', at: '2026-01-01T00:00:15.000Z' })
    expect(repo.goals.get('goal-1')!.consecutiveFailures).toBe(0)

    // turnEnded on unknown assignment
    engine.turnEnded(goalTicket.id, 'asg-nonexistent')

    // report on ended ticket -> DomainError('ticketEnded')
    expect(() => engine.report(goalTicket.id, { state: 'ready', summary: 'late', at: '2026-01-01T00:00:16.000Z' }))
      .toThrow(DomainError)

    // report on ticket with no assignments -> DomainError('invalidReport')
    const rawTicketTrigger = makeTrigger('t-no-asg')
    repo.triggers.save(rawTicketTrigger)
    const rawTicket = tickets.createFromTrigger(rawTicketTrigger, [rawTicketTrigger.id], {
      title: 'No asg',
      scope: 's',
    })
    expect(() => engine.report(rawTicket.id, { state: 'ready', summary: 'no asg', at: '2026-01-01T00:00:16.000Z' }))
      .toThrow(DomainError)

    // ack & handback on unknown trigger -> DomainError('unknownTrigger')
    expect(() => engine.ack(rawTicket.id, 'unknown-trig', 'ack')).toThrow(DomainError)
    expect(() => engine.handback(rawTicket.id, 'unknown-trig', 'reason')).toThrow(DomainError)

    // handback on trigger with empty threads array
    const noThreadTrigger = makeTrigger('t-no-threads', { threads: [] })
    repo.triggers.save(noThreadTrigger)
    expect(engine.handback(rawTicket.id, noThreadTrigger.id, 'not mine')).toBe(true)

    // assignmentInterrupted on ended ticket -> returns early
    engine.assignmentInterrupted(goalTicket.id, 'any-asg')

    // assignmentInterrupted on unknown assignment -> throws DomainError('invalidReport')
    expect(() => engine.assignmentInterrupted(rawTicket.id, 'unknown-asg')).toThrow(DomainError)

    // assignmentInterrupted when unread input is already in ticket.undelivered
    const tInt = makeTrigger('t-int')
    engine.receive(tInt)
    const dInt = engine.decide(tInt.id, { kind: 'accept', title: 'Int', scope: 's' })
    const intTicket = repo.tickets.get(dInt.ticketId!)!
    expect(intTicket.undelivered.length).toBeGreaterThan(0)
    engine.assignmentInterrupted(intTicket.id, intTicket.assignments[0].id)
  })

  it('covers evals.ts uncovered branches', () => {
    let isGateAllowed = true
    let gateCell: AdmissionCellName | undefined = 'listedUnaddressed'
    let currentNow = '2026-01-01T00:00:00.000Z'
    const { engine, repo, enqueuedEvals } = createTestEngine({
      now: () => currentNow,
      evalWindowMs: 10,
      evalTimeoutMs: 50,
      policy: {
        gate: (): ReturnType<PolicyView['gate']> => {
          if (!isGateAllowed) {
            return { allow: false, reasons: [{ code: 'filtered_policy', detail: 'blocked' }] }
          }
          return {
            allow: true,
            mode: 'auto',
            ...(gateCell !== undefined && { cell: gateCell }),
          }
        },
      },
    })

    // reevaluate on trigger with empty threads
    const tEmptyThreads = makeTrigger('t-eval-empty', { threads: [] })
    repo.triggers.save(tEmptyThreads)
    expect(engine.reevaluate(tEmptyThreads.id)).toBe(true)

    // buildPendingEvaluationFields when gate.cell is set and when gate.allow is false
    const thKey = threadKey({ source: 'feishu', id: 'th-multi' })
    const t1 = makeTrigger('t-m1', { threads: [{ source: 'feishu', id: 'th-multi' }] })
    const t2 = makeTrigger('t-m2', { threads: [{ source: 'feishu', id: 'th-multi' }] })
    const t3 = makeTrigger('t-m3', { threads: [{ source: 'feishu', id: 'th-multi' }] })
    engine.receive(t1)
    engine.receive(t2)

    // Attach t1 to a separate ticket while t2 remains in evaluating.triggerIds -> cancelActiveEvalForAttach with remainingIds.length > 0
    const tHost = makeTrigger('t-host')
    engine.receive(tHost)
    const dHost = engine.decide(tHost.id, { kind: 'accept', title: 'Host', scope: 's' })
    engine.attach(dHost.ticketId!, t1.id)

    // Attach t3 which is NOT in any active eval -> cancelActiveEvalForAttach returns early
    repo.triggers.save(t3)
    engine.attach(dHost.ticketId!, t3.id)

    const multiThread = repo.threads.get(thKey)!
    const activeEvalId = multiThread.evaluating!.id
    engine.candidateDelivered(activeEvalId)

    // Thread with finishedAt set on evaluating to cover finishedAt !== undefined && !== '' branches
    const tFin = makeTrigger('t-fin', { threads: [{ source: 'feishu', id: 'th-fin' }] })
    engine.receive(tFin)
    const finThreadKey = threadKey({ source: 'feishu', id: 'th-fin' })
    const finThread = repo.threads.get(finThreadKey)!
    const finEvalId = finThread.evaluating!.id
    finThread.evaluating!.finishedAt = '2026-01-01T00:00:01.000Z'
    repo.threads.save(finThread)

    currentNow = '2026-01-01T00:01:00.000Z'
    engine.evaluateDue()
    engine.candidateDelivered(finEvalId)
    engine.policyChanged()
    expect(() => engine.decide(tFin.id, { kind: 'ignore', reasons: [{ code: 'ignored', detail: 'done' }] })).toThrow(DomainError)

    // buildCandidate with missing triggerId[0]
    const tMissing = makeTrigger('t-missing-cand', { threads: [{ source: 'feishu', id: 'th-missing-cand' }] })
    engine.receive(tMissing)
    const missingThread = repo.threads.get(threadKey({ source: 'feishu', id: 'th-missing-cand' }))!
    missingThread.evaluating!.triggerIds = ['deleted-trig-id']
    repo.threads.save(missingThread)
    currentNow = '2026-01-01T00:02:00.000Z'
    engine.evaluateDue()
    expect(enqueuedEvals.length).toBeGreaterThan(0)

    // promotePending when firstTrigger is missing or gate.allow is false
    isGateAllowed = false
    gateCell = undefined
    const tPendingGate = makeTrigger('t-pending-gate', { threads: [{ source: 'feishu', id: 'th-pg' }] })
    repo.triggers.save(tPendingGate)
    repo.threads.save({
      key: threadKey({ source: 'feishu', id: 'th-pg' }),
      ref: { source: 'feishu', id: 'th-pg' },
      createdAt: '2026-01-01T00:00:00.000Z',
      subscriptions: [],
      pending: ['nonexistent-pending-trig'],
      evaluating: {
        id: 'eval_pg_1',
        threadKey: threadKey({ source: 'feishu', id: 'th-pg' }),
        triggerIds: [tPendingGate.id],
        startedAt: '2026-01-01T00:00:00.000Z',
        deadlineAt: '2026-01-01T00:00:05.000Z',
        attempts: 0,
        policyRevision: 1,
      },
      meta: {},
    })
    engine.decide(tPendingGate.id, { kind: 'ignore', reasons: [{ code: 'ignored', detail: 'test promote missing' }] })

    // promotePending when firstTrigger exists but gate.allow is false
    repo.threads.save({
      key: threadKey({ source: 'feishu', id: 'th-pg2' }),
      ref: { source: 'feishu', id: 'th-pg2' },
      createdAt: '2026-01-01T00:00:00.000Z',
      subscriptions: [],
      pending: [tPendingGate.id],
      evaluating: {
        id: 'eval_pg_2',
        threadKey: threadKey({ source: 'feishu', id: 'th-pg2' }),
        triggerIds: [tPendingGate.id],
        startedAt: '2026-01-01T00:00:00.000Z',
        deadlineAt: '2026-01-01T00:00:05.000Z',
        attempts: 0,
        policyRevision: 1,
      },
      meta: {},
    })
    engine.decide(tPendingGate.id, { kind: 'ignore', reasons: [{ code: 'ignored', detail: 'test promote disallowed' }] })
  })

  it('covers intake.ts uncovered goal suppression, scope, gate-off, context fanout, and stopped ticket branches', () => {
    let scopeResult: ScopeResolution = { listened: true, observed: false }
    let gateResult: ReturnType<PolicyView['gate']> = { allow: true, mode: 'auto' }
    const { engine, repo } = createTestEngine({
      policy: {
        resolveScope: () => scopeResult,
        gate: () => gateResult,
      },
    })

    // 1. resolveScope returns { listened: false } without reason
    scopeResult = { listened: false, observed: false }
    expect(engine.receive(makeTrigger('in-scope-no-reason'))).toBe('filtered')
    scopeResult = { listened: true, observed: false }

    // 2. goal proactive suppression: missing goal, paused goal, active goal without cooldownUntil
    expect(engine.receive(makeTrigger('in-goal-missing', { source: 'cron', human: false, meta: { goalId: 'no-such-goal' } }))).toBe('stored')

    repo.goals.create({
      id: 'g-paused',
      slug: 'g-paused',
      title: 'Paused',
      wikiPath: 'goals/g-paused.md',
      status: 'paused',
      channel: { source: 'local', thread: { source: 'local', id: 'th-g-paused' } },
      consecutiveFailures: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    expect(engine.receive(makeTrigger('in-goal-paused', { source: 'cron', human: false, meta: { goalId: 'g-paused' } }))).toBe('filtered')

    repo.goals.create({
      id: 'g-active',
      slug: 'g-active',
      title: 'Active',
      wikiPath: 'goals/g-active.md',
      status: 'active',
      channel: { source: 'local', thread: { source: 'local', id: 'th-goal-1' } },
      consecutiveFailures: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    expect(engine.receive(makeTrigger('in-goal-active', { source: 'cron', human: false, meta: { goalId: 'g-active' } }))).toBe('stored')

    // 3. gate.allow === true && gate.mode === 'off'
    gateResult = { allow: true, mode: 'off' }
    expect(engine.receive(makeTrigger('in-mode-off'))).toBe('filtered')
    gateResult = { allow: true, mode: 'auto' }

    // 4. receive trigger with threads: []
    expect(engine.receive(makeTrigger('in-no-threads', { threads: [] }))).toBe('stored')

    // 5. stopped ticket, missing ticket, handed-back trigger, and context-only fanout with non-human trigger & gate off
    const tBase = makeTrigger('in-base')
    engine.receive(tBase)
    const dBase = engine.decide(tBase.id, { kind: 'accept', title: 'Base', scope: 's' })
    const baseTicketId = dBase.ticketId!

    const contextReference = { source: 'feishu', id: 'th-ctx-only' }
    engine.followForContext(baseTicketId, contextReference)

    repo.triggers.saveDisposition('in-handed-back', { handbacks: [baseTicketId], at: '2026-01-01T00:00:00.000Z' })
    expect(engine.receive(makeTrigger('in-handed-back', { threads: [contextReference] }))).toBe('stored')

    const tStopped = makeTrigger('in-stopped')
    engine.receive(tStopped)
    const dStopped = engine.decide(tStopped.id, { kind: 'accept', title: 'ToStop', scope: 's' })
    engine.stopTicket(dStopped.ticketId!, 'stop it')

    const contextThread = repo.threads.get(threadKey(contextReference))!
    contextThread.subscriptions.push('missing-ticket-id', dStopped.ticketId!)
    repo.threads.save(contextThread)

    gateResult = { allow: true, mode: 'off' }
    expect(engine.receive(makeTrigger('in-ctx-nonhuman', { threads: [contextReference], human: false, isOwner: false }))).toBe('stored')
  })

  it('covers tickets.ts uncovered branches', () => {
    const { tickets, repo } = createTestEngine()

    const t1 = makeTrigger('tk-1', { threads: [{ source: 'feishu', id: 'th-tk-1' }] })
    repo.triggers.save(t1)

    const ticketEmpty = tickets.createFromTrigger(t1, [], { title: 'Empty', scope: 's' })
    expect(ticketEmpty.origin.triggerIds).toEqual([t1.id])

    const ticketWithMissing = tickets.createFromTrigger(t1, ['nonexistent-tid', t1.id], { title: 'Mixed', scope: 's' })
    expect(ticketWithMissing.inputs).toHaveLength(1)

    const firstInputId = ticketWithMissing.inputs[0].id
    const dup = tickets.addInput(ticketWithMissing.id, {
      id: firstInputId,
      kind: 'trigger',
      triggerId: t1.id,
      text: t1.text,
      at: t1.at,
      isOwner: true,
    })
    expect(dup.input.id).toBe(firstInputId)

    ticketWithMissing.attention = { id: 'att-1', question: 'q?', at: '2026-01-01T00:00:01.000Z', answeredAt: '' }
    repo.tickets.save(ticketWithMissing)
    tickets.markAttentionAnswered(ticketWithMissing.id)
    expect(repo.tickets.get(ticketWithMissing.id)!.attention?.answeredAt).toBeTruthy()
    tickets.markAttentionAnswered(ticketWithMissing.id)

    const unreadEmptyThreads = makeTrigger('tk-unread-empty', { threads: [], isOwner: true })
    repo.triggers.save(unreadEmptyThreads)
    tickets.addInput(ticketWithMissing.id, {
      kind: 'trigger',
      triggerId: unreadEmptyThreads.id,
      text: 'owner followup',
      at: '2026-01-01T00:00:02.000Z',
      isOwner: true,
    })
    tickets.addInput(ticketWithMissing.id, {
      kind: 'trigger',
      triggerId: 'deleted-owner-trig',
      text: 'missing trigger',
      at: '2026-01-01T00:00:03.000Z',
      isOwner: true,
    })
    ticketWithMissing.assignments.push({
      id: 'asg-queued',
      state: 'queued',
      createdAt: '2026-01-01T00:00:01.000Z',
    })
    repo.tickets.save(ticketWithMissing)

    const ended = tickets.endTicket(ticketWithMissing.id, 'stopped', true)
    expect(ended.assignments[0].state).toBe('cancelled')

    const endedAgain = tickets.endTicket(ticketWithMissing.id, 'ready')
    expect(endedAgain.ended?.reason).toBe('stopped')
  })

  it('covers store/trace.ts uncovered branches', () => {
    const famlrHome = makeTemporaryDirectory('famlr-trace-gap-')
    const store = openSqliteStore(path.join(famlrHome, 'state.db'))
    openStores.push(store)

    const ticketOpen: Ticket = {
      id: 'ticket_open_1',
      slug: 'open-1',
      title: 'Open ticket',
      scope: 's',
      origin: { triggerId: '', triggerIds: [] },
      channels: [],
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    store.tickets.save(ticketOpen)
    expect(queryTraceOnDatabase(store.db, { id: ticketOpen.id })).toEqual([])

    const ticketQueued: Ticket = {
      id: 'ticket_queued_1',
      slug: 'queued-1',
      title: 'Queued ticket',
      scope: 's',
      origin: { triggerId: 'trig_trace_1', triggerIds: ['trig_trace_1'] },
      channels: [],
      inputs: [],
      undelivered: [],
      assignments: [{
        id: 'asg_q1',
        state: 'queued',
        driver: 'claude',
        model: 'claude-sonnet',
        createdAt: '2026-01-01T00:00:01.000Z',
      }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
    }
    store.tickets.save(ticketQueued)

    const rawTriggerPayload = JSON.stringify({
      id: 'trig_trace_1',
      source: 'feishu',
      threads: [],
      at: 'not-a-date',
      actor: { source: 'feishu', id: 'u1', name: 'U' },
      isOwner: true,
      text: 'trace me',
      meta: {},
    })
    store.db.prepare(
      'INSERT INTO triggers (id, source, external_id, at, payload, disposition) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('trig_trace_1', 'feishu', null, 'not-a-date', rawTriggerPayload, JSON.stringify({
      evalId: 'eval_trace_1',
      context: [ticketOpen.id, ticketQueued.id],
      updatedAt: '2026-01-01T00:00:00.000Z',
    }))

    store.db.prepare(
      'INSERT INTO triggers (id, source, external_id, at, payload, disposition) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('trig_trace_null_disp', 'feishu', null, '2026-01-01T00:00:02.000Z', JSON.stringify({
      id: 'trig_trace_null_disp',
      source: 'feishu',
      threads: [],
      at: '2026-01-01T00:00:02.000Z',
      actor: { source: 'feishu', id: 'u1', name: 'U' },
      isOwner: true,
      human: true,
      text: 'null disp',
      meta: {},
    }), null)

    store.decisions.save({
      id: 'dec_trace_1',
      evalId: 'eval_trace_1',
      threadKey: 'feishu:th',
      kind: 'ignore',
      matchedRules: [],
      reasons: [],
      at: '2026-01-01T00:00:05.000Z',
    })

    store.db.prepare(
      'INSERT INTO outbox (id, source, ticket_id, channel_key, kind, payload, status, attempts, next_attempt_at, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      key('direct_reply', 'eval_trace_1'),
      'feishu',
      null,
      'feishu:c1',
      'direct_reply',
      JSON.stringify({}),
      'pending',
      0,
      '2026-01-01T00:00:03.000Z',
      null,
      '2026-01-01T00:00:03.000Z',
      '2026-01-01T00:00:03.000Z',
    )
    store.db.prepare(
      'INSERT INTO outbox (id, source, ticket_id, channel_key, kind, payload, status, attempts, next_attempt_at, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      key('ack', ticketQueued.id, 'trig_trace_1'),
      'feishu',
      ticketQueued.id,
      'feishu:c1',
      'ack',
      JSON.stringify({ text: 'x'.repeat(130) }),
      'sent',
      1,
      '2026-01-01T00:00:04.000Z',
      null,
      '2026-01-01T00:00:04.000Z',
      '2026-01-01T00:00:05.000Z',
    )

    const entries = queryTraceOnDatabase(store.db, { id: 'trig_trace_1' })
    expect(entries).toHaveLength(1)
    expect(entries[0].decision?.id).toBe('dec_trace_1')
    expect(entries[0].tickets.map(t => t.status)).toEqual(['open', 'queued'])
    expect(entries[0].tickets[1].model).toBe('claude-sonnet')
    expect(entries[0].outbox).toHaveLength(2)
    expect(entries[0].outbox[1].textPreview.endsWith('...')).toBe(true)
    expect(entries[0].latency.triggerToDecisionMs).toBeUndefined()

    const nullDispEntries = queryTraceOnDatabase(store.db, { id: 'trig_trace_null_disp' })
    expect(nullDispEntries).toHaveLength(1)
    expect(nullDispEntries[0].trigger.disposition).toBeUndefined()
  })

  it('covers daemon/helpers.ts uncovered lockfile, binaries, eval deadline, log, and alert channel branches', () => {
    const directory = makeTemporaryDirectory('famlr-helpers-gap-')
    const store = openSqliteStore(path.join(directory, 'state.db'))
    openStores.push(store)

    const directoryLock = path.join(directory, 'dir.lock')
    fs.mkdirSync(directoryLock)
    expect(() => acquireLockFile(directoryLock)).toThrow()

    const fileAsParent = path.join(directory, 'regular-file')
    fs.writeFileSync(fileAsParent, 'x', 'utf8')
    expect(() => acquireLockFile(path.join(fileAsParent, 'sub.lock'))).toThrow()

    process.argv[1] = ''
    expect(resolveDefaultBinaries()).toEqual({})

    const nonJsFile = path.join(directory, 'script.ts')
    fs.writeFileSync(nonJsFile, '', 'utf8')
    process.argv[1] = nonJsFile
    expect(resolveDefaultBinaries()).toEqual({})

    const jsDirectory = path.join(directory, 'cli')
    fs.mkdirSync(jsDirectory, { recursive: true })
    const jsFile = path.join(jsDirectory, 'bin.js')
    fs.writeFileSync(jsFile, '', 'utf8')
    process.argv[1] = jsFile
    expect(resolveDefaultBinaries()).toEqual({ famlrBin: jsFile })

    store.threads.save({
      key: 'feishu:eval-empty-fin',
      ref: { source: 'feishu', id: 'eval-empty-fin' },
      subscriptions: [],
      pending: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      meta: {},
      evaluating: {
        id: 'eval_1',
        threadKey: 'feishu:eval-empty-fin',
        triggerIds: ['t1'],
        startedAt: '2026-01-01T00:00:00.000Z',
        deadlineAt: '2026-01-01T00:00:05.000Z',
        attempts: 0,
        finishedAt: '',
      },
    })
    expect(findEarliestEvalDeadlineMs(store)).toBe(Date.parse('2026-01-01T00:00:05.000Z'))

    const defaultPolicy = PolicyConfigSchema.parse({})
    logDomainEvent({
      type: 'ticket.created',
      ticketId: 't_1',
      slug: 'slug-1',
      at: '2026-01-01T00:00:00.000Z',
    }, () => defaultPolicy)

    store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: 'echo',
      mode: 'auto',
      enabled: true,
      config: {},
    })
    expect(resolveDefaultBlockedAlertChannel(store, () => PolicyConfigSchema.parse({ ownerOpenId: '' }))).toBeUndefined()

    store.sources.save({
      id: 'custom-src',
      title: 'Custom',
      kind: 'daemon',
      command: 'echo',
      mode: 'auto',
      enabled: true,
      config: { ownerOpenId: 'ou_custom' },
    })
    expect(resolveDefaultBlockedAlertChannel(store, () => PolicyConfigSchema.parse({}))).toEqual({
      source: 'custom-src',
      thread: { source: 'custom-src', id: 'ou_custom' },
      meta: { ownerOpenId: 'ou_custom' },
    })

    const host = createTerminalHostForConfig({ famlrHome: directory, defaultCwd: directory })
    expect(host).toBeDefined()
  })

  it('covers daemon/daemon.ts uncovered env/default options, goal.auto_paused, syncMainPolicy rejection, and cleanupOnFailedStart', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-daemon-gap-')
    process.env.FAMLR_HOME = famlrHome

    const environmentDaemon = new FamlrDaemon({})
    expect(environmentDaemon.famlrHome).toBe(famlrHome)

    const failHome = makeTemporaryDirectory('famlr-daemon-fail-')
    const badDatabasePath = path.join(failHome, 'bad.db')
    fs.mkdirSync(badDatabasePath)
    const failDaemon = new FamlrDaemon({
      famlrHome: failHome,
      dbPath: badDatabasePath,
      host: new MockTerminalHost(),
    })
    await expect(failDaemon.start()).rejects.toThrow()

    const liveHome = makeTemporaryDirectory('famlr-daemon-live-')
    const host = new MockTerminalHost()
    const daemon = new FamlrDaemon({
      famlrHome: liveHome,
      host,
      evalWindowMs: 20,
      passIntervalMs: 5000,
      detectInstalledDrivers: () => new Set(['claude']),
    })
    runningDaemons.push(daemon)
    await daemon.start()
    daemon.store.sources.save({
      id: 'local',
      title: 'Local',
      kind: 'daemon',
      command: 'echo',
      mode: 'auto',
      enabled: true,
      config: {},
    })

    const client = new BusClient(daemon.socketPath, fs.readFileSync(daemon.busTokenPath, 'utf8').trim())
    const goal = await client.createGoal({
      title: 'Auto Pause Goal',
      slug: 'auto-pause-goal',
    })
    for (let index = 1; index <= 3; index += 1) {
      const submitted = await client.submitTrigger({
        source: 'local',
        actor: { source: 'local', id: 'owner' },
        threads: [{ source: 'local', id: `th-d-fail-${index}` }],
        isOwner: true,
        addressed: 'direct',
        strength: 'explicit',
        text: `fail-${index}`,
        meta: { goalId: goal.id },
      })
      expect(submitted.status).toBe('stored')
      const dec = await client.rpc<{ ticketId: string }>({
        method: 'route',
        triggerId: submitted.id,
        outcome: { kind: 'accept', title: `Fail ${index}`, scope: 's' },
      })
      const tkt = daemon.store.tickets.get(dec.ticketId)!
      daemon.engine.assignmentStarted(tkt.id, tkt.assignments[0].id)
      daemon.engine.report(tkt.id, { state: 'failed', summary: 'boom', at: `2026-01-01T00:00:1${index}.000Z` })
    }
    expect(daemon.store.goals.get(goal.id)?.status).toBe('paused')

    vi.spyOn(daemon.sessionManager, 'syncMainPolicy').mockRejectedValueOnce(new Error('sync failed'))
    await client.rpc({ method: 'configure', target: 'policy', policy: { maxWorkers: 2 } })
    await sleep(30)
  })

  it('covers web/server.ts uncovered static relativePath, non-Error SSE pushOverview, and stop reason branches', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-web-gap-')
    const webDirectory = makeTemporaryDirectory('famlr-web-assets-')
    fs.writeFileSync(path.join(webDirectory, 'index.html'), '<html>ok</html>', 'utf8')

    const daemon = new FamlrDaemon({
      famlrHome,
      host: new MockTerminalHost(),
      evalWindowMs: 20,
      passIntervalMs: 5000,
    })
    runningDaemons.push(daemon)
    await daemon.start()
    daemon.store.sources.save({
      id: 'local',
      title: 'Local',
      kind: 'daemon',
      command: 'echo',
      mode: 'auto',
      enabled: true,
      config: {},
    })

    const web = await startWebServer({ famlrHome, webDir: webDirectory, port: 0 })
    runningWebServers.push(web)

    const client = new BusClient(daemon.socketPath, fs.readFileSync(daemon.busTokenPath, 'utf8').trim())
    const submitted = await client.submitTrigger({
      source: 'local',
      actor: { source: 'local', id: 'owner' },
      threads: [{ source: 'local', id: 'th-web-stop' }],
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      text: 'web stop',
    })
    const dec = await client.rpc<{ ticketId: string }>({
      method: 'route',
      triggerId: submitted.id,
      outcome: { kind: 'accept', title: 'Web Stop', scope: 's' },
    })
    const stopResponse = await httpRequest({
      url: `${web.url}/api/tickets/${dec.ticketId}/stop`,
      method: 'POST',
      body: { reason: ' '.repeat(3) },
    })
    expect(stopResponse.status).toBe(200)

    vi.spyOn(BusClient.prototype, 'rpc').mockRejectedValueOnce('plain-string-error')
    const sseBody = await new Promise<string>((resolve, reject) => {
      const request = http.get(`${web.url}/api/events`, (response) => {
        let data = ''
        response.on('data', (chunk: Buffer) => {
          data += chunk.toString()
          if (data.includes('event: error')) {
            request.destroy()
            resolve(data)
          }
        })
      })
      request.on('error', (error) => {
        if (!String(error).includes('socket hang up')) {
          reject(error)
        }
      })
    })
    expect(sseBody).toContain('plain-string-error')
  })
})
