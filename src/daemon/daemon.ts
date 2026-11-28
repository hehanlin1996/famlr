import type { DriverKind } from '../agent/driver.ts'
import type { HookEvent } from '../agent/session-manager.ts'
import type { TerminalHost } from '../agent/terminal-host.ts'
import type { BusAuthTokens } from '../bus/server.ts'
import type { ChannelReference, DomainEvent, Goal } from '../core/index.ts'
import type { PolicyConfig, SourceRecord, SqliteStore } from '../store/index.ts'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {
  AgyDriver,
  asDriverKind,
  ClaudeDriver,
  CodexDriver,
  resolveExecutorModel,
  validateExecutorRouteDriver,
} from '../agent/driver.ts'
import { SessionManager } from '../agent/session-manager.ts'
import { HerdrHost } from '../agent/terminal-host.ts'
import { BusServer } from '../bus/server.ts'
import { buildPolicyView, Engine, logStderr } from '../core/index.ts'
import { isProcessAlive, pruneExpiredAttachments } from '../shared/runtime.ts'
import {
  cascadeDisableGoalSources,
  DurableOutbox,
  EffectsQueue,
  openSqliteStore,
  PolicyConfigSchema,
} from '../store/index.ts'
import { SourceSupervisor } from '../supervisor/supervisor.ts'
import { noticeFromDomainEvent } from './notices.ts'

export { pruneExpiredAttachments, type PruneExpiredAttachmentsOptions } from '../shared/runtime.ts'

export interface FamlrDaemonOptions {
  famlrHome?: string
  socketPath?: string
  dbPath?: string
  wikiDir?: string
  defaultCwd?: string
  herdrSession?: string
  host?: TerminalHost
  evalWindowMs?: number
  passIntervalMs?: number
  mcpCommand?: string
  mcpArgs?: string[]
  famlrBin?: string
  authTokens?: BusAuthTokens
  detectInstalledDrivers?: () => ReadonlySet<DriverKind>
  blockedAlertChannel?: () => ChannelReference | undefined
  onDomainEvent?: (event: DomainEvent) => void
}

function ensureGoalWikiFile(wikiDirectory: string | undefined, goal: Goal): void {
  if (wikiDirectory === undefined || wikiDirectory === '') {
    return
  }
  const targetPath = path.join(wikiDirectory, goal.wikiPath)
  if (fs.existsSync(targetPath)) {
    return
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  const content = [
    `# ${goal.title}`,
    '',
    `- Goal ID: ${goal.id}`,
    `- Status: ${goal.status}`,
    `- Created: ${goal.createdAt}`,
    '',
    '## Objective',
    '',
    '## Acceptance / Stop Conditions',
    '',
    '## Progress Log',
    '',
  ].join('\n')
  fs.writeFileSync(targetPath, content, 'utf8')
}

function removeStaleLockFile(lockPath: string): void {
  let existingPid = NaN
  try {
    existingPid = Number(fs.readFileSync(lockPath, 'utf8').trim())
  }
  catch {
    // treat unreadable lock as stale
  }
  if (isProcessAlive(existingPid)) {
    throw new Error(`FamlrDaemon is already running (pid=${existingPid})`)
  }
  try {
    fs.unlinkSync(lockPath)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }
}

function acquireLockFile(lockPath: string): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      try {
        fs.writeFileSync(fd, `${process.pid}\n`, 'utf8')
      }
      finally {
        fs.closeSync(fd)
      }
      return
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
      removeStaleLockFile(lockPath)
    }
  }
  throw new Error(`Failed to acquire lockfile: ${lockPath}`)
}

function releaseLockFile(lockPath: string): void {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim()
    if (Number(raw) === process.pid) {
      fs.unlinkSync(lockPath)
    }
  }
  catch {
    // ignore if already removed
  }
}

async function ignoreErrors(promise?: Promise<unknown>): Promise<void> {
  if (!promise) {
    return
  }
  try {
    await promise
  }
  catch {
    // ignore cleanup errors
  }
}

function resolveDefaultBinaries(): { famlrBin?: string, mcpCommand?: string, mcpArgs?: string[] } {
  const entry = process.argv[1]
  if (!entry || !fs.existsSync(entry)) {
    return {}
  }
  const realEntry = fs.realpathSync(entry)
  if (!realEntry.endsWith('.js')) {
    return {}
  }
  const mcpBin = path.resolve(path.dirname(realEntry), '../mcp/bin.js')
  return {
    famlrBin: realEntry,
    ...(fs.existsSync(mcpBin) && { mcpCommand: process.execPath, mcpArgs: [mcpBin] }),
  }
}

function findEarliestEvalDeadlineMs(store: SqliteStore): number {
  let earliestMs = Infinity
  for (const thread of store.threads.list()) {
    const evaluating = thread.evaluating
    if (evaluating !== undefined && (evaluating.finishedAt === undefined || evaluating.finishedAt === '')) {
      const deadlineMs = Date.parse(evaluating.deadlineAt)
      if (Number.isFinite(deadlineMs) && deadlineMs < earliestMs) {
        earliestMs = deadlineMs
      }
    }
  }
  return earliestMs
}

function logDomainEvent(event: DomainEvent, getPolicy: () => PolicyConfig): void {
  if (event.type === 'eval.started') {
    logStderr('daemon', 'eval.started', {
      evalId: event.evalId,
      threadKey: event.threadKey,
      triggers: event.triggerIds.length,
    })
    return
  }
  if (event.type === 'eval.decided') {
    logStderr('daemon', 'eval.decided', {
      evalId: event.evalId,
      decisionId: event.decisionId,
      kind: event.kind,
      ticketId: event.ticketId,
    })
    return
  }
  if (event.type === 'ticket.created') {
    const policy = getPolicy()
    const driverName = asDriverKind(event.driver ?? policy.defaultExecutorDriver) ?? 'claude'
    const resolvedModel = resolveExecutorModel(policy, driverName, event.model)
    logStderr('daemon', 'ticket.start', {
      ticketId: event.ticketId,
      slug: event.slug,
      driver: driverName,
      ...(resolvedModel !== undefined && { model: resolvedModel }),
    })
    return
  }
  if (event.type === 'ticket.ended') {
    logStderr('daemon', 'ticket.close', {
      ticketId: event.ticketId,
      reason: event.reason,
    })
    return
  }
  if (event.type === 'goal.auto_paused') {
    logStderr('daemon', 'goal.auto_paused', {
      goalId: event.goalId,
      slug: event.slug,
      consecutiveFailures: event.consecutiveFailures,
      ticketId: event.ticketId,
    })
  }
}

/**
 * Composition root for the Famlr daemon: lockfile, SQLite store, crash recovery,
 * Engine, EffectsQueue, DurableOutbox, SessionManager, SourceSupervisor, and BusServer.
 */
export class FamlrDaemon {
  private readonly opts: FamlrDaemonOptions
  private readonly passIntervalMs: number

  private _store?: SqliteStore
  private _outbox?: DurableOutbox
  private _effects?: EffectsQueue
  private _engine?: Engine
  private _sessionManager?: SessionManager
  private _supervisor?: SourceSupervisor
  private _busServer?: BusServer

  private passTimer?: NodeJS.Timeout
  private immediateTimer?: NodeJS.Timeout
  private nextEvalTimer?: NodeJS.Timeout
  private activePass?: Promise<void>
  private rerunRequested = false
  private started = false
  private signalHandlers?: { sigint: () => void, sigterm: () => void }
  private authTokens?: BusAuthTokens

  readonly famlrHome: string
  readonly socketPath: string
  readonly dbPath: string
  readonly lockPath: string
  readonly busTokenPath: string

  constructor(options: FamlrDaemonOptions = {}) {
    this.opts = options
    this.famlrHome = options.famlrHome ?? process.env.FAMLR_HOME ?? path.join(os.homedir(), '.famlr')
    this.socketPath = options.socketPath ?? path.join(this.famlrHome, 'famlr.sock')
    this.dbPath = options.dbPath ?? path.join(this.famlrHome, 'state.db')
    this.lockPath = path.join(this.famlrHome, 'famlr.lock')
    this.busTokenPath = path.join(this.famlrHome, 'runtime', 'bus.token')
    this.passIntervalMs = options.passIntervalMs ?? 2000
  }

  private createEngineProxy(getEngine: () => Engine): ConstructorParameters<typeof SessionManager>[0]['engine'] {
    return {
      candidate: (triggerId: string) => getEngine().candidate(triggerId),
      candidateDelivered: (evalId: string) => getEngine().candidateDelivered(evalId),
      decide: (triggerId: string, outcome: Parameters<Engine['decide']>[1]) =>
        getEngine().decide(triggerId, outcome),
      attach: (ticketId: string, triggerId: string, note?: string) =>
        getEngine().attach(ticketId, triggerId, note),
      reply: (request: Parameters<Engine['reply']>[0]) => getEngine().reply(request),
      note: (ticketId: string, text: string) => getEngine().note(ticketId, text),
      requestStatus: (ticketId: string) => getEngine().requestStatus(ticketId),
      assignmentStarted: (ticketId: string, assignmentId: string) =>
        getEngine().assignmentStarted(ticketId, assignmentId),
      inputsDelivered: (ticketId: string, assignmentId: string, inputIds: string[]) =>
        getEngine().inputsDelivered(ticketId, assignmentId, inputIds),
      inputsRead: (ticketId: string, inputIds: string[]) =>
        getEngine().inputsRead(ticketId, inputIds),
      turnEnded: (ticketId: string, assignmentId: string) =>
        getEngine().turnEnded(ticketId, assignmentId),
      deliveryFailed: (ticketId: string, assignmentId: string, error: string) =>
        getEngine().deliveryFailed(ticketId, assignmentId, error),
      report: (ticketId: string, report: Parameters<Engine['report']>[1]) =>
        getEngine().report(ticketId, report),
      ack: (ticketId: string, triggerId: string, text: string) =>
        getEngine().ack(ticketId, triggerId, text),
      followForContext: (ticketId: string, thread: Parameters<Engine['followForContext']>[1]) =>
        getEngine().followForContext(ticketId, thread),
      markUnrelated: (ticketId: string, threadKey: string, reason: string) =>
        getEngine().markUnrelated(ticketId, threadKey, reason),
      handback: (ticketId: string, triggerId: string, reason: string) =>
        getEngine().handback(ticketId, triggerId, reason),
      assignmentInterrupted: (ticketId: string, assignmentId: string) =>
        getEngine().assignmentInterrupted(ticketId, assignmentId),
    }
  }

  private createSessionManager(arguments_: {
    engineProxy: ConstructorParameters<typeof SessionManager>[0]['engine']
    store: SqliteStore
    effects: EffectsQueue
    outbox: DurableOutbox
    getPolicy: () => PolicyConfig
  }): SessionManager {
    const defaults = resolveDefaultBinaries()
    const host = this.opts.host ?? new HerdrHost({
      sessionName: this.opts.herdrSession,
      defaultCwd: this.opts.defaultCwd ?? this.famlrHome,
    })
    return new SessionManager({
      engine: arguments_.engineProxy,
      store: arguments_.store,
      effects: arguments_.effects,
      outbox: arguments_.outbox,
      host,
      drivers: {
        claude: new ClaudeDriver(),
        codex: new CodexDriver(),
        agy: new AgyDriver(),
      },
      ...this.resolveSessionManagerPathsAndBins(defaults),
      getPolicy: arguments_.getPolicy,
      mainBusToken: this.authTokens?.admin,
      executorBusToken: this.authTokens?.executor,
      detectInstalledDrivers: this.opts.detectInstalledDrivers,
      blockedAlertChannel: this.opts.blockedAlertChannel ?? (() => this.resolveDefaultBlockedAlertChannel(arguments_.store, arguments_.getPolicy)),
    })
  }

  private resolveSessionManagerPathsAndBins(defaults: ReturnType<typeof resolveDefaultBinaries>): {
    wikiDir: string
    famlrHome: string
    runtimeDir: string
    socketPath: string
    defaultCwd: string
    mcpCommand?: string
    mcpArgs?: string[]
    famlrBin?: string
  } {
    return {
      wikiDir: this.opts.wikiDir ?? path.join(this.famlrHome, 'wiki'),
      famlrHome: this.famlrHome,
      runtimeDir: path.join(this.famlrHome, 'runtime'),
      socketPath: this.socketPath,
      defaultCwd: this.opts.defaultCwd ?? this.famlrHome,
      mcpCommand: this.opts.mcpCommand ?? defaults.mcpCommand,
      mcpArgs: this.opts.mcpArgs ?? defaults.mcpArgs,
      famlrBin: this.opts.famlrBin ?? defaults.famlrBin,
    }
  }

  private resolveDefaultBlockedAlertChannel(
    store: SqliteStore,
    getPolicy: () => PolicyConfig,
  ): ChannelReference | undefined {
    const feishuSource = store.sources.get('feishu')
    if (!feishuSource || !feishuSource.enabled) {
      return undefined
    }
    const configOwner = typeof feishuSource.config?.ownerOpenId === 'string' ? feishuSource.config.ownerOpenId : ''
    const ownerOpenId = configOwner === '' ? getPolicy().ownerOpenId : configOwner
    if (ownerOpenId === '') {
      return undefined
    }
    return {
      source: 'feishu',
      thread: { source: 'feishu', id: ownerOpenId },
      meta: { ownerOpenId },
    }
  }

  private createEngine(arguments_: {
    store: SqliteStore
    outbox: DurableOutbox
    effects: EffectsQueue
    sessionManager: SessionManager
    getPolicy: () => PolicyConfig
    getPolicyView: () => ReturnType<typeof buildPolicyView>
  }): Engine {
    const { store, outbox, effects, sessionManager, getPolicy, getPolicyView } = arguments_
    return new Engine({
      repo: store,
      policy: {
        isPaused: () => getPolicyView().isPaused(),
        policyRevision: () => getPolicyView().policyRevision(),
        isOwner: actor => getPolicyView().isOwner(actor),
        canControlTicket: (actor, ticket) => getPolicyView().canControlTicket(actor, ticket),
        resolveScope: (source, meta) => getPolicyView().resolveScope(source, meta),
        gate: (trigger, context) => getPolicyView().gate(trigger, context),
        admitsInferred: rules => getPolicyView().admitsInferred(rules),
        revalidate: (mandate, fallbackActor) => getPolicyView().revalidate(mandate, fallbackActor),
        sourceMode: source => getPolicyView().sourceMode(source),
        maxConcurrentExecutors: () => getPolicyView().maxConcurrentExecutors(),
      },
      assessor: sessionManager,
      executor: sessionManager,
      outbox,
      config: {
        evalWindowMs: this.opts.evalWindowMs ?? 50,
        evalTimeoutMs: () => getPolicy().evalTimeoutMs,
      },
      events: (event) => {
        logDomainEvent(event, getPolicy)
        if (event.type === 'goal.auto_paused') {
          cascadeDisableGoalSources(store, event.goalId, 'daemon:goal:auto_pause')
        }
        const notice = noticeFromDomainEvent(event, store)
        if (notice) {
          effects.enqueue('main.notice', notice.key, { text: notice.text })
        }
        store.afterCommit(() => this.scheduleImmediatePass())
        this.opts.onDomainEvent?.(event)
      },
    })
  }

  private createBusServer(arguments_: {
    store: SqliteStore
    outbox: DurableOutbox
    engineReference: Engine
    supervisor: SourceSupervisor
    sessionManager: SessionManager
    getPolicyView: () => ReturnType<typeof buildPolicyView>
  }): BusServer {
    const { store, outbox, engineReference, supervisor, sessionManager, getPolicyView } = arguments_
    const wikiDirectory = this.opts.wikiDir ?? path.join(this.famlrHome, 'wiki')
    return new BusServer({
      store,
      outbox,
      engine: engineReference,
      policyView: getPolicyView,
      validateRouteDriver: (driver, policy) =>
        validateExecutorRouteDriver(driver, policy, this.opts.detectInstalledDrivers),
      ensureGoalWikiFile: goal => ensureGoalWikiFile(wikiDirectory, goal),
      unlinkStaleSocket: true,
      authTokens: this.authTokens,
      onPolicyOrSourcesChanged: () => {
        logStderr('daemon', 'policy.reload', { revision: store.policyVersions.revision() })
        engineReference.policyChanged()
        supervisor.sync()
        void sessionManager.syncMainPolicy().catch((error) => {
          logStderr('daemon', 'policy.sync_main_failed', {
            error: error instanceof Error ? error.message : String(error),
          })
        })
        this.scheduleImmediatePass()
      },
      onHookEvent: async (event) => {
        await sessionManager.onHookEvent(event as unknown as HookEvent)
        this.scheduleImmediatePass()
        return { ok: true, handled: true }
      },
      onDaemonStatus: () => ({
        status: 'ok',
        pid: process.pid,
        famlrHome: this.famlrHome,
        socketPath: this.socketPath,
        policyRevision: store.policyVersions.revision(),
        sources: store.sources.list().length,
        activeTickets: store.query.tickets({ ended: false }).total,
        slots: sessionManager.slots.snapshot(),
      }),
    })
  }

  private runCrashRecoverySweep(store: SqliteStore): void {
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    store.atomic(() => {
      store.db
        .prepare('UPDATE effects SET state = \'waiting\', updated_at = ? WHERE state = \'running\'')
        .run(nowMs)
      store.db
        .prepare('UPDATE outbox SET status = \'pending\', updated_at = ? WHERE status = \'sending\'')
        .run(nowIso)
    })
  }

  private async startRuntime(arguments_: {
    store: SqliteStore
    sessionManager: SessionManager
    busServer: BusServer
    supervisor: SourceSupervisor
  }): Promise<void> {
    const prunedAttachments = pruneExpiredAttachments(this.famlrHome)
    if (prunedAttachments.length > 0) {
      logStderr('daemon', 'attachments.pruned', {
        count: prunedAttachments.length,
        directories: prunedAttachments,
      })
    }
    this.runCrashRecoverySweep(arguments_.store)
    await arguments_.sessionManager.reconcileInterruptedAssignments()
    await arguments_.sessionManager.syncMainPolicy()

    await arguments_.busServer.listen(this.socketPath)
    arguments_.supervisor.start()

    this.started = true
    this.installSignalHandlers()
    logStderr('daemon', 'startup', {
      pid: process.pid,
      famlrHome: this.famlrHome,
      socketPath: this.socketPath,
      policyRevision: arguments_.store.policyVersions.revision(),
    })

    this.scheduleImmediatePass()
    this.passTimer = setInterval(() => {
      void this.runPass()
    }, this.passIntervalMs)
  }

  private scheduleNextEvalPass(): void {
    if (!this.started || !this._store)
      return
    if (this.nextEvalTimer) {
      clearTimeout(this.nextEvalTimer)
      this.nextEvalTimer = undefined
    }
    const nowMs = Date.now()
    const earliestMs = findEarliestEvalDeadlineMs(this._store)
    if (earliestMs < Infinity) {
      const delayMs = Math.max(1, earliestMs - nowMs + 2)
      if (delayMs < this.passIntervalMs) {
        this.nextEvalTimer = setTimeout(() => {
          this.nextEvalTimer = undefined
          void this.runPass()
        }, delayMs)
      }
    }
  }

  private installSignalHandlers(): void {
    const onSignal = (): void => {
      void this.stop()
    }
    this.signalHandlers = { sigint: onSignal, sigterm: onSignal }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
  }

  private removeSignalHandlers(): void {
    if (!this.signalHandlers)
      return
    process.off('SIGINT', this.signalHandlers.sigint)
    process.off('SIGTERM', this.signalHandlers.sigterm)
    this.signalHandlers = undefined
  }

  private async cleanupOnFailedStart(): Promise<void> {
    logStderr('daemon', 'startup.failed', { pid: process.pid })
    this.started = false
    if (this.passTimer)
      clearInterval(this.passTimer)
    if (this.immediateTimer)
      clearTimeout(this.immediateTimer)
    if (this.nextEvalTimer)
      clearTimeout(this.nextEvalTimer)
    this.passTimer = undefined
    this.immediateTimer = undefined
    this.nextEvalTimer = undefined
    await ignoreErrors(this._supervisor?.stop())
    await ignoreErrors(this._busServer?.close())
    await ignoreErrors(this._effects?.waitForInflight())
    try {
      this._store?.close()
    }
    catch {
      // ignore
    }
    releaseLockFile(this.lockPath)
    this.removeBusTokenFile()
  }

  private createEffectsQueue(store: SqliteStore): EffectsQueue {
    const effects = new EffectsQueue(store, {
      onDead: (event) => {
        if (event.kind !== 'main.notice') {
          effects.enqueue('main.notice', `dead-effect:${event.id}`, {
            text: `Effect ${event.kind} (${event.key}) permanently failed after ${event.attempts} attempts: ${event.error}`,
          })
        }
      },
    })
    return effects
  }

  private async initializeSubsystems(store: SqliteStore): Promise<{
    sessionManager: SessionManager
    busServer: BusServer
    supervisor: SourceSupervisor
  }> {
    const outbox = new DurableOutbox(store)
    this._outbox = outbox
    const effects = this.createEffectsQueue(store)
    this._effects = effects

    const getPolicy = (): PolicyConfig =>
      store.policyVersions.current()?.value ?? PolicyConfigSchema.parse({})
    const getPolicyView = (): ReturnType<typeof buildPolicyView> =>
      buildPolicyView(
        getPolicy(),
        new Map<string, SourceRecord>(store.sources.list().map(s => [s.id, s])),
        store.policyVersions.revision(),
      )

    let engineReference: Engine
    const engineProxy = this.createEngineProxy(() => engineReference)
    const sessionManager = this.createSessionManager({
      engineProxy,
      store,
      effects,
      outbox,
      getPolicy,
    })
    this._sessionManager = sessionManager

    effects.handle('main.notice', async (payload) => {
      const text = (payload as { text?: string })?.text
      if (text !== undefined && text !== '') {
        await sessionManager.deliverMainNotice(text)
      }
    })

    engineReference = this.createEngine({
      store,
      outbox,
      effects,
      sessionManager,
      getPolicy,
      getPolicyView,
    })
    this._engine = engineReference

    const supervisor = new SourceSupervisor({
      store,
      famlrHome: this.famlrHome,
      socketPath: this.socketPath,
      busToken: this.authTokens?.admin,
    })
    this._supervisor = supervisor

    const busServer = this.createBusServer({
      store,
      outbox,
      engineReference,
      supervisor,
      sessionManager,
      getPolicyView,
    })
    this._busServer = busServer

    return { sessionManager, busServer, supervisor }
  }

  private prepareBusAuthTokens(): void {
    const tokens = this.opts.authTokens ?? {
      admin: randomBytes(24).toString('hex'),
      executor: randomBytes(24).toString('hex'),
    }
    this.authTokens = tokens
    fs.mkdirSync(path.dirname(this.busTokenPath), { recursive: true })
    fs.writeFileSync(this.busTokenPath, `${tokens.admin}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.chmodSync(this.busTokenPath, 0o600)
  }

  private removeBusTokenFile(): void {
    this.authTokens = undefined
    try {
      fs.rmSync(this.busTokenPath, { force: true })
    }
    catch {
      // ignore cleanup errors
    }
  }

  get store(): SqliteStore {
    if (!this._store)
      throw new Error('FamlrDaemon is not started')
    return this._store
  }

  get engine(): Engine {
    if (!this._engine)
      throw new Error('FamlrDaemon is not started')
    return this._engine
  }

  get sessionManager(): SessionManager {
    if (!this._sessionManager)
      throw new Error('FamlrDaemon is not started')
    return this._sessionManager
  }

  async start(): Promise<void> {
    if (this.started)
      return
    acquireLockFile(this.lockPath)

    try {
      this.prepareBusAuthTokens()
      const store = openSqliteStore(this.dbPath)
      this._store = store
      const { sessionManager, busServer, supervisor } = await this.initializeSubsystems(store)
      await this.startRuntime({ store, sessionManager, busServer, supervisor })
    }
    catch (error) {
      await this.cleanupOnFailedStart()
      throw error
    }
  }

  scheduleImmediatePass(): void {
    if (!this.started || this.immediateTimer) {
      return
    }
    this.immediateTimer = setTimeout(() => {
      this.immediateTimer = undefined
      void this.runPass()
    }, 0)
  }

  async runPass(): Promise<void> {
    if (!this.started || !this._engine || !this._effects || !this._sessionManager) {
      return
    }
    if (this.activePass) {
      this.rerunRequested = true
      await this.activePass
      return
    }

    const pass = (async () => {
      try {
        do {
          this.rerunRequested = false
          this._engine!.evaluateDue()
          await this._effects!.tick()
          if (!this.started)
            break
          await this._sessionManager!.pollAgents()
        } while (this.rerunRequested && this.started)
        this.scheduleNextEvalPass()
      }
      finally {
        this.activePass = undefined
      }
    })()

    this.activePass = pass
    await pass
  }

  async stop(): Promise<void> {
    if (!this.started) {
      releaseLockFile(this.lockPath)
      return
    }
    this.started = false
    logStderr('daemon', 'shutdown.start', { pid: process.pid })
    this.removeSignalHandlers()

    if (this.passTimer) {
      clearInterval(this.passTimer)
      this.passTimer = undefined
    }
    if (this.immediateTimer) {
      clearTimeout(this.immediateTimer)
      this.immediateTimer = undefined
    }
    if (this.nextEvalTimer) {
      clearTimeout(this.nextEvalTimer)
      this.nextEvalTimer = undefined
    }

    if (this.activePass) {
      await ignoreErrors(this.activePass)
    }

    await this._supervisor?.stop()
    await this._busServer?.close()
    await this._effects?.waitForInflight()
    this._store?.close()
    this._store = undefined
    this._outbox = undefined
    this._effects = undefined
    this._engine = undefined
    this._sessionManager = undefined
    this._supervisor = undefined
    this._busServer = undefined

    releaseLockFile(this.lockPath)
    this.removeBusTokenFile()
    logStderr('daemon', 'shutdown.complete', { pid: process.pid })
  }
}
