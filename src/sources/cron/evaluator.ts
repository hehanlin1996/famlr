import type { TriggerInput } from '../../bus/protocol.ts'
import type { SourceRecord } from '../../store/index.ts'
import type {
  CronCursor,
  CronEvalContext,
  CronJobCursor,
  CronJobSpec,
  ProbeResult,
  ProbeRunner,
  WaitingWakeupOptions,
} from './types.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { CronExpressionParser } from 'cron-parser'
import { isInQuietHours } from '../../store/index.ts'
import {
  CronJobSpecSchema,
  CronSourceConfigSchema,
  DEFAULT_MEMORY_UPKEEP_JOB,
} from './types.ts'

const execFileAsync = promisify(execFile)

interface CronTriggerTiming {
  nowIso: string
  scheduledAtIso: string
  idSuffix: string
}

interface CronEvalOutcome {
  trigger?: TriggerInput
  nextState?: CronJobCursor
}

function buildCronTrigger(job: CronJobSpec, timing: CronTriggerTiming): TriggerInput {
  const thread = { source: 'cron', id: job.id }
  return {
    id: `cron-${job.id}-${timing.idSuffix}`,
    source: 'cron',
    threads: [thread],
    actor: { source: 'cron', id: 'cron', name: 'Cron' },
    isOwner: true,
    strength: 'explicit',
    at: timing.nowIso,
    text: job.prompt,
    meta: {
      ...job.meta,
      jobId: job.id,
      jobKind: job.kind,
      silentUpkeep: Boolean(job.silentUpkeep),
      scheduledAt: timing.scheduledAtIso,
    },
  }
}

export function resolveJobs(source: SourceRecord): CronJobSpec[] {
  const rawConfig = source.config ?? {}
  if (!Object.hasOwn(rawConfig, 'jobs') || rawConfig.jobs === undefined) {
    return [DEFAULT_MEMORY_UPKEEP_JOB]
  }
  return CronSourceConfigSchema.parse(rawConfig).jobs
}

function parseOptionalTimestamp(value?: string): number | undefined {
  return value !== undefined && value !== '' ? Date.parse(value) : undefined
}

function evaluateCronJob(
  job: CronJobSpec,
  previousState: CronJobCursor,
  context: CronEvalContext & { isQuietActive: boolean },
): CronEvalOutcome {
  if (job.expr === undefined || job.expr === '') {
    return {}
  }

  const interval = CronExpressionParser.parse(job.expr, {
    currentDate: new Date(context.nowMs + 1),
    tz: job.timezone ?? 'UTC',
  })
  const latestScheduled = interval.prev().toDate()
  const latestMs = latestScheduled.getTime()
  const lastTriggeredMs = parseOptionalTimestamp(previousState.lastTriggeredAt)

  if (lastTriggeredMs !== undefined && latestMs <= lastTriggeredMs) {
    return {}
  }

  const ageMs = context.nowMs - latestMs
  if (ageMs < 0 || ageMs > job.catchUpWindowMs || context.isQuietActive) {
    return {}
  }

  return {
    trigger: buildCronTrigger(job, {
      nowIso: context.nowIso,
      scheduledAtIso: latestScheduled.toISOString(),
      idSuffix: String(latestMs),
    }),
    nextState: {
      ...previousState,
      lastTriggeredAt: context.nowIso,
    },
  }
}

function evaluateHeartbeatJob(
  job: CronJobSpec,
  previousState: CronJobCursor,
  context: CronEvalContext & { isQuietActive: boolean },
): CronEvalOutcome {
  if (job.intervalMs === undefined || job.intervalMs <= 0 || context.isQuietActive) {
    return {}
  }

  const lastTriggeredMs = parseOptionalTimestamp(previousState.lastTriggeredAt)
  if (lastTriggeredMs !== undefined && context.nowMs - lastTriggeredMs < job.intervalMs) {
    return {}
  }

  return {
    trigger: buildCronTrigger(job, {
      nowIso: context.nowIso,
      scheduledAtIso: context.nowIso,
      idSuffix: String(context.nowMs),
    }),
    nextState: {
      ...previousState,
      lastTriggeredAt: context.nowIso,
    },
  }
}

function evaluateAtJob(
  job: CronJobSpec,
  previousState: CronJobCursor,
  context: CronEvalContext & { isQuietActive: boolean },
): CronEvalOutcome {
  if (
    job.at === undefined
    || job.at === ''
    || previousState.status === 'completed'
    || previousState.status === 'expired'
  ) {
    return {}
  }

  const atMs = Date.parse(job.at)
  if (Number.isNaN(atMs) || context.nowMs < atMs) {
    return {}
  }

  if (context.nowMs - atMs > job.catchUpWindowMs) {
    return {
      nextState: {
        ...previousState,
        status: 'expired',
        completedAt: context.nowIso,
      },
    }
  }

  if (context.isQuietActive) {
    return {}
  }

  return {
    trigger: buildCronTrigger(job, {
      nowIso: context.nowIso,
      scheduledAtIso: new Date(atMs).toISOString(),
      idSuffix: String(atMs),
    }),
    nextState: {
      ...previousState,
      status: 'completed',
      lastTriggeredAt: context.nowIso,
      completedAt: context.nowIso,
    },
  }
}

function evaluateJob(
  job: CronJobSpec,
  previousState: CronJobCursor,
  context: CronEvalContext,
): CronEvalOutcome {
  const isQuietActive
    = job.respectQuietHours && context.quietHours !== undefined
      ? isInQuietHours(context.nowIso, context.quietHours)
      : false
  const fullContext = { ...context, isQuietActive }

  switch (job.kind) {
    case 'cron': {
      return evaluateCronJob(job, previousState, fullContext)
    }
    case 'heartbeat': {
      return evaluateHeartbeatJob(job, previousState, fullContext)
    }
    case 'at': {
      return evaluateAtJob(job, previousState, fullContext)
    }
  }
}

/**
 * Executes a deterministic shell probe command with a timeout, returning exit code and stdout.
 */
export async function runProbeCommand(command: string, timeoutMs = 10_000): Promise<ProbeResult> {
  try {
    const { stdout } = await execFileAsync('sh', ['-c', command], {
      timeout: timeoutMs,
      encoding: 'utf8',
    })
    return { exitCode: 0, stdout }
  }
  catch (error) {
    const errorInfo = error as { code?: number | string, stdout?: unknown }
    return {
      exitCode: typeof errorInfo.code === 'number' ? errorInfo.code : 1,
      stdout: typeof errorInfo.stdout === 'string' ? errorInfo.stdout : '',
    }
  }
}

/**
 * Builds a one-shot `at` CronJobSpec paired with a `waiting` ticket and optional `goalId`.
 */
export function createWaitingWakeupJob(options: WaitingWakeupOptions): CronJobSpec {
  const atMs = Date.parse(options.at)
  const suffix = String(Number.isNaN(atMs) ? Date.now() : atMs)
  return CronJobSpecSchema.parse({
    id: options.jobId ?? `waiting-${options.ticketId}-${suffix}`,
    name: `Waiting wakeup for ${options.ticketId}`,
    kind: 'at',
    enabled: true,
    at: options.at,
    prompt: options.prompt ?? `Follow up on waiting ticket ${options.ticketId}`,
    ...(options.catchUpWindowMs !== undefined && { catchUpWindowMs: options.catchUpWindowMs }),
    ...(options.respectQuietHours !== undefined && { respectQuietHours: options.respectQuietHours }),
    meta: {
      ticketId: options.ticketId,
      ...(options.goalId !== undefined && options.goalId !== '' && { goalId: options.goalId }),
      wakeupReason: 'waiting_timeout',
    },
  })
}

/**
 * Inserts or replaces a CronJobSpec by id inside a `cron` SourceRecord.
 */
export function upsertCronJobInSource(source: SourceRecord, job: CronJobSpec): SourceRecord {
  const existingJobs = resolveJobs(source).filter(entry => entry.id !== job.id)
  return {
    ...source,
    config: {
      ...source.config,
      jobs: [...existingJobs, job],
    },
  }
}

async function applyProbeGate(
  job: CronJobSpec,
  trigger: TriggerInput,
  runProbe: ProbeRunner,
): Promise<TriggerInput | undefined> {
  if (job.probeCommand === undefined || job.probeCommand === '') {
    return trigger
  }
  const result = await runProbe(job.probeCommand, job.probeTimeoutMs ?? 10_000)
  const trimmed = result.stdout.trim()
  if (trimmed === '' || trimmed === 'SILENT' || result.exitCode !== 0) {
    return undefined
  }
  return {
    ...trigger,
    text: `${trigger.text}\n\n[Probe output]\n${trimmed}`,
    meta: {
      ...trigger.meta,
      probeOutput: trimmed,
    },
  }
}

async function evaluateAndGateJob(
  job: CronJobSpec,
  previousState: CronJobCursor,
  evalContext: CronEvalContext & { runProbe?: ProbeRunner },
): Promise<CronEvalOutcome> {
  const outcome = evaluateJob(job, previousState, evalContext)
  if (!outcome.trigger) {
    return outcome
  }
  const gatedTrigger = await applyProbeGate(job, outcome.trigger, evalContext.runProbe ?? runProbeCommand)
  return {
    trigger: gatedTrigger,
    nextState: outcome.nextState,
  }
}

export async function evaluateAllJobs(
  jobs: CronJobSpec[],
  cursor: CronCursor,
  evalContext: CronEvalContext & { runProbe?: ProbeRunner },
): Promise<{ triggersToEmit: TriggerInput[], nextCursor: CronCursor, isCursorChanged: boolean }> {
  const nextCursor: CronCursor = { jobs: { ...cursor.jobs } }
  const triggersToEmit: TriggerInput[] = []
  let isCursorChanged = false

  for (const job of jobs) {
    if (!job.enabled) {
      continue
    }

    try {
      const outcome = await evaluateAndGateJob(job, nextCursor.jobs[job.id] ?? {}, evalContext)
      if (outcome.trigger) {
        triggersToEmit.push(outcome.trigger)
      }
      if (outcome.nextState) {
        nextCursor.jobs[job.id] = outcome.nextState
        isCursorChanged = true
      }
    }
    catch (error) {
      console.error(`[cron] job ${job.id} failed:`, error)
    }
  }

  return { triggersToEmit, nextCursor, isCursorChanged }
}
