import process from 'node:process'
import { logStderr } from '../core/index.ts'

/**
 * Explicit lifecycle state machine for `FamlrDaemon`:
 *
 * - `idle`: constructed, no OS or SQLite resources acquired
 * - `starting`: acquiring lockfile, auth tokens, SQLite store, plugins, and subsystems
 * - `recovering`: running crash-recovery sweeps and reconciling interrupted worker panes
 * - `running`: Bus socket bound, SourceSupervisor active, pass scheduler accepting work
 * - `stopping`: draining timers and tearing down owned resources in reverse (LIFO) order
 * - `stopped`: cleanly shut down; all owned resources released
 * - `failed`: partial startup or fatal runtime error unwound all owned resources
 */
export type DaemonLifecycleState
  = | 'idle'
    | 'starting'
    | 'recovering'
    | 'running'
    | 'stopping'
    | 'stopped'
    | 'failed'

export type ScheduledPassReason = 'startup' | 'immediate' | 'interval' | 'eval_deadline'

export type PassErrorKind = 'retryable' | 'fatal'

export interface DaemonPassStats {
  completedPasses: number
  retryableErrors: number
  fatalErrors: number
  consecutiveErrors: number
  lastError?: string
}

/**
 * Unrecoverable daemon-level error (e.g. storage corruption) that triggers controlled
 * daemon shutdown instead of retrying on the next scheduler tick.
 */
export class DaemonFatalError extends Error {
  readonly code: string

  constructor(message: string, options?: { code?: string, cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'DaemonFatalError'
    this.code = options?.code ?? 'DAEMON_FATAL'
  }
}

const FATAL_SQLITE_CODES = new Set([
  'SQLITE_CORRUPT',
  'SQLITE_NOTADB',
  'SQLITE_IOERR_CORRUPTFS',
])

const FATAL_MESSAGE_PATTERN = /database disk image is malformed|file is not a database/i

/**
 * Classifies an error thrown during a scheduled daemon pass into `fatal` (storage corruption
 * or explicit `DaemonFatalError`) vs `retryable` (transient CLI/IPC/host/network failure).
 */
export function classifyDaemonPassError(error: unknown): PassErrorKind {
  if (error instanceof DaemonFatalError) {
    return 'fatal'
  }
  if (error !== null && typeof error === 'object') {
    const record = error as { code?: unknown, errstr?: unknown, message?: unknown }
    if (typeof record.code === 'string' && FATAL_SQLITE_CODES.has(record.code)) {
      return 'fatal'
    }
    if (typeof record.errstr === 'string' && FATAL_MESSAGE_PATTERN.test(record.errstr)) {
      return 'fatal'
    }
    if (typeof record.message === 'string' && FATAL_MESSAGE_PATTERN.test(record.message)) {
      return 'fatal'
    }
  }
  return 'retryable'
}

/**
 * Tracks pass completion and error counters and logs structured retryable vs fatal diagnostics.
 */
export class DaemonPassTracker {
  private readonly stats: DaemonPassStats = {
    completedPasses: 0,
    retryableErrors: 0,
    fatalErrors: 0,
    consecutiveErrors: 0,
  }

  recordCompleted(): void {
    this.stats.completedPasses += 1
    this.stats.consecutiveErrors = 0
  }

  recordFailure(reason: ScheduledPassReason, error: unknown): PassErrorKind {
    const classification = classifyDaemonPassError(error)
    const message = error instanceof Error ? error.message : String(error)
    this.stats.lastError = message
    this.stats.consecutiveErrors += 1
    if (classification === 'fatal') {
      this.stats.fatalErrors += 1
      logStderr('daemon', 'pass.fatal', {
        reason,
        consecutiveErrors: this.stats.consecutiveErrors,
        error: message,
      })
      return 'fatal'
    }
    this.stats.retryableErrors += 1
    logStderr('daemon', 'pass.error', {
      reason,
      classification: 'retryable',
      consecutiveErrors: this.stats.consecutiveErrors,
      error: message,
    })
    return 'retryable'
  }

  snapshot(): Readonly<DaemonPassStats> {
    return { ...this.stats }
  }
}

interface OwnedResource {
  readonly label: string
  readonly teardown: () => void | Promise<void>
}

/**
 * Tracks resources acquired during `FamlrDaemon.start()` and releases them in strict LIFO
 * order on either partial-startup failure or normal `stop()`.
 */
export class DaemonResourceStack {
  private readonly stack: OwnedResource[] = []

  own(label: string, teardown: () => void | Promise<void>): void {
    this.stack.push({ label, teardown })
  }

  get size(): number {
    return this.stack.length
  }

  labels(): string[] {
    return this.stack.map(entry => entry.label)
  }

  async unwindAll(phase: 'startup_rollback' | 'shutdown'): Promise<void> {
    while (this.stack.length > 0) {
      const resource = this.stack.pop()!
      try {
        await resource.teardown()
      }
      catch (error) {
        logStderr('daemon', 'resource.teardown_error', {
          phase,
          resource: resource.label,
          pid: process.pid,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
}
