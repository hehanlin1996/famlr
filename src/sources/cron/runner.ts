import type { PolicyConfig, SourceRecord } from '../../store/index.ts'
import type { CronCursor, CronEvalContext, CronJobSpec, ProbeRunner, WaitingWakeupOptions } from './types.ts'
import path from 'node:path'
import process from 'node:process'
import { BusClient } from '../../bus/client.ts'
import { pruneExpiredAttachments } from '../../shared/runtime.ts'
import { createWaitingWakeupJob, evaluateAllJobs, resolveJobs, upsertCronJobInSource } from './evaluator.ts'
import { createDefaultCronSourceRecord, CronCursorSchema, DEFAULT_MEMORY_UPKEEP_JOB } from './types.ts'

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

function resolveCronTickOptions(
  famlrHomeOrOptions?: string | { famlrHome?: string, runProbe?: ProbeRunner },
): { famlrHome?: string, runProbe?: ProbeRunner } {
  if (typeof famlrHomeOrOptions === 'string') {
    return { famlrHome: famlrHomeOrOptions }
  }
  return famlrHomeOrOptions ?? {}
}

/**
 * Evaluates all configured `cron`, `at`, and `heartbeat` jobs against `now`,
 * coalescing missed ticks within `catchUpWindowMs` to at most one trigger per job,
 * respecting policy `quietHours`, and persisting per-job cursors in `sources/cron/cursor`.
 */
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
