import type { AssessorPort, Assignment, Candidate, ChannelReference, EngineForExecutor, EngineForMain, ExecutorPort, OutboxPort, Ticket, Trigger } from '../core/index.ts'
import type { EffectsQueue, PolicyConfig, SqliteStore } from '../store/index.ts'
import type { AgentDriver, DriverKind } from './driver.ts'
import type { AgentPaneState, PaneInfo, TerminalHost } from './terminal-host.ts'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  isLiveTicket,
  key,
  latestAssignment,
  logStderr,
  runningAssignment,
} from '../core/index.ts'
import { Later } from '../store/index.ts'
import {
  asDriverKind,
  detectInstalledDrivers,
  resolveAvailableExecutorDrivers,
  resolveExecutorModel,
} from './driver.ts'
import {
  composeExecutorPrompt,
  composeMainPrompt,
  formatCandidateEnvelope,
  formatWorkerEnvelope,
} from './prompt-composer.ts'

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
  blockedAlertChannel?: () => ChannelReference | undefined
  mcpCommand?: string
  mcpArgs?: string[]
  famlrBin?: string
  mainBusToken?: string
  executorBusToken?: string
  detectInstalledDrivers?: () => ReadonlySet<DriverKind>
}

interface PendingDelivery {
  role: 'main' | 'executor'
  text: string
  evalId?: string
  triggerId?: string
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function attachmentDedupeKey(attachment: unknown): string {
  if (isPlainRecord(attachment) && typeof attachment.localPath === 'string' && attachment.localPath !== '') {
    return `localPath:${attachment.localPath}`
  }
  return JSON.stringify(attachment)
}

function appendUniqueStrings(target: string[], seen: Set<string>, items: readonly unknown[]): void {
  for (const item of items) {
    if (typeof item !== 'string' || item === '' || seen.has(item)) {
      continue
    }
    seen.add(item)
    target.push(item)
  }
}

function mergeContextFields(existing: unknown, incoming: unknown): unknown {
  if (isPlainRecord(existing) && isPlainRecord(incoming)) {
    return { ...existing, ...incoming }
  }
  if (Array.isArray(existing) && Array.isArray(incoming)) {
    const seen = new Set<string>()
    const merged: string[] = []
    appendUniqueStrings(merged, seen, existing)
    appendUniqueStrings(merged, seen, incoming)
    return merged
  }
  return incoming
}

function appendUniqueAttachments(target: unknown[], seenKeys: Set<string>, items: readonly unknown[]): void {
  for (const attachment of items) {
    const dedupeKey = attachmentDedupeKey(attachment)
    if (seenKeys.has(dedupeKey)) {
      continue
    }
    seenKeys.add(dedupeKey)
    target.push(attachment)
  }
}

interface TriggerMetaAccumulator {
  target: Record<string, unknown>
  attachments: unknown[]
  seenAttachmentKeys: Set<string>
}

function mergeTriggerMetaRecord(accumulator: TriggerMetaAccumulator, incoming: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(incoming)) {
    if (field === 'attachments') {
      if (Array.isArray(value)) {
        appendUniqueAttachments(accumulator.attachments, accumulator.seenAttachmentKeys, value)
      }
      continue
    }
    if (field === 'contextFields' && Object.hasOwn(accumulator.target, 'contextFields')) {
      accumulator.target.contextFields = mergeContextFields(accumulator.target.contextFields, value)
      continue
    }
    accumulator.target[field] = value
  }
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

  snapshot(): { normal: string[], priority?: string } {
    return { normal: [...this.normal], priority: this.priorityTicketId }
  }
}

function workerAgentName(ticketId: string): string {
  return `worker-${ticketId}`
}

function ticketIdFromAgentName(agentName: string): string | undefined {
  return agentName.startsWith('worker-') ? agentName.slice('worker-'.length) : undefined
}

function shouldQueueForState(state: AgentPaneState, activeTurnCount: number): boolean {
  return state === 'working' || state === 'blocked' || (state === 'unknown' && activeTurnCount > 0)
}

interface MainLaunchSpec {
  driver: string
  model: string | null
  paneId?: string
}

function mainLaunchSpecPath(runtimeDirectory: string): string {
  return path.join(runtimeDirectory, 'famlr-main', 'launch.json')
}

function readMainLaunchSpec(runtimeDirectory: string): MainLaunchSpec | undefined {
  const filePath = mainLaunchSpecPath(runtimeDirectory)
  if (!fs.existsSync(filePath)) {
    return undefined
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object') {
      return undefined
    }
    const record = parsed as Record<string, unknown>
    if (typeof record.driver !== 'string') {
      return undefined
    }
    return {
      driver: record.driver,
      model: typeof record.model === 'string' ? record.model : null,
      paneId: typeof record.paneId === 'string' ? record.paneId : undefined,
    }
  }
  catch {
    return undefined
  }
}

function writeMainLaunchSpec(runtimeDirectory: string, spec: MainLaunchSpec): void {
  const directory = path.join(runtimeDirectory, 'famlr-main')
  fs.mkdirSync(directory, { recursive: true })
  const target = mainLaunchSpecPath(runtimeDirectory)
  const temporaryPath = `${target}.tmp`
  fs.writeFileSync(temporaryPath, JSON.stringify(spec), 'utf8')
  fs.renameSync(temporaryPath, target)
}

function isMainSpecMismatched(
  saved: MainLaunchSpec | undefined,
  policy: PolicyConfig,
  paneId: string,
): boolean {
  if (!saved) {
    return true
  }
  if (saved.driver !== policy.defaultMainDriver) {
    return true
  }
  if (saved.model !== (policy.defaultMainModel ?? null)) {
    return true
  }
  return saved.paneId !== undefined && saved.paneId !== paneId
}

function findSavedSessionId(
  ticket: Ticket,
  driverName: DriverKind,
  defaultDriver: DriverKind,
): string | undefined {
  for (let index = ticket.assignments.length - 1; index >= 0; index -= 1) {
    const entry = ticket.assignments[index]
    const entryDriver = asDriverKind(entry.driver ?? defaultDriver) ?? 'claude'
    if (entryDriver !== driverName) {
      continue
    }
    if (entry.sessionId !== undefined && entry.sessionId !== '') {
      return entry.sessionId
    }
  }
  return undefined
}

const CLOSEABLE_REPORT_STATES = new Set(['waiting', 'ready', 'blocked', 'failed', 'dropped'])

function isIdleCloseableState(ticket: Ticket): boolean {
  if (!isLiveTicket(ticket)) {
    return true
  }
  const latest = latestAssignment(ticket)
  const reportState = latest?.report?.state
  return reportState !== undefined && CLOSEABLE_REPORT_STATES.has(reportState)
}

/**
 * Coordinates `famlr-main` and per-ticket Executor panes across `TerminalHost`, `AgentDriver`,
 * `EffectsQueue`, and `Engine`.
 */
export class SessionManager implements AssessorPort, ExecutorPort {
  private readonly opts: SessionManagerOptions
  private readonly now: () => string
  private readonly cancelledEvals = new Set<string>()
  private readonly pendingMessages = new Map<string, PendingDelivery[]>()
  private readonly activeTurns = new Map<string, PendingDelivery[]>()
  private readonly blockedAlerted = new Set<string>()
  private readonly lastObservedState = new Map<string, AgentPaneState>()
  private readonly agentLocks = new Map<string, Promise<void>>()
  private mainRecyclePending = false
  readonly slots: WorkerSlots

  constructor(options: SessionManagerOptions) {
    this.opts = options
    this.now = options.now ?? (() => new Date().toISOString())
    this.slots = new WorkerSlots(() => this.opts.getPolicy().maxWorkers)
    this.registerEffectHandlers()
  }

  private get famlrHome(): string {
    return this.opts.famlrHome ?? path.dirname(this.opts.wikiDir)
  }

  private getInstalledDrivers(): ReadonlySet<DriverKind> {
    return (this.opts.detectInstalledDrivers ?? detectInstalledDrivers)()
  }

  private async withAgentLock<T>(agentName: string, function_: () => Promise<T>): Promise<T> {
    const previous = this.agentLocks.get(agentName) ?? Promise.resolve()
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    const tail = (async () => {
      try {
        await previous
      }
      catch {
        // Ignore previous lock holder errors so subsequent callers can proceed.
      }
      await gate
    })()
    this.agentLocks.set(agentName, tail)
    try {
      try {
        await previous
      }
      catch {
        // Ignore previous lock holder errors before running this critical section.
      }
      return await function_()
    }
    finally {
      release()
      if (this.agentLocks.get(agentName) === tail) {
        this.agentLocks.delete(agentName)
      }
    }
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

  // --- Effect Handlers ---

  private async handleDeliverCandidate(candidate: Candidate): Promise<void> {
    await this.withAgentLock('famlr-main', async () => {
      if (this.cancelledEvals.has(candidate.evalId)) {
        return
      }
      const triggers: Trigger[] = []
      for (const id of candidate.triggerIds) {
        const t = this.opts.store.triggers.get(id)
        if (t)
          triggers.push(t)
      }
      const policy = this.opts.getPolicy()
      const availableDrivers = resolveAvailableExecutorDrivers(policy, this.getInstalledDrivers())
      const text = formatCandidateEnvelope(candidate, triggers, { availableDrivers })
      await this.ensureMainPane()
      await this.deliverOrQueue('famlr-main', {
        role: 'main',
        text,
        evalId: candidate.evalId,
        triggerId: candidate.triggerIds[0],
      })
    })
  }

  private async handleStartTicket(payload: StartPayload): Promise<void> {
    const agentName = workerAgentName(payload.ticketId)
    await this.withAgentLock(agentName, async () => {
      const ticket = this.opts.store.tickets.get(payload.ticketId)
      if (!ticket || !isLiveTicket(ticket)) {
        return
      }
      const assignment
        = ticket.assignments.find(a => a.id === payload.assignmentId) ?? latestAssignment(ticket)
      if (!assignment) {
        return
      }

      const undeliveredSet = new Set(ticket.undelivered)
      const pendingInputs = ticket.inputs.filter(index => undeliveredSet.has(index.id))
      const isOwnerWake = pendingInputs.some(index => index.isOwner)

      if (!this.slots.acquire(ticket.id, isOwnerWake)) {
        throw new Later(1000)
      }

      try {
        const pane = await this.ensureWorkerPane(ticket, assignment)

        this.persistAssignmentPane(ticket.id, assignment.id, pane)
        if (assignment.state === 'queued') {
          this.opts.engine.assignmentStarted(ticket.id, assignment.id)
        }

        const recoveryNote = payload.resume ? 'Resumed assignment; review state and continue.' : undefined
        const triggerMeta = this.resolveTriggerMeta(pendingInputs)
        const envelope = formatWorkerEnvelope(ticket, assignment, pendingInputs, recoveryNote, triggerMeta)
        await this.deliverOrQueue(agentName, {
          role: 'executor',
          text: envelope,
          ticketId: ticket.id,
          assignmentId: assignment.id,
          inputIds: pendingInputs.map(index => index.id),
        })
      }
      catch (error) {
        this.handleWorkerDeliveryError(ticket.id, assignment.id, error)
        throw error
      }
    })
  }

  private handleWorkerDeliveryError(ticketId: string, assignmentId: string, error: unknown): void {
    if ((error instanceof Later)) {
      return
    }

    this.slots.release(ticketId)
    this.opts.engine.deliveryFailed(
      ticketId,
      assignmentId,
      error instanceof Error ? error.message : String(error),
    )
  }

  private async handleDeliverInputs(payload: DeliverPayload): Promise<void> {
    const agentName = workerAgentName(payload.ticketId)
    await this.withAgentLock(agentName, async () => {
      const ticket = this.opts.store.tickets.get(payload.ticketId)
      if (!ticket || !isLiveTicket(ticket)) {
        return
      }
      const assignment = latestAssignment(ticket)
      if (!assignment) {
        return
      }

      const alreadyQueued = new Set(
        (this.pendingMessages.get(agentName) ?? []).flatMap(m => m.inputIds ?? []),
      )
      const idSet = new Set([...ticket.undelivered, ...payload.inputIds])
      const inputs = ticket.inputs.filter(index => idSet.has(index.id) && !alreadyQueued.has(index.id))
      if (inputs.length === 0) {
        return
      }

      const isOwnerWake = inputs.some(index => index.isOwner)
      if (!this.slots.acquire(ticket.id, isOwnerWake)) {
        throw new Later(1000)
      }

      try {
        const state = await this.opts.host.getAgentState(agentName)
        if (state === 'missing') {
          const pane = await this.ensureWorkerPane(ticket, assignment)
          this.persistAssignmentPane(ticket.id, assignment.id, pane)
          if (assignment.state === 'queued') {
            this.opts.engine.assignmentStarted(ticket.id, assignment.id)
          }
        }

        const triggerMeta = this.resolveTriggerMeta(inputs)
        const envelope = formatWorkerEnvelope(ticket, assignment, inputs, undefined, triggerMeta)
        await this.deliverOrQueue(agentName, {
          role: 'executor',
          text: envelope,
          ticketId: ticket.id,
          assignmentId: assignment.id,
          inputIds: inputs.map(index => index.id),
        })
      }
      catch (error) {
        this.handleWorkerDeliveryError(ticket.id, assignment.id, error)
        throw error
      }
    })
  }

  private async handleStopTicket(payload: StopPayload): Promise<void> {
    const agentName = workerAgentName(payload.ticketId)
    await this.withAgentLock(agentName, async () => {
      const info = await this.opts.host.getAgentInfo?.(agentName)
      if (info?.paneId !== undefined && info.paneId !== '') {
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
    if (kindName === 'agy') {
      return this.opts.drivers.agy
    }
    return this.opts.drivers.claude
  }

  private async closeMainPaneIfIdle(info: PaneInfo): Promise<boolean> {
    if (info.state === 'working' || info.state === 'blocked') {
      this.mainRecyclePending = true
      logStderr('session', 'main.recycle.deferred', { paneId: info.paneId, state: info.state })
      return false
    }
    const policy = this.opts.getPolicy()
    await this.opts.host.closePane(info.paneId)
    this.mainRecyclePending = false
    logStderr('session', 'main.recycled', {
      paneId: info.paneId,
      driver: policy.defaultMainDriver,
      model: policy.defaultMainModel ?? 'default',
    })
    return true
  }

  private async maybeRecycleMainAfterTurn(): Promise<void> {
    const info = await this.opts.host.getAgentInfo?.('famlr-main')
    if (!info || info.state === 'missing') {
      this.mainRecyclePending = false
      return
    }
    const saved = readMainLaunchSpec(this.opts.runtimeDir)
    if (this.mainRecyclePending || isMainSpecMismatched(saved, this.opts.getPolicy(), info.paneId)) {
      await this.closeMainPaneIfIdle(info)
    }
  }

  private async ensureMainPane(): Promise<void> {
    const info = await this.opts.host.getAgentInfo?.('famlr-main')
    if (info && info.state !== 'missing') {
      const saved = readMainLaunchSpec(this.opts.runtimeDir)
      if (!isMainSpecMismatched(saved, this.opts.getPolicy(), info.paneId)) {
        return
      }
      if (!(await this.closeMainPaneIfIdle(info))) {
        return
      }
    }
    else if (!this.opts.host.getAgentInfo) {
      const state = await this.opts.host.getAgentState('famlr-main')
      if (state !== 'missing') {
        return
      }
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
      busToken: this.opts.mainBusToken,
      mcpCommand: this.opts.mcpCommand,
      mcpArgs: this.opts.mcpArgs,
      famlrBin: this.opts.famlrBin,
      systemPrompt: composeMainPrompt(this.opts.wikiDir, policy, {
        famlrHome: this.famlrHome,
        sources: this.opts.store.sources.list(),
        installedDrivers: this.getInstalledDrivers(),
      }),
      sessionId,
      model: policy.defaultMainModel,
      cwd: this.opts.wikiDir,
    })

    const pane = await this.opts.host.ensureAgentPane({
      agentName: 'famlr-main',
      kind: launch.herdrKind,
      cwd: this.opts.wikiDir,
      args: launch.args,
      env: launch.env,
    })
    writeMainLaunchSpec(this.opts.runtimeDir, {
      driver: policy.defaultMainDriver,
      model: policy.defaultMainModel ?? null,
      paneId: pane.paneId,
    })
    await this.opts.host.reportMetadata(pane.paneId, {
      title: 'famlr-main',
      displayAgent: 'Famlr Main',
    })
  }

  private async ensureWorkerPane(
    ticket: Ticket,
    assignment: Assignment,
  ): Promise<PaneInfo & { driverName: DriverKind }> {
    const agentName = workerAgentName(ticket.id)
    const policy = this.opts.getPolicy()
    const defaultDriver = asDriverKind(policy.defaultExecutorDriver) ?? 'claude'
    const driverName = asDriverKind(assignment.driver ?? defaultDriver) ?? 'claude'
    const resumeSessionId = findSavedSessionId(ticket, driverName, defaultDriver)
    const driver = this.getDriver(driverName)
    const model = resolveExecutorModel(policy, driverName, assignment.model)
    const cwd = assignment.cwd ?? path.join(this.famlrHome, 'work', `${ticket.id}-${ticket.slug}`)
    fs.mkdirSync(cwd, { recursive: true })
    const sessionId = resumeSessionId !== undefined && resumeSessionId !== '' ? undefined : randomUUID()

    const launch = driver.prepareLaunch({
      agentName,
      role: 'executor',
      ticketId: ticket.id,
      famlrHome: this.famlrHome,
      runtimeDir: path.join(this.opts.runtimeDir, agentName),
      socketPath: this.opts.socketPath,
      busToken: this.opts.executorBusToken,
      mcpCommand: this.opts.mcpCommand,
      mcpArgs: this.opts.mcpArgs,
      famlrBin: this.opts.famlrBin,
      systemPrompt: composeExecutorPrompt(this.opts.wikiDir, ticket, policy, {
        famlrHome: this.famlrHome,
        sources: this.opts.store.sources.list(),
      }),
      resumeSessionId,
      sessionId,
      model,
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
      displayAgent: `Executor ${ticket.slug} (${driverName})`,
      tokens: { ticket: ticket.id, driver: driverName },
    })
    return { ...pane, sessionId: pane.sessionId ?? sessionId, driverName }
  }

  private resolveTriggerMeta(inputs: Array<{ triggerId?: string }>): Record<string, unknown> | undefined {
    const seenTriggerIds = new Set<string>()
    const accumulator: TriggerMetaAccumulator = {
      target: {},
      attachments: [],
      seenAttachmentKeys: new Set<string>(),
    }
    let hasMeta = false

    for (const input of inputs) {
      const triggerId = input.triggerId
      if (triggerId === undefined || triggerId === '' || seenTriggerIds.has(triggerId)) {
        continue
      }
      seenTriggerIds.add(triggerId)
      const trigger = this.opts.store.triggers.get(triggerId)
      if (!trigger?.meta) {
        continue
      }
      hasMeta = true
      mergeTriggerMetaRecord(accumulator, trigger.meta)
    }

    if (!hasMeta) {
      return undefined
    }
    if (accumulator.attachments.length > 0) {
      accumulator.target.attachments = accumulator.attachments
    }
    return accumulator.target
  }

  private persistAssignmentPane(
    ticketId: string,
    assignmentId: string,
    pane: { paneId: string, sessionId?: string, driverName?: DriverKind },
  ): void {
    this.opts.store.atomic(() => {
      const ticket = this.opts.store.tickets.get(ticketId)
      if (!ticket)
        return
      const assignment = ticket.assignments.find(a => a.id === assignmentId)
      if (!assignment)
        return
      assignment.paneId = pane.paneId
      if (pane.sessionId !== undefined && pane.sessionId !== '') {
        assignment.sessionId = pane.sessionId
      }
      if (assignment.driver === undefined && pane.driverName !== undefined) {
        assignment.driver = pane.driverName
      }
      this.opts.store.tickets.save(ticket)
    })
  }

  private persistAgentSessionId(ticketId: string, sessionId: string): void {
    this.opts.store.atomic(() => {
      const ticket = this.opts.store.tickets.get(ticketId)
      if (!ticket)
        return
      const assignment = latestAssignment(ticket)
      if (!assignment)
        return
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

    const activeTurnCount = this.activeTurns.get(agentName)?.length ?? 0

    if (shouldQueueForState(state, activeTurnCount)) {
      this.pushPending(agentName, delivery)
      logStderr('session', 'deliver.queued', {
        agentName,
        state,
        activeTurnCount,
        role: delivery.role,
        ticketId: delivery.ticketId,
      })
      if (state === 'blocked') {
        this.emitBlockedAlert(agentName, delivery.ticketId)
      }
      return false
    }

    if (state === 'missing') {
      throw new Error(`Agent ${agentName} pane is missing`)
    }

    const queued = this.pendingMessages.get(agentName) ?? []
    this.pendingMessages.delete(agentName)
    const batch = [...queued, delivery]
    logStderr('session', 'deliver.submit', {
      agentName,
      state,
      activeTurnCount,
      batchSize: batch.length,
      role: delivery.role,
      ticketId: delivery.ticketId,
    })
    await this.submitBatch(agentName, batch)
    return true
  }

  private pushPending(agentName: string, delivery: PendingDelivery): void {
    const list = this.pendingMessages.get(agentName) ?? []
    if (delivery.evalId !== undefined && list.some(item => item.evalId === delivery.evalId)) {
      return
    }
    list.push(delivery)
    this.pendingMessages.set(agentName, list)
  }

  private isDeliveryStillActive(item: PendingDelivery): boolean {
    if (item.role !== 'main' || item.evalId === undefined) {
      return true
    }
    if (this.cancelledEvals.has(item.evalId)) {
      return false
    }
    if (item.triggerId === undefined || item.triggerId === '') {
      return true
    }
    return this.opts.engine.candidate(item.triggerId)?.evalId === item.evalId
  }

  private filterActiveDeliveries(batch: PendingDelivery[]): PendingDelivery[] {
    return batch.filter(item => this.isDeliveryStillActive(item))
  }

  private notifyDeliveredItem(item: PendingDelivery): void {
    if (item.role === 'main') {
      if (item.evalId !== undefined && item.evalId !== '') {
        this.opts.engine.candidateDelivered(item.evalId)
      }
      return
    }
    if (
      item.ticketId !== undefined
      && item.ticketId !== ''
      && item.assignmentId !== undefined
      && item.assignmentId !== ''
      && item.inputIds !== undefined
      && item.inputIds.length > 0
    ) {
      this.opts.engine.inputsDelivered(item.ticketId, item.assignmentId, item.inputIds)
    }
  }

  private async submitBatch(agentName: string, batch: PendingDelivery[]): Promise<void> {
    const activeBatch = this.filterActiveDeliveries(batch)
    if (activeBatch.length === 0) {
      return
    }
    const combinedText = activeBatch.map(item => item.text).join('\n\n---\n\n')
    await this.opts.host.submitPrompt(agentName, combinedText)
    this.lastObservedState.set(agentName, 'working')
    this.blockedAlerted.delete(agentName)

    const existingActive = this.activeTurns.get(agentName) ?? []
    this.activeTurns.set(agentName, [...existingActive, ...activeBatch])

    for (const item of activeBatch) {
      this.notifyDeliveredItem(item)
    }
  }

  private emitBlockedAlert(agentName: string, ticketId?: string): void {
    if (this.blockedAlerted.has(agentName)) {
      return
    }
    this.blockedAlerted.add(agentName)

    const resolvedTicketId = ticketId ?? ticketIdFromAgentName(agentName)
    const ticket = resolvedTicketId !== undefined && resolvedTicketId !== ''
      ? this.opts.store.tickets.get(resolvedTicketId)
      : undefined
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

  private async handleMissingPolledAgent(agentName: string): Promise<void> {
    const ticketId = ticketIdFromAgentName(agentName)
    if (ticketId !== undefined && ticketId !== '') {
      this.slots.release(ticketId)
      this.activeTurns.delete(agentName)
      this.pendingMessages.delete(agentName)
      const ticket = this.opts.store.tickets.get(ticketId)
      const running = ticket ? runningAssignment(ticket) : undefined
      if (running) {
        this.opts.engine.assignmentInterrupted(ticketId, running.id)
      }
      return
    }
    if (agentName === 'famlr-main') {
      const pending = this.pendingMessages.get(agentName)
      if (pending && pending.length > 0) {
        await this.ensureMainPane()
        this.pendingMessages.delete(agentName)
        await this.submitBatch(agentName, pending)
      }
    }
  }

  private async pollSingleAgent(agentName: string): Promise<void> {
    const previous = this.lastObservedState.get(agentName)
    const next = await this.opts.host.getAgentState(agentName)
    this.lastObservedState.set(agentName, next)

    if (next === 'missing') {
      await this.handleMissingPolledAgent(agentName)
      return
    }

    if (next === 'blocked') {
      this.emitBlockedAlert(agentName, ticketIdFromAgentName(agentName))
      return
    }
    if (previous === 'working' && (next === 'idle' || next === 'done')) {
      await this.completeTurnAndFlush(agentName)
    }
  }

  private recordCompletedTurnItems(active: PendingDelivery[]): void {
    for (const item of active) {
      if (item.role !== 'executor' || item.ticketId === undefined || item.ticketId === '') {
        continue
      }
      if (item.inputIds && item.inputIds.length > 0) {
        this.opts.engine.inputsRead(item.ticketId, item.inputIds)
      }
      if (item.assignmentId !== undefined && item.assignmentId !== '') {
        this.opts.engine.turnEnded(item.ticketId, item.assignmentId)
      }
    }
  }

  private async completeTurnAndFlush(agentName: string): Promise<void> {
    const active = this.activeTurns.get(agentName) ?? []
    this.activeTurns.delete(agentName)
    this.blockedAlerted.delete(agentName)
    this.recordCompletedTurnItems(active)

    if (agentName === 'famlr-main') {
      await this.maybeRecycleMainAfterTurn()
    }

    const pending = this.pendingMessages.get(agentName)
    if (pending && pending.length > 0) {
      this.pendingMessages.delete(agentName)
      if (agentName === 'famlr-main') {
        await this.ensureMainPane()
      }
      await this.submitBatch(agentName, pending)
      return
    }

    const ticketId = ticketIdFromAgentName(agentName)
    if (ticketId !== undefined && ticketId !== '') {
      const ticket = this.opts.store.tickets.get(ticketId)
      if (ticket && isIdleCloseableState(ticket)) {
        await this.closeWorkerPane(ticketId)
      }
    }
  }

  private maybePersistInfoSession(
    ticketId: string,
    infoSessionId: string | undefined,
    savedSessionId: string | undefined,
  ): void {
    if (infoSessionId === undefined || infoSessionId === '') {
      return
    }
    if (savedSessionId !== undefined && savedSessionId !== '') {
      return
    }
    this.persistAgentSessionId(ticketId, infoSessionId)
  }

  private async closeWorkerPane(ticketId: string): Promise<void> {
    const agentName = workerAgentName(ticketId)
    const info = await this.opts.host.getAgentInfo?.(agentName)
    const ticket = this.opts.store.tickets.get(ticketId)
    const latest = ticket ? latestAssignment(ticket) : undefined
    const paneId = info?.paneId ?? latest?.paneId
    this.maybePersistInfoSession(ticketId, info?.sessionId, latest?.sessionId)
    if (paneId !== undefined && paneId !== '') {
      await this.opts.host.closePane(paneId)
    }
    this.slots.release(ticketId)
  }

  // --- AssessorPort ---

  enqueue(candidate: Candidate): void {
    this.cancelledEvals.delete(candidate.evalId)
    this.opts.effects.enqueue('assessor.deliver', candidate.evalId, candidate)
  }

  cancel(evalId: string): void {
    this.cancelledEvals.add(evalId)
  }

  isBusy(): boolean {
    return this.lastObservedState.get('famlr-main') === 'working'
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
   * Recycles `famlr-main` when its running driver or model diverges from the current policy.
   */
  async syncMainPolicy(): Promise<void> {
    await this.withAgentLock('famlr-main', async () => {
      const info = await this.opts.host.getAgentInfo?.('famlr-main')
      if (!info || info.state === 'missing') {
        this.mainRecyclePending = false
        return
      }
      const saved = readMainLaunchSpec(this.opts.runtimeDir)
      if (isMainSpecMismatched(saved, this.opts.getPolicy(), info.paneId)) {
        await this.closeMainPaneIfIdle(info)
      }
    })
  }

  /**
   * Handles a turn-end or lifecycle hook event (e.g. from `famlr internal hook-event`).
   */
  async onHookEvent(event: HookEvent): Promise<void> {
    await this.withAgentLock(event.agentName, async () => {
      const ticketId = ticketIdFromAgentName(event.agentName)
      if (ticketId !== undefined && ticketId !== '' && event.sessionId !== undefined && event.sessionId !== '') {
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

      if (['stop', 'idle', 'turn_end'].includes(event.event)) {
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
        await this.pollSingleAgent(agentName)
      })
    }
  }

  /**
   * Startup reconciliation: marks any `running` assignment whose Herdr pane is `missing` as `interrupted`.
   */
  async reconcileInterruptedAssignments(): Promise<void> {
    for (const ticket of this.opts.store.tickets.list()) {
      if (!isLiveTicket(ticket))
        continue
      const latest = latestAssignment(ticket)
      if (!latest || latest.state !== 'running')
        continue
      const agentName = workerAgentName(ticket.id)
      const state = await this.opts.host.getAgentState(agentName)
      if (state === 'missing') {
        this.slots.release(ticket.id)
        this.opts.engine.assignmentInterrupted(ticket.id, latest.id)
      }
      else {
        const isOwnerWake = ticket.inputs.some(index => index.isOwner && (index.readAt === undefined || index.readAt === ''))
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
