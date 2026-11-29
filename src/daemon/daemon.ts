import type { DriverKind } from '../agent/driver.ts'
import type { HookEvent, ReportReplyFallback } from '../agent/session/types.ts'
import type { TerminalHost } from '../agent/terminal-host.ts'
import type { BusAuthTokens } from '../bus/server.ts'
import type { FamlrConfig } from '../config/index.ts'
import type { ChannelReference, DomainEvent, Engine, PolicyView } from '../core/index.ts'
import type { PluginRegistry } from '../plugins/index.ts'
import type { EffectsQueue, PolicyConfig, SqliteStore } from '../store/index.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {
  createBuiltinDrivers,
  validateExecutorRouteDriver,
} from '../agent/driver.ts'
import { SessionManager } from '../agent/session/index.ts'
import { BusServer } from '../bus/server.ts'
import { loadFamlrConfig } from '../config/index.ts'
import { Engine as EngineImpl, logStderr } from '../core/index.ts'
import { createBuiltinPlugins, loadPlugins } from '../plugins/index.ts'
import { pruneExpiredAttachments } from '../shared/runtime.ts'
import { cascadeDisableGoalSources, DurableOutbox, openSqliteStore } from '../store/index.ts'
import { SourceSupervisor } from '../supervisor/supervisor.ts'
import { loadOrCreateBusAuthTokens } from './auth-tokens.ts'
import {
  acquireLockFile,
  buildDaemonStatusPayload,
  createEffectsQueue,
  createEngineProxy,
  createPolicyAccessors,
  createTerminalHostForConfig,
  ensureGoalWikiFile,
  findEarliestEvalDeadlineMs,
  ignoreErrors,
  logDomainEvent,
  releaseLockFile,
  resolveDefaultBlockedAlertChannel,
  resolveSessionManagerPathsAndBins,
  runCrashRecoverySweep,
} from './helpers.ts'
import { noticeFromDomainEvent } from './notices.ts'

export { pruneExpiredAttachments, type PruneExpiredAttachmentsOptions } from '../shared/runtime.ts'

const MAIN_NOTICE_EFFECT = 'main.notice'
const DAEMON_NOT_STARTED_MESSAGE = 'FamlrDaemon is not started'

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
    this.socketPath = options.socketPath ?? path.join(this.famlrHome, 'famlr.sock')
    this.dbPath = options.dbPath ?? path.join(this.famlrHome, 'state.db')
    this.lockPath = path.join(this.famlrHome, 'famlr.lock')
    this.busTokenPath = path.join(this.famlrHome, 'runtime', 'bus.token')
    this.busAuthPath = path.join(this.famlrHome, 'runtime', 'bus-auth.json')
    this.passIntervalMs = options.passIntervalMs ?? 2000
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
      blockedAlertChannel: this.opts.blockedAlertChannel
        ?? (() => resolveDefaultBlockedAlertChannel(arguments_.store, arguments_.getPolicy, this._famlrConfig)),
    })
  }

  private createEngine(arguments_: {
    store: SqliteStore
    outbox: DurableOutbox
    effects: EffectsQueue
    sessionManager: SessionManager
    getPolicy: () => PolicyConfig
    getPolicyView: () => PolicyView
  }): Engine {
    const { store, outbox, effects, sessionManager, getPolicy, getPolicyView } = arguments_
    return new EngineImpl({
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
        stallWatchdog: () => ({ maxNudges: getPolicy().maxStallNudges, nudgeDelayMs: getPolicy().stallNudgeDelayMs }),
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
          effects.enqueue(MAIN_NOTICE_EFFECT, notice.key, {
            text: notice.text,
            ...(notice.fallback && { fallback: notice.fallback }),
          })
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
    getPolicyView: () => PolicyView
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
      onDaemonStatus: () => buildDaemonStatusPayload({
        famlrHome: this.famlrHome,
        socketPath: this.socketPath,
        store,
        slots: sessionManager.slots.snapshot(),
      }),
      onPluginPanels: async () => (await this._pluginRegistry?.collectWebPanels()) ?? [],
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
    runCrashRecoverySweep(arguments_.store)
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

  private async initializeSubsystems(store: SqliteStore): Promise<{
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
    const sessionManager = this.createSessionManager({
      engineProxy,
      store,
      effects,
      outbox,
      getPolicy,
    })
    this._sessionManager = sessionManager

    effects.handle(MAIN_NOTICE_EFFECT, async (payload) => {
      const typed = payload as { text?: string, fallback?: ReportReplyFallback } | undefined
      if (typed?.text !== undefined && typed.text !== '') {
        await sessionManager.deliverMainNotice(typed.text, typed.fallback)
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
    const tokens = this.opts.authTokens ?? loadOrCreateBusAuthTokens(this.busAuthPath)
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
          this._engine!.fireDueWakeups()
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

    clearInterval(this.passTimer)
    clearTimeout(this.immediateTimer)
    clearTimeout(this.nextEvalTimer)
    this.passTimer = undefined
    this.immediateTimer = undefined
    this.nextEvalTimer = undefined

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
