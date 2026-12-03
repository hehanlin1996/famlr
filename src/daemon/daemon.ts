import type { DriverKind } from '../agent/driver.ts'
import type { ReportReplyFallback } from '../agent/session/types.ts'
import type { TerminalHost } from '../agent/terminal-host.ts'
import type { BusAuthTokens } from '../bus/server.ts'
import type { FamlrConfig } from '../config/index.ts'
import type { ChannelReference, DomainEvent, Engine, PolicyView } from '../core/index.ts'
import type { PluginRegistry } from '../plugins/index.ts'
import type { EffectsQueue, PolicyConfig, SqliteStore } from '../store/index.ts'
import type { DaemonLifecycleState, DaemonPassStats, ScheduledPassReason } from './lifecycle.ts'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { createBuiltinDrivers, validateExecutorRouteDriver } from '../agent/driver.ts'
import { SessionManager } from '../agent/session/index.ts'
import { BusServer } from '../bus/server.ts'
import { loadFamlrConfig } from '../config/index.ts'
import { logStderr } from '../core/index.ts'
import { createBuiltinPlugins, loadPlugins } from '../plugins/index.ts'
import { pruneExpiredAttachments, resolveSocketPath } from '../shared/runtime.ts'
import { DurableOutbox, openSqliteStore } from '../store/index.ts'
import { SourceSupervisor } from '../supervisor/supervisor.ts'
import { loadOrCreateBusAuthTokens, removeAdminBusTokenFiles, toHookEvent, writeAdminBusTokenFiles } from './auth-tokens.ts'
import {
  acquireLockFile,
  buildDaemonStatusPayload,
  createDaemonEngine,
  createEffectsQueue,
  createEngineProxy,
  createPolicyAccessors,
  createTerminalHostForConfig,
  ensureGoalWikiFile,
  findEarliestEvalDeadlineMs,
  ignoreErrors,
  releaseLockFile,
  resolveDefaultBlockedAlertChannel,
  resolveSessionManagerPathsAndBins,
  runCrashRecoverySweep,
} from './helpers.ts'
import { DaemonPassTracker, DaemonResourceStack } from './lifecycle.ts'

export { pruneExpiredAttachments, type PruneExpiredAttachmentsOptions } from '../shared/runtime.ts'
export {
  classifyDaemonPassError,
  DaemonFatalError,
  type DaemonLifecycleState,
  type DaemonPassStats,
  DaemonPassTracker,
  DaemonResourceStack,
  type PassErrorKind,
  type ScheduledPassReason,
} from './lifecycle.ts'

const MAIN_NOTICE_EFFECT = 'main.notice'

const DAEMON_NOT_STARTED_MESSAGE = 'FamlrDaemon is not started'
const TRANSITIONAL_STATES: ReadonlySet<DaemonLifecycleState> = new Set([
  'starting',
  'recovering',
  'stopping',
])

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
  mcpReadyTimeoutMs?: number
  blockedAlertChannel?: () => ChannelReference | undefined
  onDomainEvent?: (event: DomainEvent) => void
  onFatalError?: (error: unknown) => void
}

/**
 * Composition root for the Famlr daemon (`idle -> starting -> recovering -> running -> stopping -> stopped | failed`).
 * Every acquired resource registers its teardown on `this.resources` immediately upon acquisition so partial
 * startup failures and `stop()` unwind the exact same LIFO stack.
 */
export class FamlrDaemon {
  private readonly opts: FamlrDaemonOptions
  private readonly passIntervalMs: number
  private readonly resources = new DaemonResourceStack()
  private readonly passTracker = new DaemonPassTracker()

  private _state: DaemonLifecycleState = 'idle'
  private _stopPromise?: Promise<void>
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
  private signalHandlers?: { sigint: () => void, sigterm: () => void }
  private authTokens?: BusAuthTokens
  private _famlrConfig?: FamlrConfig
  private _pluginRegistry?: PluginRegistry

  readonly famlrHome: string
  readonly socketPath: string
  readonly dbPath: string
  readonly lockPath: string
  readonly busTokenPath: string
  readonly busAuthPath: string

  constructor(options: FamlrDaemonOptions = {}) {
    this.opts = options
    this.famlrHome = options.famlrHome ?? process.env.FAMLR_HOME ?? path.join(os.homedir(), '.famlr')
    this.socketPath = resolveSocketPath(this.famlrHome, options.socketPath)
    this.dbPath = options.dbPath ?? path.join(this.famlrHome, 'state.db')
    this.lockPath = path.join(this.famlrHome, 'famlr.lock')
    this.busTokenPath = path.join(this.famlrHome, 'runtime', 'bus.token')
    this.busAuthPath = path.join(this.famlrHome, 'runtime', 'bus-auth.json')
    this.passIntervalMs = options.passIntervalMs ?? 2000
  }

  private get isRunning(): boolean {
    return this._state === 'running'
  }

  private createSessionManager(arguments_: {
    engineProxy: ConstructorParameters<typeof SessionManager>[0]['engine']
    store: SqliteStore
    effects: EffectsQueue
    outbox: DurableOutbox
    getPolicy: () => PolicyConfig
  }): SessionManager {
    const defaultCwd = this.opts.defaultCwd ?? this.famlrHome
    const host = this.opts.host ?? createTerminalHostForConfig({
      famlrHome: this.famlrHome,
      config: this._famlrConfig,
      registry: this._pluginRegistry,
      herdrSession: this.opts.herdrSession,
      defaultCwd,
    })
    return new SessionManager({
      engine: arguments_.engineProxy,
      store: arguments_.store,
      effects: arguments_.effects,
      outbox: arguments_.outbox,
      host,
      drivers: createBuiltinDrivers(),
      ...resolveSessionManagerPathsAndBins({
        famlrHome: this.famlrHome,
        socketPath: this.socketPath,
        wikiDir: this.opts.wikiDir,
        defaultCwd: this.opts.defaultCwd,
        mcpCommand: this.opts.mcpCommand,
        mcpArgs: this.opts.mcpArgs,
        famlrBin: this.opts.famlrBin,
      }),
      getPolicy: arguments_.getPolicy,
      mainBusToken: this.authTokens?.admin,
      executorBusToken: this.authTokens?.executor,
      detectInstalledDrivers: this.opts.detectInstalledDrivers,
      mcpReadyTimeoutMs: this.opts.mcpReadyTimeoutMs ?? (this.opts.host ? 0 : 15_000),
      blockedAlertChannel: this.opts.blockedAlertChannel
        ?? (() => resolveDefaultBlockedAlertChannel(arguments_.store, arguments_.getPolicy, this._famlrConfig)),
    })
  }

  private createBusServer(arguments_: {
    store: SqliteStore
    outbox: DurableOutbox
    engineReference: Engine
    supervisor: SourceSupervisor
    sessionManager: SessionManager
    getPolicyView: () => PolicyView
  }): BusServer {
    const { store, outbox, engineReference, supervisor, sessionManager, getPolicyView } = arguments_
    const wikiDirectory = this.opts.wikiDir ?? path.join(this.famlrHome, 'wiki')
    return new BusServer({
      store,
      outbox,
      engine: engineReference,
      famlrHome: this.famlrHome,
      wikiDir: wikiDirectory,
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
        await sessionManager.onHookEvent(toHookEvent(event))
        this.scheduleImmediatePass()
        return { ok: true, handled: true }
      },
      onDaemonStatus: () => buildDaemonStatusPayload({
        famlrHome: this.famlrHome,
        socketPath: this.socketPath,
        store,
        slots: sessionManager.slots.snapshot(),
      }),
      onPluginPanels: async () => (await this._pluginRegistry?.collectWebPanels()) ?? [],
    })
  }

  private clearAllTimers(): void {
    clearInterval(this.passTimer)
    clearTimeout(this.immediateTimer)
    clearTimeout(this.nextEvalTimer)
    this.passTimer = undefined
    this.immediateTimer = undefined
    this.nextEvalTimer = undefined
  }

  private scheduleNextEvalPass(): void {
    if (!this.isRunning || !this._store) {
      return
    }
    clearTimeout(this.nextEvalTimer)
    this.nextEvalTimer = undefined
    const earliestMs = findEarliestEvalDeadlineMs(this._store)
    if (earliestMs < Infinity) {
      const delayMs = Math.max(1, earliestMs - Date.now() + 2)
      if (delayMs < this.passIntervalMs) {
        this.nextEvalTimer = setTimeout(() => {
          this.nextEvalTimer = undefined
          void this.triggerScheduledPass('eval_deadline')
        }, delayMs)
      }
    }
  }

  private async triggerScheduledPass(reason: ScheduledPassReason): Promise<void> {
    if (!this.isRunning) {
      return
    }
    try {
      await this.runPass()
    }
    catch (error) {
      const kind = this.passTracker.recordFailure(reason, error)
      if (kind === 'fatal') {
        this.opts.onFatalError?.(error)
        await this.stopWithOutcome('failed')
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

  private async initializeSubsystems(store: SqliteStore): Promise<{
    effects: EffectsQueue
    sessionManager: SessionManager
    busServer: BusServer
    supervisor: SourceSupervisor
  }> {
    this._famlrConfig = loadFamlrConfig(this.famlrHome)
    this._pluginRegistry = await loadPlugins({
      famlrHome: this.famlrHome,
      config: this._famlrConfig,
      builtinPlugins: createBuiltinPlugins(),
    })
    const outbox = new DurableOutbox(store)
    this._outbox = outbox
    const effects = createEffectsQueue(store)
    this._effects = effects
    const { getPolicy, getPolicyView } = createPolicyAccessors(store)

    let engineReference: Engine
    const engineProxy = createEngineProxy(() => engineReference)
    const sessionManager = this.createSessionManager({ engineProxy, store, effects, outbox, getPolicy })
    this._sessionManager = sessionManager

    effects.handle(MAIN_NOTICE_EFFECT, async (payload) => {
      const typed = payload as { text?: string, fallback?: ReportReplyFallback } | undefined
      if (typed?.text !== undefined && typed.text !== '') {
        await sessionManager.deliverMainNotice(typed.text, typed.fallback)
      }
    })

    engineReference = createDaemonEngine({
      store,
      outbox,
      effects,
      sessionManager,
      evalWindowMs: this.opts.evalWindowMs,
      getPolicy,
      getPolicyView,
      scheduleImmediatePass: () => this.scheduleImmediatePass(),
      onDomainEvent: this.opts.onDomainEvent,
    })
    this._engine = engineReference

    const supervisor = new SourceSupervisor({
      store,
      famlrHome: this.famlrHome,
      socketPath: this.socketPath,
      busToken: this.authTokens?.admin,
    })
    this._supervisor = supervisor
    const busServer = this.createBusServer({ store, outbox, engineReference, supervisor, sessionManager, getPolicyView })
    this._busServer = busServer
    return { effects, sessionManager, busServer, supervisor }
  }

  private async recoverAndActivateRuntime(arguments_: {
    store: SqliteStore
    effects: EffectsQueue
    sessionManager: SessionManager
    busServer: BusServer
    supervisor: SourceSupervisor
  }): Promise<void> {
    this._state = 'recovering'
    const prunedAttachments = pruneExpiredAttachments(this.famlrHome)
    if (prunedAttachments.length > 0) {
      logStderr('daemon', 'attachments.pruned', { count: prunedAttachments.length, directories: prunedAttachments })
    }
    runCrashRecoverySweep(arguments_.store)
    await arguments_.sessionManager.reconcileInterruptedAssignments()
    await arguments_.sessionManager.syncMainPolicy()

    this.resources.own('effectsQueue', async () => arguments_.effects.waitForInflight())
    await arguments_.busServer.listen(this.socketPath)
    this.resources.own('busServer', async () => arguments_.busServer.close())
    arguments_.supervisor.start()
    this.resources.own('sourceSupervisor', async () => arguments_.supervisor.stop())
    this.installSignalHandlers()
    this.resources.own('signalHandlers', () => this.removeSignalHandlers())

    this._state = 'running'
    this.resources.own('schedulerTimers', () => this.clearAllTimers())
    logStderr('daemon', 'startup', {
      pid: process.pid,
      famlrHome: this.famlrHome,
      socketPath: this.socketPath,
      policyRevision: arguments_.store.policyVersions.revision(),
    })

    this.scheduleImmediatePass('startup')
    this.passTimer = setInterval(() => {
      void this.triggerScheduledPass('interval')
    }, this.passIntervalMs)
  }

  private prepareBusAuthTokens(): void {
    const tokens = this.opts.authTokens ?? loadOrCreateBusAuthTokens(this.busAuthPath)
    this.authTokens = tokens
    writeAdminBusTokenFiles({
      busTokenPath: this.busTokenPath,
      famlrHome: this.famlrHome,
      socketPath: this.socketPath,
      adminToken: tokens.admin,
    })
  }

  private removeBusTokenFile(): void {
    this.authTokens = undefined
    removeAdminBusTokenFiles(this.busTokenPath, this.famlrHome, this.socketPath)
  }

  private clearSubsystemReferences(): void {
    this._store = undefined
    this._outbox = undefined
    this._effects = undefined
    this._engine = undefined
    this._sessionManager = undefined
    this._supervisor = undefined
    this._busServer = undefined
  }

  private async stopWithOutcome(finalState: 'stopped' | 'failed'): Promise<void> {
    if (this._stopPromise) {
      await this._stopPromise
      return
    }
    if (!this.isRunning && this.resources.size === 0) {
      releaseLockFile(this.lockPath)
      if (this._state === 'idle') {
        this._state = finalState
      }
      return
    }

    const runShutdown = async (): Promise<void> => {
      try {
        this._state = 'stopping'
        this.rerunRequested = false
        logStderr('daemon', 'shutdown.start', { pid: process.pid })
        this.clearAllTimers()
        if (this.activePass) {
          await ignoreErrors(this.activePass)
        }
        await this.resources.unwindAll('shutdown')
        this.clearSubsystemReferences()
        this._state = finalState
        logStderr('daemon', 'shutdown.complete', { pid: process.pid, finalState })
      }
      finally {
        this._stopPromise = undefined
      }
    }

    this._stopPromise = runShutdown()
    await this._stopPromise
  }

  get lifecycleState(): DaemonLifecycleState {
    return this._state
  }

  get passStats(): Readonly<DaemonPassStats> {
    return this.passTracker.snapshot()
  }

  get store(): SqliteStore {
    if (!this._store)
      throw new Error(DAEMON_NOT_STARTED_MESSAGE)
    return this._store
  }

  get engine(): Engine {
    if (!this._engine)
      throw new Error(DAEMON_NOT_STARTED_MESSAGE)
    return this._engine
  }

  get sessionManager(): SessionManager {
    if (!this._sessionManager)
      throw new Error(DAEMON_NOT_STARTED_MESSAGE)
    return this._sessionManager
  }

  async start(): Promise<void> {
    if (this.isRunning) {
      return
    }
    if (TRANSITIONAL_STATES.has(this._state)) {
      throw new Error(`Cannot start FamlrDaemon while lifecycleState=${this._state}`)
    }

    this._state = 'starting'
    acquireLockFile(this.lockPath)
    this.resources.own('lockfile', () => releaseLockFile(this.lockPath))

    try {
      this.resources.own('busTokenFile', () => this.removeBusTokenFile())
      this.prepareBusAuthTokens()
      const store = openSqliteStore(this.dbPath)
      this._store = store
      this.resources.own('sqliteStore', () => store.close())

      const subsystems = await this.initializeSubsystems(store)
      await this.recoverAndActivateRuntime({ store, ...subsystems })
    }
    catch (error) {
      logStderr('daemon', 'startup.failed', { pid: process.pid })
      this._state = 'stopping'
      this.clearAllTimers()
      await this.resources.unwindAll('startup_rollback')
      this.clearSubsystemReferences()
      this._state = 'failed'
      throw error
    }
  }

  scheduleImmediatePass(reason: ScheduledPassReason = 'immediate'): void {
    if (!this.isRunning || this.immediateTimer) {
      return
    }
    this.immediateTimer = setTimeout(() => {
      this.immediateTimer = undefined
      void this.triggerScheduledPass(reason)
    }, 0)
  }

  async runPass(): Promise<void> {
    if (!this.isRunning || !this._engine || !this._effects || !this._sessionManager) {
      return
    }
    if (this.activePass) {
      this.rerunRequested = true
      await this.activePass
      return
    }

    const executePass = (async () => {
      try {
        do {
          this.rerunRequested = false
          this._engine!.evaluateDue()
          this._engine!.fireDueWakeups()
          await this._effects!.tick()
          await this._effects!.waitForInflight()
          if (!this.isRunning)
            break
          await this._sessionManager!.pollAgents()
        } while (this.rerunRequested && this.isRunning)
        this.passTracker.recordCompleted()
        this.scheduleNextEvalPass()
      }
      finally {
        this.activePass = undefined
      }
    })()

    this.activePass = ignoreErrors(executePass)
    await executePass
  }

  async stop(): Promise<void> {
    await this.stopWithOutcome('stopped')
  }
}
