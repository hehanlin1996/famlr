import type { TriggerInput } from '../bus/protocol.ts'
import type { PolicyConfig, SourceRecord } from '../store/index.ts'
import { execFile } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { CronExpressionParser } from 'cron-parser'
import { z } from 'zod'
import { BusClient } from '../bus/client.ts'
import { pruneExpiredAttachments } from '../daemon/attachments-retention.ts'
import { DEFAULT_MEMORY_UPKEEP_PROMPT, isInQuietHours } from '../store/index.ts'

const execFileAsync = promisify(execFile)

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
    probeCommand: z.string().min(1).optional(),
    probeTimeoutMs: z.number().int().positive().optional(),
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

export interface ProbeResult {
  exitCode: number
  stdout: string
}

export type ProbeRunner = (command: string, timeoutMs: number) => Promise<ProbeResult>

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

export interface WaitingWakeupOptions {
  ticketId: string
  goalId?: string
  at: string
  prompt?: string
  jobId?: string
  catchUpWindowMs?: number
  respectQuietHours?: boolean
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

/**
 * Registers a one-shot `at` wakeup cron job for a `waiting` ticket via the Bus RPC.
 */
export async function scheduleWaitingWakeup(
  client: BusClient,
  options: WaitingWakeupOptions,
): Promise<CronJobSpec> {
  const job = createWaitingWakeupJob(options)
  const sourcesResult = await client.rpc<{ items: SourceRecord[] }>({
    method: 'query',
    target: 'sources',
  })
  const cronSource = sourcesResult.items.find(s => s.id === 'cron') ?? createDefaultCronSourceRecord()
  const updatedSource = upsertCronJobInSource(cronSource, job)
  await client.rpc({
    method: 'configure',
    target: 'source',
    source: updatedSource,
    actor: 'waiting-wakeup',
  })
  return job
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

async function evaluateAllJobs(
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
function resolveCronTickOptions(
  famlrHomeOrOptions?: string | { famlrHome?: string, runProbe?: ProbeRunner },
): { famlrHome?: string, runProbe?: ProbeRunner } {
  if (typeof famlrHomeOrOptions === 'string') {
    return { famlrHome: famlrHomeOrOptions }
  }
  return famlrHomeOrOptions ?? {}
}

export async function runCronTick(
  client: BusClient,
  now: Date = new Date(),
  famlrHomeOrOptions?: string | { famlrHome?: string, runProbe?: ProbeRunner },
): Promise<number> {
  const { famlrHome, runProbe } = resolveCronTickOptions(famlrHomeOrOptions)
  const state = await loadActiveCronState(client)
  if (!state) {
    return 0
  }

  const evalContext: CronEvalContext & { runProbe?: ProbeRunner } = {
    nowMs: now.getTime(),
    nowIso: now.toISOString(),
    quietHours: state.quietHours,
    runProbe,
  }
  const { triggersToEmit, nextCursor, isCursorChanged } = await evaluateAllJobs(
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
  await runCronTick(client, new Date(), famlrHome)
  return 0
}

const isDirectExecution
  = typeof process.argv[1] === 'string'
    && (path.basename(process.argv[1]) === 'cron.ts' || path.basename(process.argv[1]) === 'cron.js')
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
