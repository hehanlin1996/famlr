import type { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import type { SourceRecord, SqliteStore } from '../store/index.ts'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { CronExpressionParser } from 'cron-parser'
import { formatLogLine } from '../core/index.ts'

export interface SourceSupervisorOptions {
  store: SqliteStore
  famlrHome: string
  socketPath: string
  busToken?: string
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

const INTERVAL_UNIT_MS = new Map<string, number>([
  ['ms', 1],
  ['s', 1000],
  ['m', 60_000],
  ['h', 3_600_000],
])

export function parseIntervalMs(schedule: string | undefined, config: Record<string, unknown>): number {
  if (typeof config.intervalMs === 'number' && config.intervalMs > 0) {
    return config.intervalMs
  }
  if (schedule === undefined || schedule === '') {
    return 60_000
  }
  const trimmed = schedule.trim()
  const match = /^(\d+(?:\.\d+)?)\s*(ms|[smh])?$/i.exec(trimmed)
  if (!match) {
    return 60_000
  }
  const value = Number(match[1])
  const unit = (match[2] ?? 'ms').toLowerCase()
  const multiplier = INTERVAL_UNIT_MS.get(unit)
  return multiplier === undefined ? 60_000 : Math.max(10, Math.round(value * multiplier))
}

function nextCronDelayMs(schedule: string): number {
  const expression = CronExpressionParser.parse(schedule)
  const nextDate = expression.next().toDate()
  return Math.max(10, nextDate.getTime() - Date.now())
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined)
    return
  try {
    process.kill(-child.pid, signal)
  }
  catch {
    try {
      child.kill(signal)
    }
    catch {
      // process already exited
    }
  }
}

function logSourceLifecycle(
  entry: ManagedSource,
  event: string,
  fields: Record<string, unknown>,
): void {
  const line = formatLogLine('supervisor', event, { sourceId: entry.record.id, ...fields })
  process.stderr.write(line)
  if (!entry.logStream.writableEnded) {
    entry.logStream.write(line)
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
  private readonly busToken?: string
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
    this.busToken = options.busToken
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000
    this.baseBackoffMs = options.baseBackoffMs ?? 1000
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5000
  }

  private async trackTeardown(id: string, entry: ManagedSource): Promise<void> {
    const previous = this.pendingTeardowns.get(id) ?? Promise.resolve()
    const next = (async (): Promise<void> => {
      try {
        await previous
      }
      catch {
        // ignore previous teardown error
      }
      await this.teardownEntry(id, entry)
    })()
    this.pendingTeardowns.set(id, next)
    try {
      await next
    }
    finally {
      if (this.pendingTeardowns.get(id) === next) {
        this.pendingTeardowns.delete(id)
      }
    }
  }

  private createEntry(record: SourceRecord): ManagedSource {
    const logDirectory = path.join(this.famlrHome, 'logs', 'sources')
    fs.mkdirSync(logDirectory, { recursive: true })
    const logPath = path.join(logDirectory, `${record.id}.log`)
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
        let isSettled = false
        let forceTimer: NodeJS.Timeout | undefined
        const done = (): void => {
          if (isSettled)
            return
          isSettled = true
          if (forceTimer !== undefined) {
            clearTimeout(forceTimer)
          }
          resolve()
        }
        child.once('exit', done)
        child.once('error', done)
        killProcessGroup(child, 'SIGTERM')

        forceTimer = setTimeout(() => {
          killProcessGroup(child, 'SIGKILL')
          done()
        }, this.stopTimeoutMs)
      })
    }

    await new Promise<void>((resolve) => {
      entry.logStream.end(() => resolve())
    })
  }

  private stopRemovedSources(desired: Map<string, SourceRecord>): void {
    for (const [id, entry] of this.managed) {
      const next = desired.get(id)
      if (!next || sourceSignature(next) !== entry.signature) {
        this.managed.delete(id)
        void this.trackTeardown(id, entry)
      }
    }
  }

  private startSourceAfterPending(id: string, pending: Promise<void>): void {
    void (async () => {
      await pending
      if (!this.running || this.managed.has(id))
        return
      const latest = this.store.sources.get(id)
      if (!latest || !latest.enabled || latest.command.trim() === '')
        return
      const entry = this.createEntry(latest)
      this.managed.set(id, entry)
      this.launchEntry(entry)
    })()
  }

  private startDesiredSources(desired: Map<string, SourceRecord>): void {
    for (const [id, record] of desired) {
      if (this.managed.has(id))
        continue
      const pending = this.pendingTeardowns.get(id)
      if (pending) {
        this.startSourceAfterPending(id, pending)
      }
      else {
        const entry = this.createEntry(record)
        this.managed.set(id, entry)
        this.launchEntry(entry)
      }
    }
  }

  private launchEntry(entry: ManagedSource): void {
    if (!this.running || entry.stopping)
      return

    switch (entry.record.kind) {
      case 'daemon': {
        this.spawnDaemon(entry)

        break
      }
      case 'interval': {
        this.runScheduledOnce(entry)

        break
      }
      case 'cron': {
        this.scheduleNextCron(entry)

        break
      }
    // No default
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
        ...(this.busToken !== undefined && this.busToken !== '' && { FAMLR_BUS_TOKEN: this.busToken }),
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
    logSourceLifecycle(entry, 'source.spawn', {
      kind: entry.record.kind,
      pid: child.pid,
    })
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
    }
    catch {
      // ignore if store was closed during shutdown
    }
  }

  private scheduleDaemonBackoff(entry: ManagedSource, errorMessage: string): void {
    entry.consecutiveFailures += 1
    const delayMs = this.computeBackoffMs(entry.consecutiveFailures)
    const atIso = new Date().toISOString()
    const nextRunAt = new Date(Date.now() + delayMs).toISOString()

    logSourceLifecycle(entry, 'source.backoff', {
      kind: entry.record.kind,
      failures: entry.consecutiveFailures,
      backoffMs: delayMs,
      error: errorMessage,
    })

    this.safeUpdateHealth(entry.record.id, {
      ok: false,
      status: 'failing',
      consecutiveFailures: entry.consecutiveFailures,
      lastCheckAt: atIso,
      lastRunAt: atIso,
      error: errorMessage,
      lastError: errorMessage,
      nextRunAt,
    })

    entry.timer = setTimeout(() => {
      entry.timer = undefined
      this.spawnDaemon(entry)
    }, delayMs)
  }

  private spawnDaemon(entry: ManagedSource): void {
    if (!this.running || entry.stopping)
      return
    const nowIso = new Date().toISOString()
    const child = this.spawnChild(entry)

    this.safeUpdateHealth(entry.record.id, {
      ok: true,
      status: 'ok',
      consecutiveFailures: entry.consecutiveFailures,
      lastCheckAt: nowIso,
      lastRunAt: nowIso,
    })

    let isSettled = false
    const onFailure = (errorMessage: string): void => {
      if (isSettled)
        return
      isSettled = true
      if (entry.activeChild === child) {
        entry.activeChild = undefined
      }
      if (!this.running || entry.stopping)
        return
      this.scheduleDaemonBackoff(entry, errorMessage)
    }

    child.once('error', (error) => {
      logSourceLifecycle(entry, 'source.error', { kind: entry.record.kind, error: error.message })
      onFailure(`Daemon spawn error: ${error.message}`)
    })

    child.once('exit', (code, signal) => {
      logSourceLifecycle(entry, 'source.exit', {
        kind: entry.record.kind,
        code: code ?? 'null',
        signal: signal ?? 'null',
      })
      onFailure(`Daemon exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`)
    })
  }

  private scheduleNextCron(entry: ManagedSource): void {
    if (!this.running || entry.stopping)
      return
    let delayMs: number
    try {
      delayMs = nextCronDelayMs(entry.record.schedule ?? '* * * * *')
    }
    catch (error) {
      const atIso = new Date().toISOString()
      const errorMessage = error instanceof Error ? error.message : String(error)
      entry.consecutiveFailures += 1
      this.safeUpdateHealth(entry.record.id, {
        ok: false,
        status: 'failing',
        consecutiveFailures: entry.consecutiveFailures,
        lastCheckAt: atIso,
        error: errorMessage,
        lastError: errorMessage,
      })
      return
    }

    entry.timer = setTimeout(() => {
      entry.timer = undefined
      this.runScheduledOnce(entry)
    }, delayMs)
  }

  private handleScheduledSuccess(entry: ManagedSource, startedAt: string, finishedAt: string): void {
    entry.consecutiveFailures = 0
    const delayMs
      = entry.record.kind === 'cron'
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
  }

  private handleScheduledFailure(
    entry: ManagedSource,
    details: { startedAt: string, finishedAt: string, errorMessage?: string },
  ): void {
    entry.consecutiveFailures += 1
    const backoffMs = this.computeBackoffMs(entry.consecutiveFailures)
    const nextRunAt = new Date(Date.now() + backoffMs).toISOString()
    const message = details.errorMessage ?? 'Source run failed'

    logSourceLifecycle(entry, 'source.backoff', {
      kind: entry.record.kind,
      failures: entry.consecutiveFailures,
      backoffMs,
      error: message,
    })

    this.safeUpdateHealth(entry.record.id, {
      ok: false,
      status: 'failing',
      consecutiveFailures: entry.consecutiveFailures,
      lastCheckAt: details.finishedAt,
      lastRunAt: details.startedAt,
      error: message,
      lastError: message,
      nextRunAt,
    })

    entry.timer = setTimeout(() => {
      entry.timer = undefined
      this.runScheduledOnce(entry)
    }, backoffMs)
  }

  private runScheduledOnce(entry: ManagedSource): void {
    if (!this.running || entry.stopping)
      return

    const timeoutMs
      = typeof entry.record.config?.timeoutMs === 'number' && entry.record.config.timeoutMs > 0
        ? entry.record.config.timeoutMs
        : this.defaultTimeoutMs

    const startedAt = new Date().toISOString()
    const child = this.spawnChild(entry)
    let isTimedOut = false
    let killEscalationTimer: NodeJS.Timeout | undefined

    const timeoutTimer = setTimeout(() => {
      isTimedOut = true
      killProcessGroup(child, 'SIGTERM')
      killEscalationTimer = setTimeout(() => {
        killProcessGroup(child, 'SIGKILL')
      }, 500)
    }, timeoutMs)

    let isSettled = false
    const finish = (isSucceeded: boolean, errorMessage?: string): void => {
      if (isSettled)
        return
      isSettled = true
      clearTimeout(timeoutTimer)
      if (killEscalationTimer)
        clearTimeout(killEscalationTimer)
      if (entry.activeChild === child) {
        entry.activeChild = undefined
      }
      if (!this.running || entry.stopping)
        return

      const finishedAt = new Date().toISOString()
      if (isSucceeded) {
        this.handleScheduledSuccess(entry, startedAt, finishedAt)
      }
      else {
        this.handleScheduledFailure(entry, { startedAt, finishedAt, errorMessage })
      }
    }

    child.once('error', (error) => {
      logSourceLifecycle(entry, 'source.error', { kind: entry.record.kind, error: error.message })
      finish(false, `Source spawn error: ${error.message}`)
    })

    child.once('exit', (code, signal) => {
      logSourceLifecycle(entry, 'source.exit', {
        kind: entry.record.kind,
        code: code ?? 'null',
        signal: signal ?? 'null',
        timedOut: isTimedOut,
      })
      const isSucceeded = !isTimedOut && code === 0
      const errorMessage = isTimedOut
        ? `Source run timed out after ${timeoutMs}ms`
        : `Source run failed (code=${code ?? 'null'}, signal=${signal ?? 'null'})`
      finish(isSucceeded, errorMessage)
    })
  }

  start(): void {
    if (this.running)
      return
    this.running = true
    this.sync()
  }

  sync(): void {
    if (!this.running)
      return

    const desired = new Map<string, SourceRecord>()
    for (const s of this.store.sources.list()) {
      if (s.enabled && s.command.trim() !== '') {
        desired.set(s.id, s)
      }
    }

    this.stopRemovedSources(desired)
    this.startDesiredSources(desired)
  }

  async stop(): Promise<void> {
    this.running = false
    const entries = [...this.managed]
    this.managed.clear()

    const teardowns = entries.map(async ([id, entry]) => this.trackTeardown(id, entry))
    await Promise.all([...this.pendingTeardowns.values(), ...teardowns])
  }
}
