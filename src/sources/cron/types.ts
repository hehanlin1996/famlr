import type { PolicyConfig, SourceRecord } from '../../store/index.ts'
import { z } from 'zod'
import { CronJobKind } from '../../shared/constants.ts'
import { DEFAULT_MEMORY_UPKEEP_PROMPT } from '../../store/index.ts'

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
    if (value.kind === CronJobKind.Heartbeat && (value.intervalMs === undefined || value.intervalMs <= 0)) {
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

export const DEFAULT_PROACTIVE_HEARTBEAT_PROMPT = [
  'Proactive Heartbeat Check:',
  '1. Review active Goals (`famlr_goal({ action: "list" })`) for stalled progress and open Tickets (`famlr_query({ target: "tickets" })`) for long-blocked, waiting (especially `waiting` without a scheduled wakeup whose external condition may never arrive), or recently `ready`-ended items whose Definition of Done is not yet complete.',
  '2. When a stalled Goal or incomplete Ticket has a safe, clear autonomous next step (e.g., follow-up iteration, independent verification, or reminder), proactively advance it via `famlr_followup_ticket` or `famlr_dispatch_ticket` (with `parentTicketId` / `goalId`) rather than waiting passively.',
  '3. Check whether any scheduled reminders or Wiki/Memory upkeep items need attention.',
  '4. If nothing requires action or owner attention, stay silent and decide `famlr_decide_candidate({ evalId, triggerId, decision: { kind: "ignore" } })` without messaging the Owner.',
].join(' ')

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

export function createDefaultProactiveHeartbeatJob(
  options: { enabled?: boolean, intervalMs?: number } = {},
): CronJobSpec {
  return CronJobSpecSchema.parse({
    id: 'proactive-heartbeat',
    name: 'Proactive Heartbeat',
    kind: CronJobKind.Heartbeat,
    enabled: options.enabled ?? true,
    intervalMs: options.intervalMs ?? 1_800_000,
    prompt: DEFAULT_PROACTIVE_HEARTBEAT_PROMPT,
    catchUpWindowMs: 3_600_000,
    respectQuietHours: true,
    silentUpkeep: true,
    meta: { heartbeat: true },
  })
}

export const DEFAULT_PROACTIVE_HEARTBEAT_JOB: CronJobSpec = createDefaultProactiveHeartbeatJob()

/**
 * Returns a default `SourceRecord` for the built-in `cron` source with the
 * `0 2 * * *` nightly Memory Upkeep job and 30-minute Proactive Heartbeat seeded.
 */
export function createDefaultCronSourceRecord(
  heartbeatOptions?: { enabled?: boolean, intervalMs?: number },
): SourceRecord {
  const heartbeatJob = heartbeatOptions
    ? createDefaultProactiveHeartbeatJob(heartbeatOptions)
    : DEFAULT_PROACTIVE_HEARTBEAT_JOB
  return {
    id: 'cron',
    title: 'Built-in Cron & Heartbeat',
    kind: 'interval',
    command: 'famlr internal source-cron',
    schedule: '60000',
    mode: 'auto',
    config: { jobs: [DEFAULT_MEMORY_UPKEEP_JOB, heartbeatJob] },
    enabled: true,
  }
}

export interface CronEvalContext {
  nowMs: number
  nowIso: string
  quietHours?: NonNullable<PolicyConfig['quietHours']>
}

export interface ProbeResult {
  exitCode: number
  stdout: string
}

export type ProbeRunner = (command: string, timeoutMs: number) => Promise<ProbeResult>

export interface WaitingWakeupOptions {
  ticketId: string
  goalId?: string
  at: string
  prompt?: string
  jobId?: string
  catchUpWindowMs?: number
  respectQuietHours?: boolean
}
