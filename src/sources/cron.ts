import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { CronExpressionParser } from 'cron-parser'
import { z } from 'zod'
import { BusClient } from '../bus/client.ts'
import type { TriggerInput } from '../bus/protocol.ts'
import { isInQuietHours, type PolicyConfig, type SourceRecord } from '../store/index.ts'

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
  .superRefine((val, ctx) => {
    if (val.kind === 'cron' && !val.expr) {
      ctx.addIssue({ code: 'custom', message: 'cron job requires expr', path: ['expr'] })
    }
    if (val.kind === 'at' && !val.at) {
      ctx.addIssue({ code: 'custom', message: 'at job requires at timestamp', path: ['at'] })
    }
    if (val.kind === 'heartbeat' && !val.intervalMs) {
      ctx.addIssue({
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
  prompt:
    'Nightly Memory Upkeep: review recent conversations and wiki notes, consolidate durable facts into the wiki, and commit updates to Git.',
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

function buildCronTrigger(
  job: CronJobSpec,
  nowIso: string,
  scheduledAtIso: string,
  idSuffix: string,
): TriggerInput {
  const thread = { source: 'cron', id: job.id }
  return {
    id: `cron-${job.id}-${idSuffix}`,
    source: 'cron',
    threads: [thread],
    actor: { source: 'cron', id: 'cron', name: 'Cron' },
    isOwner: true,
    strength: 'explicit',
    at: nowIso,
    text: job.prompt,
    meta: {
      ...job.meta,
      jobId: job.id,
      jobKind: job.kind,
      silentUpkeep: Boolean(job.silentUpkeep),
      scheduledAt: scheduledAtIso,
    },
  }
}

function resolveJobs(source: SourceRecord): CronJobSpec[] {
  const rawConfig = source.config ?? {}
  if (!Object.prototype.hasOwnProperty.call(rawConfig, 'jobs') || rawConfig.jobs === undefined) {
    return [DEFAULT_MEMORY_UPKEEP_JOB]
  }
  return CronSourceConfigSchema.parse(rawConfig).jobs
}

/**
 * Evaluates all configured `cron`, `at`, and `heartbeat` jobs against `now`,
 * coalescing missed ticks within `catchUpWindowMs` to at most one trigger per job,
 * respecting policy `quietHours`, and persisting per-job cursors in `sources/cron/cursor`.
 */
export async function runCronTick(client: BusClient, now: Date = new Date()): Promise<number> {
  const sourcesRes = await client.rpc<{ items: SourceRecord[] }>({
    method: 'query',
    target: 'sources',
  })
  const cronSource = sourcesRes.items.find((s) => s.id === 'cron')
  if (!cronSource || !cronSource.enabled) {
    return 0
  }

  const policyEntry = await client.rpc<{ value: PolicyConfig } | null>({
    method: 'query',
    target: 'policy',
  })
  const policy = policyEntry?.value
  if (policy?.paused) {
    return 0
  }

  const jobs = resolveJobs(cronSource)
  const rawCursor = await client.getCursor('cron')
  const parsedCursor = CronCursorSchema.safeParse(rawCursor ?? {})
  const cursor: CronCursor = parsedCursor.success ? parsedCursor.data : { jobs: {} }
  const nextCursor: CronCursor = { jobs: { ...cursor.jobs } }

  const nowMs = now.getTime()
  const nowIso = now.toISOString()
  const triggersToEmit: TriggerInput[] = []
  let cursorChanged = false

  for (const job of jobs) {
    if (!job.enabled) {
      continue
    }

    try {
      const prevState: CronJobCursor = nextCursor.jobs[job.id] ?? {}
      const quietActive =
        job.respectQuietHours && policy?.quietHours
          ? isInQuietHours(nowIso, policy.quietHours)
          : false

      if (job.kind === 'cron' && job.expr) {
        const interval = CronExpressionParser.parse(job.expr, {
          currentDate: new Date(nowMs + 1),
          tz: job.timezone ?? 'UTC',
        })
        const latestScheduled = interval.prev().toDate()
        const latestMs = latestScheduled.getTime()
        const lastTriggeredMs = prevState.lastTriggeredAt
          ? Date.parse(prevState.lastTriggeredAt)
          : undefined

        if (lastTriggeredMs !== undefined && latestMs <= lastTriggeredMs) {
          continue
        }

        const ageMs = nowMs - latestMs
        if (ageMs < 0 || ageMs > job.catchUpWindowMs) {
          continue
        }
        if (quietActive) {
          continue
        }

        triggersToEmit.push(
          buildCronTrigger(job, nowIso, latestScheduled.toISOString(), String(latestMs)),
        )
        nextCursor.jobs[job.id] = {
          ...prevState,
          lastTriggeredAt: nowIso,
        }
        cursorChanged = true
        continue
      }

      if (job.kind === 'heartbeat' && job.intervalMs) {
        if (quietActive) {
          continue
        }
        const lastTriggeredMs = prevState.lastTriggeredAt
          ? Date.parse(prevState.lastTriggeredAt)
          : undefined
        if (lastTriggeredMs !== undefined && nowMs - lastTriggeredMs < job.intervalMs) {
          continue
        }

        triggersToEmit.push(buildCronTrigger(job, nowIso, nowIso, String(nowMs)))
        nextCursor.jobs[job.id] = {
          ...prevState,
          lastTriggeredAt: nowIso,
        }
        cursorChanged = true
        continue
      }

      if (job.kind === 'at' && job.at) {
        if (prevState.status === 'completed' || prevState.status === 'expired') {
          continue
        }
        const atMs = Date.parse(job.at)
        if (Number.isNaN(atMs) || nowMs < atMs) {
          continue
        }

        const overdueMs = nowMs - atMs
        if (overdueMs > job.catchUpWindowMs) {
          nextCursor.jobs[job.id] = {
            ...prevState,
            status: 'expired',
            completedAt: nowIso,
          }
          cursorChanged = true
          continue
        }

        if (quietActive) {
          continue
        }

        triggersToEmit.push(buildCronTrigger(job, nowIso, new Date(atMs).toISOString(), String(atMs)))
        nextCursor.jobs[job.id] = {
          ...prevState,
          status: 'completed',
          lastTriggeredAt: nowIso,
          completedAt: nowIso,
        }
        cursorChanged = true
      }
    } catch (err) {
      console.error(`[cron] job ${job.id} failed:`, err)
    }
  }

  if (triggersToEmit.length > 0) {
    await client.submitTriggers(triggersToEmit)
  }
  if (cursorChanged) {
    await client.setCursor('cron', nextCursor)
  }

  return triggersToEmit.length
}

/**
 * CLI entrypoint for `famlr internal source-cron` invoked by `SourceSupervisor`.
 */
export async function runCronSourceCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const socketIdx = argv.indexOf('--socket')
  const socketPath =
    (socketIdx >= 0 ? argv[socketIdx + 1] : undefined) ??
    process.env.FAMLR_SOCKET ??
    path.join(process.env.FAMLR_HOME ?? path.join(process.env.HOME ?? '.', '.famlr'), 'famlr.sock')

  const client = new BusClient(socketPath)
  return runCronTick(client)
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.basename(process.argv[1]) === 'cron.ts' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isDirectExecution) {
  runCronSourceCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
