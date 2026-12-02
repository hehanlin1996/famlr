import { z } from 'zod'
import { ApprovalModeValue, DriverKindValue } from '../shared/constants.ts'
import { asRecord } from '../shared/json.ts'

export {
  BUILTIN_TRUSTED_SOURCES,
  isBuiltinTrustedSource,
  isInQuietHours,
} from '../shared/policy-utilities.ts'

const HH_MM_PATTERN = /^\d{2}:\d{2}$/
const EXPECTED_HH_MM_MESSAGE = 'Expected HH:MM'

export const QuietHoursSchema = z.object({
  start: z.string().regex(HH_MM_PATTERN, EXPECTED_HH_MM_MESSAGE),
  end: z.string().regex(HH_MM_PATTERN, EXPECTED_HH_MM_MESSAGE),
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
          const regex = new RegExp(p, 'i')
          return regex.flags === 'i'
        }
        catch {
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

export const AdmissionCellSchema = z.enum(['explicit', 'inferred', 'ignore'])
export const UnaddressedCellSchema = z.enum(['inferred', 'ignore'])

export const AdmissionRowSchema = z.object({
  listedUnaddressed: UnaddressedCellSchema.default('inferred'),
  unlistedAddressed: AdmissionCellSchema.default('ignore'),
  unlistedUnaddressed: UnaddressedCellSchema.default('ignore'),
})

export type AdmissionRow = z.infer<typeof AdmissionRowSchema>

export const SourcePolicySchema = z.object({
  allowedActors: z.array(z.string()).default([]),
  allowedBots: z.array(z.string()).default([]),
  admission: z.record(z.string(), AdmissionRowSchema).default({}),
})

export type SourcePolicy = z.infer<typeof SourcePolicySchema>

export const ExecutorDriverPolicySchema = z.object({
  enabled: z.boolean().default(true),
  defaultModel: z.string().min(1).optional(),
  description: z.string().optional(),
})

export type ExecutorDriverPolicy = z.infer<typeof ExecutorDriverPolicySchema>

export const PolicyConfigSchema = z.object({
  ownerOpenId: z.string().default(''),
  paused: z.boolean().default(false),
  evalTimeoutMs: z.number().int().positive().default(90_000),
  quietHours: QuietHoursSchema.optional(),
  maxWorkers: z.number().int().positive().default(3),
  maxAutonomousHops: z.number().int().min(0).max(20).default(4),
  maxStallNudges: z.number().int().min(0).max(10).default(2),
  stallNudgeDelayMs: z.number().int().min(0).max(600_000).default(30_000),
  defaultMainDriver: z.string().min(1).default('claude'),
  defaultMainModel: z.string().min(1).optional(),
  defaultExecutorDriver: z.string().min(1).default('claude'),
  defaultExecutorModel: z.string().min(1).optional(),
  executorDrivers: z.partialRecord(z.enum([
    DriverKindValue.Claude,
    DriverKindValue.Codex,
    DriverKindValue.Agy,
    DriverKindValue.Traex,
    DriverKindValue.Pi,
    DriverKindValue.Dsh,
  ]), ExecutorDriverPolicySchema).optional(),
  acceptMode: z.enum(['off', 'observe', 'auto']).default('observe'),
  sourceCrudApproval: z.enum([ApprovalModeValue.Auto, ApprovalModeValue.RequireApproval]).default(ApprovalModeValue.RequireApproval),
  sourcePolicies: z.record(z.string(), SourcePolicySchema).default({}),
  rules: z.array(PolicyRuleSchema).default([]),
})

export type PolicyConfig = z.infer<typeof PolicyConfigSchema>

function mergePerKeyRecord(currentMap: unknown, incomingMap: unknown): unknown {
  if (incomingMap === undefined) {
    return currentMap
  }
  const incomingRecord = asRecord(incomingMap)
  if (!incomingRecord) {
    return incomingMap
  }
  const currentRecord = asRecord(currentMap) ?? {}
  const merged: Record<string, unknown> = { ...currentRecord }
  for (const [key, entry] of Object.entries(incomingRecord)) {
    const existingEntry = asRecord(currentRecord[key])
    const incomingEntry = asRecord(entry)
    merged[key] = existingEntry && incomingEntry
      ? { ...existingEntry, ...incomingEntry }
      : entry
  }
  return merged
}

function shouldClearStaleModel(
  current: PolicyConfig,
  patch: Record<string, unknown>,
  keys: readonly ['defaultMainDriver' | 'defaultExecutorDriver', 'defaultMainModel' | 'defaultExecutorModel'],
): boolean {
  const [driverKey, modelKey] = keys
  const nextDriver = patch[driverKey]
  return nextDriver !== undefined && nextDriver !== current[driverKey] && !Object.hasOwn(patch, modelKey)
}

/**
 * Merges a partial policy patch into an existing PolicyConfig and validates the result.
 */
export function mergePolicyConfig(current: PolicyConfig, patch: Record<string, unknown>): PolicyConfig {
  const sourcePolicies = mergePerKeyRecord(current.sourcePolicies, patch.sourcePolicies)
  const executorDrivers = mergePerKeyRecord(current.executorDrivers, patch.executorDrivers)
  const merged: Record<string, unknown> = {
    ...current,
    ...patch,
    sourcePolicies,
    ...(executorDrivers !== undefined && { executorDrivers }),
  }
  if (shouldClearStaleModel(current, patch, ['defaultMainDriver', 'defaultMainModel'])) {
    delete merged.defaultMainModel
  }
  if (shouldClearStaleModel(current, patch, ['defaultExecutorDriver', 'defaultExecutorModel'])) {
    delete merged.defaultExecutorModel
  }
  return PolicyConfigSchema.parse(merged)
}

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
  id: z.string().min(1).regex(/^[\w-]+$/, 'Source id must match ^[a-zA-Z0-9_-]+$'),
  title: z.string().default(''),
  kind: z.string().min(1),
  command: z.string().default(''),
  cwd: z.string().optional(),
  schedule: z.string().optional(),
  mode: z.enum(['auto', 'observe']).default('auto'),
  modeOverride: z.enum(['off', 'observe', 'auto']).optional(),
  config: z.record(z.string(), z.unknown()).default({}),
  enabled: z.boolean().default(true),
  cursor: z.unknown().optional(),
  health: SourceHealthSchema.optional(),
})

export type SourceRecord = z.infer<typeof SourceRecordSchema>
