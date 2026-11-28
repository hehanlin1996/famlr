import type { TriggerInput } from '../bus/protocol.ts'
import type { PolicyConfig, SourceRecord } from '../store/index.ts'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { CronExpressionParser } from 'cron-parser'
import { z } from 'zod'
import { BusClient } from '../bus/client.ts'
import { pruneExpiredAttachments } from '../daemon/attachments-retention.ts'
import { DEFAULT_MEMORY_UPKEEP_PROMPT, isInQuietHours } from '../store/index.ts'

export const CronJobSpecSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().optional(),
    kind: z.enum(['cron', 'at', 'heartbeat']),
    enabled: z.boolean().default(true),
    expr: z.string().min(1).optional(),
    timezone: z.string().optional(),
    at: z.string().min(1).optional(),
    intervalMs: z.number().int().positive().optional(),
    prompt: z.string().min(1),
    catchUpWindowMs: z.number().int().nonnegative().default(86_400_000),
    respectQuietHours: z.boolean().default(true),
    silentUpkeep: z.boolean().optional(),
    meta: z.record(z.string(), z.unknown()).default({}),
  })
  .superRefine((value, context) => {
    if (value.kind === 'cron' && (value.expr === undefined || value.expr === '')) {
      context.addIssue({ code: 'custom', message: 'cron job requires expr', path: ['expr'] })
    }
    if (value.kind === 'at' && (value.at === undefined || value.at === '')) {
      context.addIssue({ code: 'custom', message: 'at job requires at timestamp', path: ['at'] })
    }
    if (value.kind === 'heartbeat' && (value.intervalMs === undefined || value.intervalMs <= 0)) {
      context.addIssue({
        code: 'custom',
        message: 'heartbeat job requires intervalMs',
        path: ['intervalMs'],
      })
    }
  })

export type CronJobSpec = z.infer<typeof CronJobSpecSchema>

export const CronSourceConfigSchema = z.object({
  jobs: z.array(CronJobSpecSchema).default([]),
})

export type CronSourceConfig = z.infer<typeof CronSourceConfigSchema>

export const CronJobCursorSchema = z.object({
  lastTriggeredAt: z.string().optional(),
  status: z.enum(['pending', 'completed', 'expired']).optional(),
  completedAt: z.string().optional(),
})

export const CronCursorSchema = z.object({
  jobs: z.record(z.string(), CronJobCursorSchema).default({}),
})

export type CronJobCursor = z.infer<typeof CronJobCursorSchema>
export type CronCursor = z.infer<typeof CronCursorSchema>

export const DEFAULT_MEMORY_UPKEEP_JOB: CronJobSpec = CronJobSpecSchema.parse({
  id: 'memory-upkeep',
  name: 'Memory Upkeep',
  kind: 'cron',
  enabled: true,
  expr: '0 2 * * *',
  prompt: DEFAULT_MEMORY_UPKEEP_PROMPT,
  catchUpWindowMs: 86_400_000,
  respectQuietHours: false,
  silentUpkeep: true,
  meta: { upkeep: true },
})

/**
 * Returns a default `SourceRecord` for the built-in `cron` source with the
 * `0 2 * * *` nightly Git-committed Memory Upkeep job seeded.
 */
export function createDefaultCronSourceRecord(): SourceRecord {
  return {
    id: 'cron',
    title: 'Built-in Cron & Heartbeat',
    kind: 'interval',
    command: 'famlr internal source-cron',
    schedule: '60000',
    mode: 'auto',
    config: { jobs: [DEFAULT_MEMORY_UPKEEP_JOB] },
    enabled: true,
  }
}

interface CronTriggerTiming {
  nowIso: string
  scheduledAtIso: string
  idSuffix: string
}

interface CronEvalContext {
  nowMs: number
  nowIso: string
  quietHours?: NonNullable<PolicyConfig['quietHours']>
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

function resolveJobs(source: SourceRecord): CronJobSpec[] {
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

function evaluateAllJobs(
  jobs: CronJobSpec[],
  cursor: CronCursor,
  evalContext: CronEvalContext,
): { triggersToEmit: TriggerInput[], nextCursor: CronCursor, isCursorChanged: boolean } {
  const nextCursor: CronCursor = { jobs: { ...cursor.jobs } }
  const triggersToEmit: TriggerInput[] = []
  let isCursorChanged = false

  for (const job of jobs) {
    if (!job.enabled) {
      continue
    }

    try {
      const outcome = evaluateJob(job, nextCursor.jobs[job.id] ?? {}, evalContext)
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

async function loadActiveCronState(
  client: BusClient,
): Promise<{ jobs: CronJobSpec[], cursor: CronCursor, quietHours?: NonNullable<PolicyConfig['quietHours']> } | undefined> {
  const sourcesResult = await client.rpc<{ items: SourceRecord[] }>({
    method: 'query',
    target: 'sources',
  })
  const cronSource = sourcesResult.items.find(s => s.id === 'cron')
  if (!cronSource || !cronSource.enabled) {
    return undefined
  }

  const policyEntry = await client.rpc<{ value: PolicyConfig } | null>({
    method: 'query',
    target: 'policy',
  })
  const policy = policyEntry?.value
  if (policy?.paused === true) {
    return undefined
  }

  const rawCursor = await client.getCursor('cron')
  const parsedCursor = CronCursorSchema.safeParse(rawCursor ?? {})
  return {
    jobs: resolveJobs(cronSource),
    cursor: parsedCursor.success ? parsedCursor.data : { jobs: {} },
    quietHours: policy?.quietHours,
  }
}

/**
 * Evaluates all configured `cron`, `at`, and `heartbeat` jobs against `now`,
 * coalescing missed ticks within `catchUpWindowMs` to at most one trigger per job,
 * respecting policy `quietHours`, and persisting per-job cursors in `sources/cron/cursor`.
 */
export async function runCronTick(
  client: BusClient,
  now: Date = new Date(),
  famlrHome?: string,
): Promise<number> {
  const state = await loadActiveCronState(client)
  if (!state) {
    return 0
  }

  const evalContext: CronEvalContext = {
    nowMs: now.getTime(),
    nowIso: now.toISOString(),
    quietHours: state.quietHours,
  }
  const { triggersToEmit, nextCursor, isCursorChanged } = evaluateAllJobs(
    state.jobs,
    state.cursor,
    evalContext,
  )

  if (triggersToEmit.length > 0) {
    await client.submitTriggers(triggersToEmit)
    const hasMemoryUpkeep = triggersToEmit.some(t => t.meta?.jobId === DEFAULT_MEMORY_UPKEEP_JOB.id)
    if (hasMemoryUpkeep && famlrHome !== undefined && famlrHome !== '') {
      pruneExpiredAttachments(famlrHome, { nowMs: now.getTime() })
    }
  }
  if (isCursorChanged) {
    await client.setCursor('cron', nextCursor)
  }

  return triggersToEmit.length
}

/**
 * CLI entrypoint for `famlr internal source-cron` invoked by `SourceSupervisor`.
 */
export async function runCronSourceCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const socketIndex = argv.indexOf('--socket')
  const famlrHome = process.env.FAMLR_HOME ?? path.join(process.env.HOME ?? '.', '.famlr')
  const socketPath
    = (socketIndex === -1 ? undefined : argv[socketIndex + 1])
      ?? process.env.FAMLR_SOCKET
      ?? path.join(famlrHome, 'famlr.sock')

  const client = new BusClient(socketPath)
  return runCronTick(client, new Date(), famlrHome)
}

const isDirectExecution
  = typeof process.argv[1] === 'string'
    && path.basename(process.argv[1]) === 'cron.ts'
    && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

async function runDirectCronCli(): Promise<void> {
  try {
    await runCronSourceCli()
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (isDirectExecution) {
  void runDirectCronCli()
}
