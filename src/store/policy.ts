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

const DriverKindEnumSchema = z.enum([
  DriverKindValue.Claude,
  DriverKindValue.Codex,
  DriverKindValue.Agy,
  DriverKindValue.Traex,
  DriverKindValue.Pi,
  DriverKindValue.Dsh,
])

const DriverModelMapSchema = z.partialRecord(DriverKindEnumSchema, z.string().min(1))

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
  defaultMainModels: DriverModelMapSchema.optional(),
  defaultExecutorDriver: z.string().min(1).default('claude'),
  defaultExecutorModel: z.string().min(1).optional(),
  defaultExecutorModels: DriverModelMapSchema.optional(),
  executorDrivers: z.partialRecord(DriverKindEnumSchema, ExecutorDriverPolicySchema).optional(),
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

function mergeDriverModelMap(currentMap: unknown, incomingMap: unknown): Record<string, unknown> | undefined {
  const base = asRecord(currentMap) ? { ...(currentMap as Record<string, unknown>) } : {}
  const incoming = asRecord(incomingMap)
  if (!incoming) {
    return Object.keys(base).length > 0 ? base : undefined
  }
  for (const [key, value] of Object.entries(incoming)) {
    if (value === null || value === '') {
      delete base[key]
    }
    else {
      base[key] = value
    }
  }
  return Object.keys(base).length > 0 ? base : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function isClearingValue(record: Record<string, unknown> | undefined, key: string): boolean {
  const value = record?.[key]
  return value === null || value === ''
}

function syncRoleDriverModels(
  current: PolicyConfig,
  patch: Record<string, unknown>,
  keys: readonly [
    'defaultMainDriver' | 'defaultExecutorDriver',
    'defaultMainModel' | 'defaultExecutorModel',
    'defaultMainModels' | 'defaultExecutorModels',
  ],
): { modelMap: Record<string, unknown> | undefined, shouldClearLegacyModel: boolean } {
  const [driverKey, modelKey, mapKey] = keys
  const currentDriver = current[driverKey]
  const nextDriver = nonEmptyString(patch[driverKey]) ?? currentDriver
  const hasDriverChanged = nextDriver !== currentDriver
  const modelMap = mergeDriverModelMap(current[mapKey], patch[mapKey]) ?? {}
  if (hasDriverChanged && current[modelKey] !== undefined && modelMap[currentDriver] === undefined) {
    modelMap[currentDriver] = current[modelKey]
  }
  const explicitLegacy = nonEmptyString(patch[modelKey])
  if (explicitLegacy !== undefined) {
    modelMap[nextDriver] = explicitLegacy
  }
  const wasEffectiveCleared = isClearingValue(asRecord(patch[mapKey]), nextDriver)
  const shouldClearLegacyModel = (hasDriverChanged && !Object.hasOwn(patch, modelKey)) || wasEffectiveCleared
  return {
    modelMap: Object.keys(modelMap).length > 0 ? modelMap : undefined,
    shouldClearLegacyModel,
  }
}

/**
 * Merges a partial policy patch into an existing PolicyConfig and validates the result.
 */
export function mergePolicyConfig(current: PolicyConfig, patch: Record<string, unknown>): PolicyConfig {
  const sourcePolicies = mergePerKeyRecord(current.sourcePolicies, patch.sourcePolicies)
  const executorDrivers = mergePerKeyRecord(current.executorDrivers, patch.executorDrivers)
  const mainSync = syncRoleDriverModels(current, patch, ['defaultMainDriver', 'defaultMainModel', 'defaultMainModels'])
  const executorSync = syncRoleDriverModels(current, patch, ['defaultExecutorDriver', 'defaultExecutorModel', 'defaultExecutorModels'])
  const merged: Record<string, unknown> = {
    ...current,
    ...patch,
    sourcePolicies,
    defaultMainModels: mainSync.modelMap,
    defaultExecutorModels: executorSync.modelMap,
    ...(executorDrivers !== undefined && { executorDrivers }),
  }
  if (mainSync.shouldClearLegacyModel) {
    delete merged.defaultMainModel
  }
  if (executorSync.shouldClearLegacyModel) {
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
