import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { CronExpressionParser } from 'cron-parser'
import type { SourceRecord, SqliteStore } from '../store/index.ts'

export interface SourceSupervisorOptions {
  store: SqliteStore
  famlrHome: string
  socketPath: string
  defaultTimeoutMs?: number
  baseBackoffMs?: number
  maxBackoffMs?: number
  stopTimeoutMs?: number
}

interface ManagedSource {
  record: SourceRecord
  signature: string
  timer?: NodeJS.Timeout
  activeChild?: ChildProcess
  consecutiveFailures: number
  logStream: fs.WriteStream
  stopping: boolean
}

function sourceSignature(s: SourceRecord): string {
  return JSON.stringify({
    kind: s.kind,
    command: s.command,
    cwd: s.cwd ?? null,
    schedule: s.schedule ?? null,
    mode: s.mode,
    config: s.config ?? {},
    enabled: s.enabled,
  })
}

export function parseIntervalMs(schedule: string | undefined, config: Record<string, unknown>): number {
  if (typeof config.intervalMs === 'number' && config.intervalMs > 0) {
    return config.intervalMs
  }
  if (!schedule) {
    return 60_000
  }
  const trimmed = schedule.trim()
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i.exec(trimmed)
  if (!match) {
    return 60_000
  }
  const value = Number(match[1])
  const unit = (match[2] ?? 'ms').toLowerCase()
  switch (unit) {
    case 'ms':
      return Math.max(10, Math.round(value))
    case 's':
      return Math.max(10, Math.round(value * 1000))
    case 'm':
      return Math.max(10, Math.round(value * 60_000))
    case 'h':
      return Math.max(10, Math.round(value * 3_600_000))
    default:
      return 60_000
  }
}

function nextCronDelayMs(schedule: string): number {
  const expr = CronExpressionParser.parse(schedule)
  const nextDate = expr.next().toDate()
  return Math.max(10, nextDate.getTime() - Date.now())
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // process already exited
    }
  }
}

/**
 * Manages `daemon` long-lived source processes and `interval` / `cron` scheduled
 * source runs with per-run timeouts, exponential backoff, log redirection, and health updates.
 */
export class SourceSupervisor {
  private readonly store: SqliteStore
  private readonly famlrHome: string
  private readonly socketPath: string
  private readonly defaultTimeoutMs: number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly stopTimeoutMs: number

  private readonly managed = new Map<string, ManagedSource>()
  private readonly pendingTeardowns = new Map<string, Promise<void>>()
  private running = false

  constructor(options: SourceSupervisorOptions) {
    this.store = options.store
    this.famlrHome = options.famlrHome
    this.socketPath = options.socketPath
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000
    this.baseBackoffMs = options.baseBackoffMs ?? 1_000
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5_000
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.sync()
  }

  sync(): void {
    if (!this.running) return

    const sources = this.store.sources.list()
    const desired = new Map<string, SourceRecord>()
    for (const s of sources) {
      if (s.enabled && s.command.trim() !== '') {
        desired.set(s.id, s)
      }
    }

    // Stop removed, disabled, or reconfigured sources
    for (const [id, entry] of this.managed.entries()) {
      const next = desired.get(id)
      if (!next || sourceSignature(next) !== entry.signature) {
        this.managed.delete(id)
        void this.trackTeardown(id, entry)
      }
    }

    // Start newly added or reconfigured sources (after any in-flight teardown for that id)
    for (const [id, record] of desired.entries()) {
      if (this.managed.has(id)) continue
      const pending = this.pendingTeardowns.get(id)
      if (pending) {
        void pending.then(() => {
          if (!this.running || this.managed.has(id)) return
          const latest = this.store.sources.get(id)
          if (!latest || !latest.enabled || latest.command.trim() === '') return
          const entry = this.createEntry(latest)
          this.managed.set(id, entry)
          this.launchEntry(entry)
        })
      } else {
        const entry = this.createEntry(record)
        this.managed.set(id, entry)
        this.launchEntry(entry)
      }
    }
  }

  async stop(): Promise<void> {
    this.running = false
    const entries = [...this.managed.entries()]
    this.managed.clear()

    const teardowns = entries.map(([id, entry]) => this.trackTeardown(id, entry))
    await Promise.all([...this.pendingTeardowns.values(), ...teardowns])
  }

  private trackTeardown(id: string, entry: ManagedSource): Promise<void> {
    const prev = this.pendingTeardowns.get(id) ?? Promise.resolve()
    const next = prev
      .catch(() => {})
      .then(() => this.teardownEntry(id, entry))
      .finally(() => {
        if (this.pendingTeardowns.get(id) === next) {
          this.pendingTeardowns.delete(id)
        }
      })
    this.pendingTeardowns.set(id, next)
    return next
  }

  private createEntry(record: SourceRecord): ManagedSource {
    const logDir = path.join(this.famlrHome, 'logs', 'sources')
    fs.mkdirSync(logDir, { recursive: true })
    const logPath = path.join(logDir, `${record.id}.log`)
    const logStream = fs.createWriteStream(logPath, { flags: 'a' })

    return {
      record,
      signature: sourceSignature(record),
      consecutiveFailures: record.health?.consecutiveFailures ?? 0,
      logStream,
      stopping: false,
    }
  }

  private async teardownEntry(_id: string, entry: ManagedSource): Promise<void> {
    entry.stopping = true
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }

    const child = entry.activeChild
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(forceTimer)
          resolve()
        }
        child.once('exit', done)
        child.once('error', done)
        killProcessGroup(child, 'SIGTERM')

        const forceTimer = setTimeout(() => {
          killProcessGroup(child, 'SIGKILL')
          done()
        }, this.stopTimeoutMs)
      })
    }

    await new Promise<void>((resolve) => {
      entry.logStream.end(() => resolve())
    })
  }

  private launchEntry(entry: ManagedSource): void {
    if (!this.running || entry.stopping) return

    if (entry.record.kind === 'daemon') {
      this.spawnDaemon(entry)
    } else if (entry.record.kind === 'interval') {
      this.runScheduledOnce(entry)
    } else if (entry.record.kind === 'cron') {
      this.scheduleNextCron(entry)
    }
  }

  private spawnChild(entry: ManagedSource): ChildProcess {
    const child = spawn('/bin/sh', ['-c', entry.record.command], {
      cwd: entry.record.cwd ?? this.famlrHome,
      detached: true,
      env: {
        ...process.env,
        FAMLR_HOME: this.famlrHome,
        FAMLR_SOCKET: this.socketPath,
        FAMLR_SOURCE_ID: entry.record.id,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    child.stdout?.on('data', (chunk: Buffer) => {
      if (!entry.logStream.writableEnded) {
        entry.logStream.write(chunk)
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (!entry.logStream.writableEnded) {
        entry.logStream.write(chunk)
      }
    })

    entry.activeChild = child
    return child
  }

  private computeBackoffMs(failures: number): number {
    return Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** Math.max(0, failures - 1))
  }

  private safeUpdateHealth(id: string, health: NonNullable<SourceRecord['health']>): void {
    try {
      if (this.store.sources.get(id)) {
        this.store.sources.updateHealth(id, health)
      }
    } catch {
      // ignore if store was closed during shutdown
    }
  }

  private spawnDaemon(entry: ManagedSource): void {
    if (!this.running || entry.stopping) return
    const nowIso = new Date().toISOString()
    const child = this.spawnChild(entry)

    this.safeUpdateHealth(entry.record.id, {
      ok: true,
      status: 'ok',
      consecutiveFailures: entry.consecutiveFailures,
      lastCheckAt: nowIso,
      lastRunAt: nowIso,
    })

    let settled = false
    const onFailure = (errMsg: string) => {
      if (settled) return
      settled = true
      if (entry.activeChild === child) {
        entry.activeChild = undefined
      }
      if (!this.running || entry.stopping) return

      entry.consecutiveFailures += 1
      const delayMs = this.computeBackoffMs(entry.consecutiveFailures)
      const atIso = new Date().toISOString()
      const nextRunAt = new Date(Date.now() + delayMs).toISOString()

      this.safeUpdateHealth(entry.record.id, {
        ok: false,
        status: 'failing',
        consecutiveFailures: entry.consecutiveFailures,
        lastCheckAt: atIso,
        lastRunAt: atIso,
        error: errMsg,
        lastError: errMsg,
        nextRunAt,
      })

      entry.timer = setTimeout(() => {
        entry.timer = undefined
        this.spawnDaemon(entry)
      }, delayMs)
    }

    child.once('error', (err) => {
      if (!entry.logStream.writableEnded) {
        entry.logStream.write(`[spawn error] ${err.message}\n`)
      }
      onFailure(`Daemon spawn error: ${err.message}`)
    })

    child.once('exit', (code, signal) => {
      onFailure(`Daemon exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`)
    })
  }

  private scheduleNextCron(entry: ManagedSource): void {
    if (!this.running || entry.stopping) return
    let delayMs: number
    try {
      delayMs = nextCronDelayMs(entry.record.schedule ?? '* * * * *')
    } catch (err) {
      const atIso = new Date().toISOString()
      const errMsg = err instanceof Error ? err.message : String(err)
      entry.consecutiveFailures += 1
      this.safeUpdateHealth(entry.record.id, {
        ok: false,
        status: 'failing',
        consecutiveFailures: entry.consecutiveFailures,
        lastCheckAt: atIso,
        error: errMsg,
        lastError: errMsg,
      })
      return
    }

    entry.timer = setTimeout(() => {
      entry.timer = undefined
      this.runScheduledOnce(entry)
    }, delayMs)
  }

  private runScheduledOnce(entry: ManagedSource): void {
    if (!this.running || entry.stopping) return

    const timeoutMs =
      typeof entry.record.config?.timeoutMs === 'number' && entry.record.config.timeoutMs > 0
        ? entry.record.config.timeoutMs
        : this.defaultTimeoutMs

    const startedAt = new Date().toISOString()
    const child = this.spawnChild(entry)
    let timedOut = false
    let killEscalationTimer: NodeJS.Timeout | undefined

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      killProcessGroup(child, 'SIGTERM')
      killEscalationTimer = setTimeout(() => {
        killProcessGroup(child, 'SIGKILL')
      }, 500)
    }, timeoutMs)

    let settled = false
    const finish = (succeeded: boolean, errMsg?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (killEscalationTimer) clearTimeout(killEscalationTimer)
      if (entry.activeChild === child) {
        entry.activeChild = undefined
      }
      if (!this.running || entry.stopping) return

      const finishedAt = new Date().toISOString()

      if (succeeded) {
        entry.consecutiveFailures = 0
        const delayMs =
          entry.record.kind === 'cron'
            ? nextCronDelayMs(entry.record.schedule ?? '* * * * *')
            : parseIntervalMs(entry.record.schedule, entry.record.config)
        const nextRunAt = new Date(Date.now() + delayMs).toISOString()

        this.safeUpdateHealth(entry.record.id, {
          ok: true,
          status: 'ok',
          consecutiveFailures: 0,
          lastCheckAt: finishedAt,
          lastRunAt: startedAt,
          lastSuccessAt: finishedAt,
          nextRunAt,
        })

        entry.timer = setTimeout(() => {
          entry.timer = undefined
          this.runScheduledOnce(entry)
        }, delayMs)
      } else {
        entry.consecutiveFailures += 1
        const backoffMs = this.computeBackoffMs(entry.consecutiveFailures)
        const nextRunAt = new Date(Date.now() + backoffMs).toISOString()
        const message = errMsg ?? 'Source run failed'

        this.safeUpdateHealth(entry.record.id, {
          ok: false,
          status: 'failing',
          consecutiveFailures: entry.consecutiveFailures,
          lastCheckAt: finishedAt,
          lastRunAt: startedAt,
          error: message,
          lastError: message,
          nextRunAt,
        })

        entry.timer = setTimeout(() => {
          entry.timer = undefined
          this.runScheduledOnce(entry)
        }, backoffMs)
      }
    }

    child.once('error', (err) => {
      if (!entry.logStream.writableEnded) {
        entry.logStream.write(`[spawn error] ${err.message}\n`)
      }
      finish(false, `Source spawn error: ${err.message}`)
    })

    child.once('exit', (code, signal) => {
      const succeeded = !timedOut && code === 0
      const errMsg = timedOut
        ? `Source run timed out after ${timeoutMs}ms`
        : `Source run failed (code=${code ?? 'null'}, signal=${signal ?? 'null'})`
      finish(succeeded, errMsg)
    })
  }
}
