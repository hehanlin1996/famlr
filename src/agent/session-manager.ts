import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  key,
  latestAssignment,
  liveTicket,
  runningAssignment,
  type AssessorPort,
  type Assignment,
  type Candidate,
  type ChannelRef,
  type EngineForExecutor,
  type EngineForMain,
  type ExecutorPort,
  type OutboxPort,
  type Ticket,
  type Trigger,
} from '../core/index.ts'
import { Later, type EffectsQueue, type PolicyConfig, type SqliteStore } from '../store/index.ts'
import type { AgentDriver, DriverKind } from './driver.ts'
import {
  composeExecutorPrompt,
  composeMainPrompt,
  formatCandidateEnvelope,
  formatWorkerEnvelope,
} from './prompt-composer.ts'
import type { AgentPaneState, TerminalHost } from './terminal-host.ts'

export interface HookEvent {
  agentName: string
  event: string
  sessionId?: string
  at?: string
}

export interface SessionManagerOptions {
  engine: EngineForMain & EngineForExecutor
  store: SqliteStore
  effects: EffectsQueue
  outbox: OutboxPort
  host: TerminalHost
  drivers: Record<DriverKind, AgentDriver>
  wikiDir: string
  famlrHome?: string
  runtimeDir: string
  socketPath: string
  defaultCwd: string
  getPolicy: () => PolicyConfig
  now?: () => string
  blockedAlertChannel?: () => ChannelRef | undefined
  mcpCommand?: string
  mcpArgs?: string[]
  famlrBin?: string
}

interface PendingDelivery {
  role: 'main' | 'executor'
  text: string
  evalId?: string
  ticketId?: string
  assignmentId?: string
  inputIds?: string[]
}

interface StartPayload {
  ticketId: string
  assignmentId: string
  resume?: boolean
}

interface DeliverPayload {
  ticketId: string
  inputIds: string[]
}

interface StopPayload {
  ticketId: string
  reason?: string
}

/**
 * Tracks active worker slots: `maxWorkers` normal slots plus 1 reserved owner-wake priority slot.
 */
export class WorkerSlots {
  private readonly getMaxWorkers: () => number
  private readonly normal = new Set<string>()
  private priorityTicketId?: string

  constructor(getMaxWorkers: () => number) {
    this.getMaxWorkers = getMaxWorkers
  }

  has(ticketId: string): boolean {
    return this.normal.has(ticketId) || this.priorityTicketId === ticketId
  }

  acquire(ticketId: string, isOwnerWake: boolean): boolean {
    if (this.has(ticketId)) {
      return true
    }
    if (this.normal.size < this.getMaxWorkers()) {
      this.normal.add(ticketId)
      return true
    }
    if (isOwnerWake && this.priorityTicketId === undefined) {
      this.priorityTicketId = ticketId
      return true
    }
    return false
  }

  release(ticketId: string): void {
    this.normal.delete(ticketId)
    if (this.priorityTicketId === ticketId) {
      this.priorityTicketId = undefined
    }
  }

  snapshot(): { normal: string[]; priority?: string } {
    return { normal: [...this.normal], priority: this.priorityTicketId }
  }
}

function workerAgentName(ticketId: string): string {
  return `worker-${ticketId}`
}

function ticketIdFromAgentName(agentName: string): string | undefined {
  return agentName.startsWith('worker-') ? agentName.slice('worker-'.length) : undefined
}

function findSavedSessionId(ticket: Ticket): string | undefined {
  for (let i = ticket.assignments.length - 1; i >= 0; i -= 1) {
    const sid = ticket.assignments[i].sessionId
    if (sid) return sid
  }
  return undefined
}

function isIdleCloseableState(ticket: Ticket): boolean {
  if (!liveTicket(ticket)) {
    return true
  }
  const latest = latestAssignment(ticket)
  const reportState = latest?.report?.state
  return (
    reportState === 'waiting' ||
    reportState === 'ready' ||
    reportState === 'blocked' ||
    reportState === 'failed' ||
    reportState === 'dropped'
  )
}

/**
 * Coordinates `famlr-main` and per-ticket Executor panes across `TerminalHost`, `AgentDriver`,
 * `EffectsQueue`, and `Engine`.
 */
export class SessionManager implements AssessorPort, ExecutorPort {
  readonly slots: WorkerSlots
  private readonly opts: SessionManagerOptions
  private readonly now: () => string
  private readonly cancelledEvals = new Set<string>()
  private readonly pendingMessages = new Map<string, PendingDelivery[]>()
  private readonly activeTurns = new Map<string, PendingDelivery[]>()
  private readonly blockedAlerted = new Set<string>()
  private readonly lastObservedState = new Map<string, AgentPaneState>()
  private readonly agentLocks = new Map<string, Promise<void>>()

  constructor(opts: SessionManagerOptions) {
    this.opts = opts
    this.now = opts.now ?? (() => new Date().toISOString())
    this.slots = new WorkerSlots(() => this.opts.getPolicy().maxWorkers)
    this.registerEffectHandlers()
  }

  private get famlrHome(): string {
    return this.opts.famlrHome ?? path.dirname(this.opts.wikiDir)
  }

  private withAgentLock<T>(agentName: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.agentLocks.get(agentName) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.catch(() => {}).then(() => gate)
    this.agentLocks.set(agentName, tail)
    return prev
      .catch(() => {})
      .then(fn)
      .finally(() => {
        release()
        if (this.agentLocks.get(agentName) === tail) {
          this.agentLocks.delete(agentName)
        }
      })
  }

  private registerEffectHandlers(): void {
    this.opts.effects.handle('assessor.deliver', async (payload) => {
      await this.handleDeliverCandidate(payload as Candidate)
    })

    this.opts.effects.handle(
      'executor.start',
      async (payload) => {
        await this.handleStartTicket(payload as StartPayload)
      },
      { concurrency: 4 },
    )

    this.opts.effects.handle(
      'executor.deliver',
      async (payload) => {
        await this.handleDeliverInputs(payload as DeliverPayload)
      },
      { concurrency: 4 },
    )

    this.opts.effects.handle(
      'executor.stop',
      async (payload) => {
        await this.handleStopTicket(payload as StopPayload)
      },
      { concurrency: 4 },
    )
  }

  // --- AssessorPort ---

  enqueue(candidate: Candidate): void {
    this.cancelledEvals.delete(candidate.evalId)
    this.opts.effects.enqueue('assessor.deliver', candidate.evalId, candidate)
  }

  cancel(evalId: string): void {
    this.cancelledEvals.add(evalId)
  }

  // --- ExecutorPort ---

  startTicket(ticketId: string, assignmentId: string): void {
    this.opts.effects.enqueue('executor.start', ticketId, { ticketId, assignmentId })
  }

  deliverInputs(ticketId: string, inputIds: string[]): void {
    this.opts.effects.enqueue('executor.deliver', ticketId, { ticketId, inputIds })
  }

  stopTicket(ticketId: string, reason?: string): void {
    this.opts.effects.enqueue('executor.stop', ticketId, { ticketId, reason })
  }

  resumeTicket(ticketId: string, assignmentId: string): void {
    this.opts.effects.enqueue('executor.start', ticketId, { ticketId, assignmentId, resume: true })
  }

  // --- Effect Handlers ---

  private async handleDeliverCandidate(candidate: Candidate): Promise<void> {
    await this.withAgentLock('famlr-main', async () => {
      if (this.cancelledEvals.has(candidate.evalId)) {
        return
      }
      const triggers: Trigger[] = []
      for (const id of candidate.triggerIds) {
        const t = this.opts.store.triggers.get(id)
        if (t) triggers.push(t)
      }
      const text = formatCandidateEnvelope(candidate, triggers)
      await this.ensureMainPane()
      await this.deliverOrQueue('famlr-main', {
        role: 'main',
        text,
        evalId: candidate.evalId,
      })
    })
  }

  private async handleStartTicket(payload: StartPayload): Promise<void> {
    const agentName = workerAgentName(payload.ticketId)
    await this.withAgentLock(agentName, async () => {
      const ticket = this.opts.store.tickets.get(payload.ticketId)
      if (!ticket || !liveTicket(ticket)) {
        return
      }
      const assignment =
        ticket.assignments.find((a) => a.id === payload.assignmentId) ?? latestAssignment(ticket)
      if (!assignment) {
        return
      }

      const undeliveredSet = new Set(ticket.undelivered)
      const pendingInputs = ticket.inputs.filter((i) => undeliveredSet.has(i.id))
      const isOwnerWake = pendingInputs.some((i) => i.isOwner)

      if (!this.slots.acquire(ticket.id, isOwnerWake)) {
        throw new Later(1000)
      }

      try {
        const resumeSessionId = findSavedSessionId(ticket)
        const pane = await this.ensureWorkerPane(ticket, assignment, resumeSessionId)

        this.persistAssignmentPane(ticket.id, assignment.id, pane.paneId, pane.sessionId)
        if (assignment.state === 'queued') {
          this.opts.engine.assignmentStarted(ticket.id, assignment.id)
        }

        const recoveryNote = payload.resume ? 'Resumed assignment; review state and continue.' : undefined
        const envelope = formatWorkerEnvelope(ticket, assignment, pendingInputs, recoveryNote)
        await this.deliverOrQueue(agentName, {
          role: 'executor',
          text: envelope,
          ticketId: ticket.id,
          assignmentId: assignment.id,
          inputIds: pendingInputs.map((i) => i.id),
        })
      } catch (error) {
        this.handleWorkerDeliveryError(ticket.id, assignment.id, error)
        throw error
      }
    })
  }

  private handleWorkerDeliveryError(ticketId: string, assignmentId: string, error: unknown): void {
    if (!(error instanceof Later)) {
      this.slots.release(ticketId)
      this.opts.engine.deliveryFailed(
        ticketId,
        assignmentId,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  private async handleDeliverInputs(payload: DeliverPayload): Promise<void> {
    const agentName = workerAgentName(payload.ticketId)
    await this.withAgentLock(agentName, async () => {
      const ticket = this.opts.store.tickets.get(payload.ticketId)
      if (!ticket || !liveTicket(ticket)) {
        return
      }
      const assignment = latestAssignment(ticket)
      if (!assignment) {
        return
      }

      const alreadyQueued = new Set(
        (this.pendingMessages.get(agentName) ?? []).flatMap((m) => m.inputIds ?? []),
      )
      const idSet = new Set([...ticket.undelivered, ...payload.inputIds])
      const inputs = ticket.inputs.filter((i) => idSet.has(i.id) && !alreadyQueued.has(i.id))
      if (inputs.length === 0) {
        return
      }

      const isOwnerWake = inputs.some((i) => i.isOwner)
      if (!this.slots.acquire(ticket.id, isOwnerWake)) {
        throw new Later(1000)
      }

      try {
        const state = await this.opts.host.getAgentState(agentName)
        if (state === 'missing') {
          const resumeSessionId = findSavedSessionId(ticket)
          const pane = await this.ensureWorkerPane(ticket, assignment, resumeSessionId)
          this.persistAssignmentPane(ticket.id, assignment.id, pane.paneId, pane.sessionId)
          if (assignment.state === 'queued') {
            this.opts.engine.assignmentStarted(ticket.id, assignment.id)
          }
        }

        const envelope = formatWorkerEnvelope(ticket, assignment, inputs)
        await this.deliverOrQueue(agentName, {
          role: 'executor',
          text: envelope,
          ticketId: ticket.id,
          assignmentId: assignment.id,
          inputIds: inputs.map((i) => i.id),
        })
      } catch (error) {
        this.handleWorkerDeliveryError(ticket.id, assignment.id, error)
        throw error
      }
    })
  }

  private async handleStopTicket(payload: StopPayload): Promise<void> {
    const agentName = workerAgentName(payload.ticketId)
    await this.withAgentLock(agentName, async () => {
      const info = await this.opts.host.getAgentInfo?.(agentName)
      if (info?.paneId) {
        await this.opts.host.closePane(info.paneId)
      }
      this.pendingMessages.delete(agentName)
      this.activeTurns.delete(agentName)
      this.blockedAlerted.delete(agentName)
      this.slots.release(payload.ticketId)
    })
  }

  // --- Pane Creation & Persistence ---

  private getDriver(kindName: string): AgentDriver {
    if (kindName === 'codex') {
      return this.opts.drivers.codex
    }
    return this.opts.drivers.claude
  }

  private async ensureMainPane(): Promise<void> {
    const state = await this.opts.host.getAgentState('famlr-main')
    if (state !== 'missing') {
      return
    }
    fs.mkdirSync(this.opts.wikiDir, { recursive: true })
    const policy = this.opts.getPolicy()
    const driver = this.getDriver(policy.defaultMainDriver)
    const sessionId = randomUUID()
    const launch = driver.prepareLaunch({
      agentName: 'famlr-main',
      role: 'main',
      famlrHome: this.famlrHome,
      runtimeDir: path.join(this.opts.runtimeDir, 'famlr-main'),
      socketPath: this.opts.socketPath,
      mcpCommand: this.opts.mcpCommand,
      mcpArgs: this.opts.mcpArgs,
      famlrBin: this.opts.famlrBin,
      systemPrompt: composeMainPrompt(this.opts.wikiDir, policy, { famlrHome: this.famlrHome }),
      sessionId,
      cwd: this.opts.wikiDir,
    })

    const pane = await this.opts.host.ensureAgentPane({
      agentName: 'famlr-main',
      kind: launch.herdrKind,
      cwd: this.opts.wikiDir,
      args: launch.args,
      env: launch.env,
    })
    await this.opts.host.reportMetadata(pane.paneId, {
      title: 'famlr-main',
      displayAgent: 'Famlr Main',
    })
  }

  private async ensureWorkerPane(
    ticket: Ticket,
    assignment: Assignment,
    resumeSessionId?: string,
  ) {
    const agentName = workerAgentName(ticket.id)
    const policy = this.opts.getPolicy()
    const driverName = assignment.driver ?? policy.defaultExecutorDriver
    const driver = this.getDriver(driverName)
    const cwd = assignment.cwd ?? path.join(this.famlrHome, 'work', `${ticket.id}-${ticket.slug}`)
    fs.mkdirSync(cwd, { recursive: true })
    const sessionId = resumeSessionId ? undefined : randomUUID()

    const launch = driver.prepareLaunch({
      agentName,
      role: 'executor',
      ticketId: ticket.id,
      famlrHome: this.famlrHome,
      runtimeDir: path.join(this.opts.runtimeDir, agentName),
      socketPath: this.opts.socketPath,
      mcpCommand: this.opts.mcpCommand,
      mcpArgs: this.opts.mcpArgs,
      famlrBin: this.opts.famlrBin,
      systemPrompt: composeExecutorPrompt(this.opts.wikiDir, ticket, policy, { famlrHome: this.famlrHome }),
      resumeSessionId,
      sessionId,
      model: assignment.model,
      cwd,
    })

    const pane = await this.opts.host.ensureAgentPane({
      agentName,
      kind: launch.herdrKind,
      cwd,
      args: launch.args,
      env: launch.env,
    })
    await this.opts.host.reportMetadata(pane.paneId, {
      title: `${ticket.slug} (${ticket.id})`,
      displayAgent: `Executor ${ticket.slug}`,
      tokens: { ticket: ticket.id },
    })
    return { ...pane, sessionId: pane.sessionId ?? sessionId }
  }

  private persistAssignmentPane(
    ticketId: string,
    assignmentId: string,
    paneId: string,
    sessionId?: string,
  ): void {
    this.opts.store.atomic(() => {
      const ticket = this.opts.store.tickets.get(ticketId)
      if (!ticket) return
      const assignment = ticket.assignments.find((a) => a.id === assignmentId)
      if (!assignment) return
      assignment.paneId = paneId
      if (sessionId) {
        assignment.sessionId = sessionId
      }
      this.opts.store.tickets.save(ticket)
    })
  }

  private persistAgentSessionId(ticketId: string, sessionId: string): void {
    this.opts.store.atomic(() => {
      const ticket = this.opts.store.tickets.get(ticketId)
      if (!ticket) return
      const assignment = latestAssignment(ticket)
      if (!assignment) return
      assignment.sessionId = sessionId
      this.opts.store.tickets.save(ticket)
    })
  }

  // --- Prompt Delivery, Coalescing, Hooks & Polling ---

  private async deliverOrQueue(agentName: string, delivery: PendingDelivery): Promise<boolean> {
    let state = await this.opts.host.getAgentState(agentName)
    this.lastObservedState.set(agentName, state)

    if (state === 'missing' && delivery.role === 'main') {
      await this.ensureMainPane()
      state = await this.opts.host.getAgentState(agentName)
      this.lastObservedState.set(agentName, state)
    }

    if (state === 'working') {
      this.pushPending(agentName, delivery)
      return false
    }

    if (state === 'blocked') {
      this.pushPending(agentName, delivery)
      this.emitBlockedAlert(agentName, delivery.ticketId)
      return false
    }

    if (state === 'missing') {
      throw new Error(`Agent ${agentName} pane is missing`)
    }

    const queued = this.pendingMessages.get(agentName) ?? []
    this.pendingMessages.delete(agentName)
    const batch = [...queued, delivery]
    await this.submitBatch(agentName, batch)
    return true
  }

  private pushPending(agentName: string, delivery: PendingDelivery): void {
    const list = this.pendingMessages.get(agentName) ?? []
    list.push(delivery)
    this.pendingMessages.set(agentName, list)
  }

  private async submitBatch(agentName: string, batch: PendingDelivery[]): Promise<void> {
    const combinedText = batch.map((item) => item.text).join('\n\n---\n\n')
    await this.opts.host.submitPrompt(agentName, combinedText)
    this.lastObservedState.set(agentName, 'working')
    this.blockedAlerted.delete(agentName)

    const existingActive = this.activeTurns.get(agentName) ?? []
    this.activeTurns.set(agentName, [...existingActive, ...batch])

    for (const item of batch) {
      if (item.role === 'main' && item.evalId) {
        this.opts.engine.candidateDelivered(item.evalId)
      }
      if (item.role === 'executor' && item.ticketId && item.assignmentId && item.inputIds?.length) {
        this.opts.engine.inputsDelivered(item.ticketId, item.assignmentId, item.inputIds)
      }
    }
  }

  private emitBlockedAlert(agentName: string, ticketId?: string): void {
    if (this.blockedAlerted.has(agentName)) {
      return
    }
    this.blockedAlerted.add(agentName)

    const resolvedTicketId = ticketId ?? ticketIdFromAgentName(agentName)
    const ticket = resolvedTicketId ? this.opts.store.tickets.get(resolvedTicketId) : undefined
    const channel = ticket?.channels[0] ?? this.opts.blockedAlertChannel?.()
    if (!channel) {
      return
    }

    const at = this.now()
    const attach = this.opts.host.attachCommand(agentName).join(' ')
    this.opts.outbox.enqueue({
      idempotencyKey: key('blocked', agentName, at),
      ticketId: resolvedTicketId,
      channel,
      kind: 'attention',
      text: `Agent ${agentName} is blocked waiting for interactive approval/input. Attach with: ${attach}`,
      at,
    })
  }

  /**
   * Delivers a notice or relay message to the `famlr-main` coordinator pane.
   */
  async deliverMainNotice(text: string): Promise<void> {
    await this.withAgentLock('famlr-main', async () => {
      await this.ensureMainPane()
      await this.deliverOrQueue('famlr-main', {
        role: 'main',
        text,
      })
    })
  }

  /**
   * Handles a turn-end or lifecycle hook event (e.g. from `famlr internal hook-event`).
   */
  async onHookEvent(event: HookEvent): Promise<void> {
    await this.withAgentLock(event.agentName, async () => {
      const ticketId = ticketIdFromAgentName(event.agentName)
      if (ticketId && event.sessionId) {
        this.persistAgentSessionId(ticketId, event.sessionId)
      }

      const state = await this.opts.host.getAgentState(event.agentName)
      this.lastObservedState.set(event.agentName, state)

      if (state === 'blocked') {
        this.emitBlockedAlert(event.agentName, ticketId)
        return
      }
      if (state === 'working') {
        return
      }

      if (event.event === 'stop' || event.event === 'idle' || event.event === 'turn_end') {
        await this.completeTurnAndFlush(event.agentName)
      }
    })
  }

  /**
   * Fallback liveness/settle poll when hooks are unavailable or delayed.
   */
  async pollAgents(): Promise<void> {
    const agents = new Set<string>([
      ...this.activeTurns.keys(),
      ...this.pendingMessages.keys(),
    ])
    for (const agentName of agents) {
      await this.withAgentLock(agentName, async () => {
        const prev = this.lastObservedState.get(agentName)
        const next = await this.opts.host.getAgentState(agentName)
        this.lastObservedState.set(agentName, next)

        if (next === 'missing') {
          const ticketId = ticketIdFromAgentName(agentName)
          if (ticketId) {
            this.slots.release(ticketId)
            this.activeTurns.delete(agentName)
            this.pendingMessages.delete(agentName)
            const ticket = this.opts.store.tickets.get(ticketId)
            const running = ticket ? runningAssignment(ticket) : undefined
            if (running) {
              this.opts.engine.assignmentInterrupted(ticketId, running.id)
            }
          } else if (agentName === 'famlr-main') {
            const pending = this.pendingMessages.get(agentName)
            if (pending && pending.length > 0) {
              await this.ensureMainPane()
              this.pendingMessages.delete(agentName)
              await this.submitBatch(agentName, pending)
            }
          }
          return
        }

        if (next === 'blocked') {
          this.emitBlockedAlert(agentName, ticketIdFromAgentName(agentName))
          return
        }
        if (prev === 'working' && (next === 'idle' || next === 'done')) {
          await this.completeTurnAndFlush(agentName)
        }
      })
    }
  }

  private async completeTurnAndFlush(agentName: string): Promise<void> {
    const active = this.activeTurns.get(agentName) ?? []
    this.activeTurns.delete(agentName)
    this.blockedAlerted.delete(agentName)

    for (const item of active) {
      if (item.role === 'executor' && item.ticketId) {
        if (item.inputIds && item.inputIds.length > 0) {
          this.opts.engine.inputsRead(item.ticketId, item.inputIds)
        }
        if (item.assignmentId) {
          this.opts.engine.turnEnded(item.ticketId, item.assignmentId)
        }
      }
    }

    const pending = this.pendingMessages.get(agentName)
    if (pending && pending.length > 0) {
      this.pendingMessages.delete(agentName)
      await this.submitBatch(agentName, pending)
      return
    }

    const ticketId = ticketIdFromAgentName(agentName)
    if (ticketId) {
      const ticket = this.opts.store.tickets.get(ticketId)
      if (ticket && isIdleCloseableState(ticket)) {
        await this.closeWorkerPane(ticketId)
      }
    }
  }

  private async closeWorkerPane(ticketId: string): Promise<void> {
    const agentName = workerAgentName(ticketId)
    const info = await this.opts.host.getAgentInfo?.(agentName)
    const ticket = this.opts.store.tickets.get(ticketId)
    const latest = ticket ? latestAssignment(ticket) : undefined
    const paneId = info?.paneId ?? latest?.paneId
    if (info?.sessionId && !latest?.sessionId) {
      this.persistAgentSessionId(ticketId, info.sessionId)
    }
    if (paneId) {
      await this.opts.host.closePane(paneId)
    }
    this.slots.release(ticketId)
  }

  /**
   * Startup reconciliation: marks any `running` assignment whose Herdr pane is `missing` as `interrupted`.
   */
  async reconcileInterruptedAssignments(): Promise<void> {
    for (const ticket of this.opts.store.tickets.list()) {
      if (!liveTicket(ticket)) continue
      const latest = latestAssignment(ticket)
      if (!latest || latest.state !== 'running') continue
      const agentName = workerAgentName(ticket.id)
      const state = await this.opts.host.getAgentState(agentName)
      if (state === 'missing') {
        this.slots.release(ticket.id)
        this.opts.engine.assignmentInterrupted(ticket.id, latest.id)
      } else {
        const isOwnerWake = ticket.inputs.some((i) => i.isOwner && !i.readAt)
        this.slots.acquire(ticket.id, isOwnerWake)
        this.lastObservedState.set(agentName, state)
        if (state === 'working' || state === 'blocked') {
          this.activeTurns.set(agentName, [
            {
              role: 'executor',
              text: '',
              ticketId: ticket.id,
              assignmentId: latest.id,
            },
          ])
        }
      }
    }
  }
}
