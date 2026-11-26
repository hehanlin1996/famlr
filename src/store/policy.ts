import { z } from 'zod'
import type { AcceptMode, ActorRef, GateResult, PolicyView, Reason, Trigger } from '../core/index.ts'

export const QuietHoursSchema = z.object({
  start: z.string().regex(/^\d{2}:\d{2}$/, 'Expected HH:MM'),
  end: z.string().regex(/^\d{2}:\d{2}$/, 'Expected HH:MM'),
  timezone: z.string().optional(),
})

export type QuietHours = z.infer<typeof QuietHoursSchema>

export const PolicyRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  enabled: z.boolean().default(true),
  sources: z.array(z.string()).optional(),
  actors: z.array(z.string()).optional(),
  ownerOnly: z.boolean().optional(),
  strength: z.enum(['explicit', 'inferred']).optional(),
  pattern: z
    .string()
    .refine(
      (p) => {
        try {
          new RegExp(p, 'i')
          return true
        } catch {
          return false
        }
      },
      { message: 'Invalid regular expression pattern' },
    )
    .optional(),
  action: z.enum(['allow', 'deny', 'observe', 'auto']),
  reason: z.string().optional(),
})

export type PolicyRule = z.infer<typeof PolicyRuleSchema>

export const PolicyConfigSchema = z.object({
  ownerOpenId: z.string().default(''),
  paused: z.boolean().default(false),
  evalTimeoutMs: z.number().int().positive().default(30_000),
  quietHours: QuietHoursSchema.optional(),
  maxWorkers: z.number().int().positive().default(3),
  defaultMainDriver: z.string().min(1).default('claude'),
  defaultExecutorDriver: z.string().min(1).default('claude'),
  rules: z.array(PolicyRuleSchema).default([]),
})

export type PolicyConfig = z.infer<typeof PolicyConfigSchema>

export const SourceHealthSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['ok', 'degraded', 'failing', 'stopped']).optional(),
  consecutiveFailures: z.number().int().nonnegative().optional(),
  lastCheckAt: z.string().optional(),
  lastRunAt: z.string().optional(),
  lastSuccessAt: z.string().optional(),
  nextRunAt: z.string().optional(),
  error: z.string().optional(),
  lastError: z.string().optional(),
})

export type SourceHealth = z.infer<typeof SourceHealthSchema>

export const SourceRecordSchema = z.object({
  id: z.string().min(1).regex(/^[a-zA-Z0-9_-]+$/, 'Source id must match ^[a-zA-Z0-9_-]+$'),
  title: z.string().default(''),
  kind: z.string().min(1),
  command: z.string().default(''),
  cwd: z.string().optional(),
  schedule: z.string().optional(),
  mode: z.enum(['auto', 'observe']).default('auto'),
  config: z.record(z.string(), z.unknown()).default({}),
  enabled: z.boolean().default(true),
  cursor: z.unknown().optional(),
  health: SourceHealthSchema.optional(),
})

export type SourceRecord = z.infer<typeof SourceRecordSchema>

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

function minutesInTimeZone(isoAt: string, timeZone?: string): number {
  const date = new Date(isoAt)
  if (!timeZone) {
    return date.getUTCHours() * 60 + date.getUTCMinutes()
  }
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date)
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0')
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
  return (hour % 24) * 60 + minute
}

export function isInQuietHours(isoAt: string, quietHours: QuietHours): boolean {
  const current = minutesInTimeZone(isoAt, quietHours.timezone)
  const start = parseMinutes(quietHours.start)
  const end = parseMinutes(quietHours.end)
  if (start === end) {
    return false
  }
  if (start < end) {
    return current >= start && current < end
  }
  return current >= start || current < end
}

function ruleMatches(rule: PolicyRule, trigger: Trigger): boolean {
  if (!rule.enabled) {
    return false
  }
  if (rule.sources && !rule.sources.includes(trigger.source)) {
    return false
  }
  if (rule.actors && !rule.actors.includes(trigger.actor.id)) {
    return false
  }
  if (rule.ownerOnly !== undefined && rule.ownerOnly !== trigger.isOwner) {
    return false
  }
  if (rule.strength && rule.strength !== trigger.strength) {
    return false
  }
  if (rule.pattern) {
    const regex = new RegExp(rule.pattern, 'i')
    if (!regex.test(trigger.text)) {
      return false
    }
  }
  return true
}

/**
 * Builds a synchronous PolicyView from a PolicyConfig snapshot and registered SourceRecords.
 */
export function buildPolicyView(
  policy: PolicyConfig,
  sources: ReadonlyMap<string, SourceRecord>,
): PolicyView {
  const sourceMode = (source: string): AcceptMode => {
    const rec = sources.get(source)
    if (!rec || !rec.enabled) {
      return 'off'
    }
    return rec.mode
  }

  const isOwner = (actor: ActorRef): boolean => {
    if (actor.source === 'local') {
      return true
    }
    if (policy.ownerOpenId !== '' && actor.id === policy.ownerOpenId) {
      return true
    }
    return false
  }

  const gate = (trigger: Trigger): GateResult => {
    if (policy.paused) {
      return {
        allow: false,
        reasons: [{ code: 'paused', detail: 'System is paused' }],
      }
    }

    const mode = trigger.mode ?? sourceMode(trigger.source)
    if (mode === 'off') {
      return {
        allow: false,
        reasons: [{ code: 'filtered_policy', detail: `Source ${trigger.source} is disabled or unknown` }],
      }
    }

    if (policy.quietHours && !trigger.isOwner && isInQuietHours(trigger.at, policy.quietHours)) {
      return {
        allow: false,
        reasons: [{ code: 'filtered_quiet_hours', detail: 'Quiet hours active' }],
      }
    }

    for (const rule of policy.rules) {
      if (!ruleMatches(rule, trigger)) {
        continue
      }
      if (rule.action === 'deny') {
        const reason: Reason = {
          code: 'filtered_policy',
          ruleId: rule.id,
          detail: rule.reason ?? rule.name,
        }
        return { allow: false, reasons: [reason] }
      }
      if (rule.action === 'observe' || rule.action === 'auto') {
        return { allow: true, mode: rule.action }
      }
      return { allow: true, mode }
    }

    return { allow: true, mode }
  }

  return {
    isPaused: () => policy.paused,
    isOwner,
    gate,
    sourceMode,
    maxConcurrentExecutors: () => policy.maxWorkers,
  }
}
