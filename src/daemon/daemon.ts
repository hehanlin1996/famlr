import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ClaudeDriver, CodexDriver } from '../agent/driver.ts'
import { SessionManager, type HookEvent } from '../agent/session-manager.ts'
import { HerdrHost, type TerminalHost } from '../agent/terminal-host.ts'
import { BusServer } from '../bus/server.ts'
import { Engine, type DomainEvent } from '../core/index.ts'
import {
  buildPolicyView,
  DurableOutbox,
  EffectsQueue,
  openSqliteStore,
  PolicyConfigSchema,
  type PolicyConfig,
  type SourceRecord,
  type SqliteStore,
} from '../store/index.ts'
import { SourceSupervisor } from '../supervisor/supervisor.ts'
import { noticeFromDomainEvent } from './notices.ts'

export interface FamlrDaemonOptions {
  famlrHome?: string
  socketPath?: string
  dbPath?: string
  wikiDir?: string
  defaultCwd?: string
  host?: TerminalHost
  evalWindowMs?: number
  passIntervalMs?: number
  mcpCommand?: string
  mcpArgs?: string[]
  famlrBin?: string
  onDomainEvent?: (event: DomainEvent) => void
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function acquireLockFile(lockPath: string): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      try {
        fs.writeFileSync(fd, `${process.pid}\n`, 'utf8')
      } finally {
        fs.closeSync(fd)
      }
      return
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err
      }
      let existingPid = NaN
      try {
        existingPid = Number(fs.readFileSync(lockPath, 'utf8').trim())
      } catch {
        // treat unreadable lock as stale
      }
      if (isProcessAlive(existingPid)) {
        throw new Error(`FamlrDaemon is already running (pid=${existingPid})`)
      }
      try {
        fs.unlinkSync(lockPath)
      } catch (unlinkErr) {
        if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw unlinkErr
        }
      }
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
  } catch {
    // ignore if already removed
  }
}

/**
 * Composition root for the Famlr daemon: lockfile, SQLite store, crash recovery,
 * Engine, EffectsQueue, DurableOutbox, SessionManager, SourceSupervisor, and BusServer.
 */
export class FamlrDaemon {
  readonly famlrHome: string
  readonly socketPath: string
  readonly dbPath: string
  readonly lockPath: string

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
  private readonly seenFollowupInputs = new Set<string>()
  private signalHandlers?: { sigint: () => void; sigterm: () => void }

  constructor(opts: FamlrDaemonOptions = {}) {
    this.opts = opts
    this.famlrHome = opts.famlrHome ?? process.env.FAMLR_HOME ?? path.join(os.homedir(), '.famlr')
    this.socketPath = opts.socketPath ?? path.join(this.famlrHome, 'famlr.sock')
    this.dbPath = opts.dbPath ?? path.join(this.famlrHome, 'state.db')
    this.lockPath = path.join(this.famlrHome, 'famlr.lock')
    this.passIntervalMs = opts.passIntervalMs ?? 2_000
  }

  get store(): SqliteStore {
    if (!this._store) throw new Error('FamlrDaemon is not started')
    return this._store
  }

  get engine(): Engine {
    if (!this._engine) throw new Error('FamlrDaemon is not started')
    return this._engine
  }

  get sessionManager(): SessionManager {
    if (!this._sessionManager) throw new Error('FamlrDaemon is not started')
    return this._sessionManager
  }

  async start(): Promise<void> {
    if (this.started) return
    acquireLockFile(this.lockPath)

    try {
      const store = openSqliteStore(this.dbPath)
      this._store = store
      const outbox = new DurableOutbox(store)
      this._outbox = outbox
      const effects = new EffectsQueue(store)
      this._effects = effects

      const getPolicy = (): PolicyConfig =>
        store.policyVersions.current()?.value ?? PolicyConfigSchema.parse({})

      const getPolicyView = () =>
        buildPolicyView(
          getPolicy(),
          new Map<string, SourceRecord>(store.sources.list().map((s) => [s.id, s])),
        )

      let engineRef!: Engine
      const engineProxy = {
        candidate: (triggerId: string) => engineRef.candidate(triggerId),
        candidateDelivered: (evalId: string) => engineRef.candidateDelivered(evalId),
        decide: (triggerId: string, outcome: Parameters<Engine['decide']>[1]) =>
          engineRef.decide(triggerId, outcome),
        attach: (ticketId: string, triggerId: string, note?: string) =>
          engineRef.attach(ticketId, triggerId, note),
        reply: (request: Parameters<Engine['reply']>[0]) => engineRef.reply(request),
        note: (ticketId: string, text: string) => engineRef.note(ticketId, text),
        requestStatus: (ticketId: string) => engineRef.requestStatus(ticketId),
        assignmentStarted: (ticketId: string, assignmentId: string) =>
          engineRef.assignmentStarted(ticketId, assignmentId),
        inputsDelivered: (ticketId: string, assignmentId: string, inputIds: string[]) =>
          engineRef.inputsDelivered(ticketId, assignmentId, inputIds),
        inputsRead: (ticketId: string, inputIds: string[]) =>
          engineRef.inputsRead(ticketId, inputIds),
        turnEnded: (ticketId: string, assignmentId: string) =>
          engineRef.turnEnded(ticketId, assignmentId),
        deliveryFailed: (ticketId: string, assignmentId: string, error: string) =>
          engineRef.deliveryFailed(ticketId, assignmentId, error),
        report: (ticketId: string, report: Parameters<Engine['report']>[1]) =>
          engineRef.report(ticketId, report),
        ack: (ticketId: string, triggerId: string, text: string) =>
          engineRef.ack(ticketId, triggerId, text),
        followForContext: (ticketId: string, thread: Parameters<Engine['followForContext']>[1]) =>
          engineRef.followForContext(ticketId, thread),
        markUnrelated: (ticketId: string, threadKey: string, reason: string) =>
          engineRef.markUnrelated(ticketId, threadKey, reason),
        handback: (ticketId: string, triggerId: string, reason: string) =>
          engineRef.handback(ticketId, triggerId, reason),
        assignmentInterrupted: (ticketId: string, assignmentId: string) =>
          engineRef.assignmentInterrupted(ticketId, assignmentId),
      }

      const host = this.opts.host ?? new HerdrHost({ defaultCwd: this.opts.defaultCwd ?? this.famlrHome })
      const sessionManager = new SessionManager({
        engine: engineProxy,
        store,
        effects,
        outbox,
        host,
        drivers: {
          claude: new ClaudeDriver(),
          codex: new CodexDriver(),
        },
        wikiDir: this.opts.wikiDir ?? path.join(this.famlrHome, 'wiki'),
        famlrHome: this.famlrHome,
        runtimeDir: path.join(this.famlrHome, 'runtime'),
        socketPath: this.socketPath,
        defaultCwd: this.opts.defaultCwd ?? this.famlrHome,
        getPolicy,
        mcpCommand: this.opts.mcpCommand,
        mcpArgs: this.opts.mcpArgs,
        famlrBin: this.opts.famlrBin,
      })
      this._sessionManager = sessionManager

      effects.handle('main.notice', async (payload) => {
        const text = (payload as { text?: string })?.text
        if (text) {
          await sessionManager.deliverMainNotice(text)
        }
      })

      engineRef = new Engine({
        repo: store,
        policy: {
          isPaused: () => getPolicyView().isPaused(),
          isOwner: (actor) => getPolicyView().isOwner(actor),
          gate: (trigger) => getPolicyView().gate(trigger),
          sourceMode: (source) => getPolicyView().sourceMode(source),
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
          const notice = noticeFromDomainEvent(event, store, this.seenFollowupInputs)
          if (notice) {
            effects.enqueue('main.notice', notice.key, { text: notice.text })
          }
          store.afterCommit(() => this.scheduleImmediatePass())
          this.opts.onDomainEvent?.(event)
        },
      })
      this._engine = engineRef

      const supervisor = new SourceSupervisor({
        store,
        famlrHome: this.famlrHome,
        socketPath: this.socketPath,
      })
      this._supervisor = supervisor

      const busServer = new BusServer({
        store,
        outbox,
        engine: engineRef,
        policyView: getPolicyView,
        unlinkStaleSocket: true,
        onPolicyOrSourcesChanged: () => {
          supervisor.sync()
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
      this._busServer = busServer

      // Crash recovery sweep before starting pass loop
      this.runCrashRecoverySweep(store)
      await sessionManager.reconcileInterruptedAssignments()

      await busServer.listen(this.socketPath)
      supervisor.start()

      this.started = true
      this.installSignalHandlers()

      // Kick off initial pass and fallback periodic pass loop
      this.scheduleImmediatePass()
      this.passTimer = setInterval(() => {
        void this.runPass()
      }, this.passIntervalMs)
    } catch (err) {
      await this.cleanupOnFailedStart()
      throw err
    }
  }

  private runCrashRecoverySweep(store: SqliteStore): void {
    const nowMs = Date.now()
    const nowIso = new Date(nowMs).toISOString()
    store.atomic(() => {
      store.db
        .prepare("UPDATE effects SET state = 'waiting', updated_at = ? WHERE state = 'running'")
        .run(nowMs)
      store.db
        .prepare("UPDATE outbox SET status = 'pending', updated_at = ? WHERE status = 'sending'")
        .run(nowIso)
    })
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
          if (!this.started) break
          await this._sessionManager!.pollAgents()
        } while (this.rerunRequested && this.started)
        this.scheduleNextEvalPass()
      } finally {
        this.activePass = undefined
      }
    })()

    this.activePass = pass
    await pass
  }

  private scheduleNextEvalPass(): void {
    if (!this.started || !this._store) return
    if (this.nextEvalTimer) {
      clearTimeout(this.nextEvalTimer)
      this.nextEvalTimer = undefined
    }
    const nowMs = Date.now()
    let earliestMs = Infinity
    for (const thread of this._store.threads.list()) {
      const ev = thread.evaluating
      if (ev && !ev.finishedAt) {
        const deadlineMs = Date.parse(ev.deadlineAt)
        if (Number.isFinite(deadlineMs) && deadlineMs < earliestMs) {
          earliestMs = deadlineMs
        }
      }
    }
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
    const onSignal = () => {
      void this.stop()
    }
    this.signalHandlers = { sigint: onSignal, sigterm: onSignal }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
  }

  private removeSignalHandlers(): void {
    if (!this.signalHandlers) return
    process.off('SIGINT', this.signalHandlers.sigint)
    process.off('SIGTERM', this.signalHandlers.sigterm)
    this.signalHandlers = undefined
  }

  private async cleanupOnFailedStart(): Promise<void> {
    this.started = false
    if (this.passTimer) clearInterval(this.passTimer)
    if (this.immediateTimer) clearTimeout(this.immediateTimer)
    if (this.nextEvalTimer) clearTimeout(this.nextEvalTimer)
    this.passTimer = undefined
    this.immediateTimer = undefined
    this.nextEvalTimer = undefined
    await this._supervisor?.stop().catch(() => {})
    await this._busServer?.close().catch(() => {})
    await this._effects?.waitForInflight().catch(() => {})
    try {
      this._store?.close()
    } catch {
      // ignore
    }
    releaseLockFile(this.lockPath)
  }

  async stop(): Promise<void> {
    if (!this.started) {
      releaseLockFile(this.lockPath)
      return
    }
    this.started = false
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
      await this.activePass.catch(() => {})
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
  }
}
