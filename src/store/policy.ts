import type {
  AcceptMode,
  ActorReference,
  AdmissionCellName,
  GateContext,
  GateResult,
  Mandate,
  PolicyView,
  Reason,
  ReasonCode,
  ScopeResolution,
  Strength,
  Ticket,
  Trigger,
} from '../core/index.ts'
import { z } from 'zod'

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
  defaultMainDriver: z.string().min(1).default('claude'),
  defaultMainModel: z.string().min(1).optional(),
  defaultExecutorDriver: z.string().min(1).default('claude'),
  defaultExecutorModel: z.string().min(1).optional(),
  executorDrivers: z.partialRecord(z.enum(['claude', 'codex', 'agy']), ExecutorDriverPolicySchema).optional(),
  acceptMode: z.enum(['off', 'observe', 'auto']).default('observe'),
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

/**
 * Merges a partial policy patch into an existing PolicyConfig and validates the result.
 */
export function mergePolicyConfig(current: PolicyConfig, patch: Record<string, unknown>): PolicyConfig {
  const sourcePolicies = mergePerKeyRecord(current.sourcePolicies, patch.sourcePolicies)
  const executorDrivers = mergePerKeyRecord(current.executorDrivers, patch.executorDrivers)
  return PolicyConfigSchema.parse({
    ...current,
    ...patch,
    sourcePolicies,
    ...(executorDrivers !== undefined && { executorDrivers }),
  })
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

const DEFAULT_ADMISSION_ROW: AdmissionRow = AdmissionRowSchema.parse({})
const STRENGTH_RANK: Readonly<Record<'ignore' | Strength, number>> = {
  ignore: 0,
  inferred: 1,
  explicit: 2,
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

function minutesInTimeZone(isoAt: string, timeZone?: string): number {
  const date = new Date(isoAt)
  if (timeZone === undefined || timeZone === '') {
    return date.getUTCHours() * 60 + date.getUTCMinutes()
  }
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date)
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? '0')
  const minute = Number(parts.find(p => p.type === 'minute')?.value ?? '0')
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return undefined
}

function isRuleMatchingMetadata(rule: PolicyRule, trigger: Trigger): boolean {
  if (rule.sources && !rule.sources.includes(trigger.source)) {
    return false
  }
  if (rule.actors && !rule.actors.includes(trigger.actor.id)) {
    return false
  }
  if (rule.ownerOnly !== undefined && rule.ownerOnly !== trigger.isOwner) {
    return false
  }
  return rule.strength === undefined || rule.strength === trigger.strength
}

function isRuleMatching(rule: PolicyRule, trigger: Trigger): boolean {
  if (!rule.enabled || !isRuleMatchingMetadata(rule, trigger)) {
    return false
  }
  if (rule.pattern !== undefined && rule.pattern !== '') {
    const regex = new RegExp(rule.pattern, 'i')
    return regex.test(trigger.text)
  }
  return true
}

function resolveFeishuGroupScope(
  config: Record<string, unknown>,
  chatId: string,
): ScopeResolution {
  const chats = asRecord(config.chats)
  const chatRule = chatId === '' ? undefined : asRecord(chats?.[chatId])
  if (chatRule) {
    return {
      listened: true,
      observed: chatRule.mode === 'all_messages',
      row: chatId,
    }
  }
  const allowedChats = Array.isArray(config.allowedChats) ? config.allowedChats : []
  if (chatId !== '' && allowedChats.includes(chatId)) {
    return { listened: true, observed: true, row: chatId }
  }
  return config.otherChats === 'off'
    ? { listened: false, observed: false, reason: 'chat_not_allowed' }
    : { listened: true, observed: false, row: 'other_chats' }
}

function resolveFeishuScope(rec: SourceRecord, meta?: Record<string, unknown>): ScopeResolution {
  const config = asRecord(rec.config) ?? {}
  const areDirectMessagesEnabled = typeof config.directMessages === 'boolean' ? config.directMessages : true
  if (meta?.direct === true || meta?.chatType === 'p2p') {
    return areDirectMessagesEnabled
      ? { listened: true, observed: false, row: 'direct' }
      : { listened: false, observed: false, reason: 'direct_messages_disabled' }
  }
  const chatId = typeof meta?.chatId === 'string' ? meta.chatId : ''
  return resolveFeishuGroupScope(config, chatId)
}

function resolveSourceScope(
  sources: ReadonlyMap<string, SourceRecord>,
  source: string,
  meta?: Record<string, unknown>,
): ScopeResolution {
  const rec = sources.get(source)
  if (!rec || !rec.enabled) {
    return { listened: false, observed: false, reason: 'source_disabled' }
  }
  if (source !== 'feishu') {
    return { listened: true, observed: true, row: 'default' }
  }
  return resolveFeishuScope(rec, meta)
}

function lookupAdmissionCell(options: {
  policy: PolicyConfig
  source: string
  rowKey: string | undefined
  cell: AdmissionCellName
}): 'explicit' | 'inferred' | 'ignore' {
  const { policy, source, rowKey, cell } = options
  const admission = policy.sourcePolicies[source]?.admission
  const row = (rowKey === undefined ? undefined : admission?.[rowKey])
    ?? admission?.default
    ?? DEFAULT_ADMISSION_ROW
  return row[cell]
}

function resolveEffectiveMode(options: {
  policy: PolicyConfig
  rec: SourceRecord | undefined
  trigger: Trigger
  strength: Strength
}): AcceptMode {
  const { policy, rec, trigger, strength } = options
  if (trigger.mode !== undefined) {
    return trigger.mode
  }
  if (rec?.modeOverride !== undefined) {
    return rec.modeOverride
  }
  if (rec?.mode === 'observe') {
    return 'observe'
  }
  return strength === 'explicit' ? 'auto' : policy.acceptMode
}

function applyMatchingRule(
  rule: PolicyRule | undefined,
  baseResult: Extract<GateResult, { allow: true }>,
): GateResult {
  if (!rule) {
    return baseResult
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
    return { ...baseResult, mode: rule.action }
  }
  return baseResult
}

function gateNonHuman(options: {
  policy: PolicyConfig
  sources: ReadonlyMap<string, SourceRecord>
  trigger: Trigger
  scope: ScopeResolution
  matchedRule: PolicyRule | undefined
}): GateResult {
  const { policy, sources, trigger, scope, matchedRule } = options
  const bots = policy.sourcePolicies[trigger.source]?.allowedBots ?? []
  if (!bots.includes(trigger.actor.id)) {
    return {
      allow: false,
      reasons: [{ code: 'filtered_not_human', detail: 'Non-human actor is not in allowedBots' }],
    }
  }
  if (trigger.addressed === undefined && !scope.observed) {
    return {
      allow: false,
      reasons: [{ code: 'filtered_not_human', detail: 'Unaddressed bot message in non-observed scope' }],
    }
  }
  const mode = resolveEffectiveMode({
    policy,
    rec: sources.get(trigger.source),
    trigger,
    strength: 'inferred',
  })
  if (mode === 'off') {
    return {
      allow: false,
      reasons: [{ code: 'filtered_admission_ignored', detail: 'Accept mode is off for inferred bot trigger' }],
    }
  }
  return applyMatchingRule(matchedRule, {
    allow: true,
    mode,
    strength: 'inferred',
    basis: 'bot',
    scope: scope.row ?? 'default',
  })
}

function resolveCellName(isListed: boolean, isAddressed: boolean): AdmissionCellName {
  if (isListed) {
    return 'listedUnaddressed'
  }
  return isAddressed ? 'unlistedAddressed' : 'unlistedUnaddressed'
}

function gateFollowupFallback(options: {
  policy: PolicyConfig
  rec: SourceRecord | undefined
  trigger: Trigger
  isListed: boolean
  scopeRow: string
  matchedRule: PolicyRule | undefined
}): GateResult | undefined {
  const { policy, rec, trigger, isListed, scopeRow, matchedRule } = options
  if (!isListed && trigger.addressed === 'direct') {
    return undefined
  }
  if (isListed) {
    return applyMatchingRule(matchedRule, {
      allow: true,
      mode: resolveEffectiveMode({ policy, rec, trigger, strength: 'explicit' }),
      strength: 'explicit',
      basis: 'followup',
      scope: scopeRow,
    })
  }
  const inferredMode = resolveEffectiveMode({ policy, rec, trigger, strength: 'inferred' })
  if (inferredMode === 'off') {
    return undefined
  }
  return applyMatchingRule(matchedRule, {
    allow: true,
    mode: inferredMode,
    strength: 'inferred',
    basis: 'followup',
    scope: scopeRow,
  })
}

function buildDeniedReason(isListed: boolean, isReceivable: boolean): ReasonCode {
  if (!isListed) {
    return 'filtered_not_listed'
  }
  return isReceivable ? 'filtered_admission_ignored' : 'filtered_no_mention'
}

function gateUnlistedOrUnaddressed(options: {
  policy: PolicyConfig
  rec: SourceRecord | undefined
  trigger: Trigger
  scope: ScopeResolution
  context: GateContext | undefined
  isListed: boolean
  matchedRule: PolicyRule | undefined
}): GateResult {
  const { policy, rec, trigger, scope, context, isListed, matchedRule } = options
  const isAddressed = trigger.addressed !== undefined
  const scopeRow = scope.row ?? 'default'
  const cell = resolveCellName(isListed, isAddressed)
  const isReceivable = isAddressed || scope.observed
  const cellValue = isReceivable
    ? lookupAdmissionCell({ policy, source: trigger.source, rowKey: scope.row, cell })
    : 'ignore'

  if (cellValue === 'explicit') {
    return applyMatchingRule(matchedRule, {
      allow: true,
      mode: resolveEffectiveMode({ policy, rec, trigger, strength: 'explicit' }),
      strength: 'explicit',
      basis: 'admission_cell',
      cell,
      scope: scopeRow,
    })
  }

  if (context?.hasOwnTickets === true) {
    const followup = gateFollowupFallback({ policy, rec, trigger, isListed, scopeRow, matchedRule })
    if (followup) {
      return followup
    }
  }

  const inferredMode = resolveEffectiveMode({ policy, rec, trigger, strength: 'inferred' })
  if (cellValue === 'inferred' && inferredMode !== 'off') {
    return applyMatchingRule(matchedRule, {
      allow: true,
      mode: inferredMode,
      strength: 'inferred',
      basis: 'admission_cell',
      cell,
      scope: scopeRow,
    })
  }

  const code = buildDeniedReason(isListed, isReceivable)
  return { allow: false, reasons: [{ code, detail: `Denied by admission (${code})` }] }
}

function gateHumanByAdmission(options: {
  policy: PolicyConfig
  sources: ReadonlyMap<string, SourceRecord>
  trigger: Trigger
  scope: ScopeResolution
  context: GateContext | undefined
  isListed: boolean
  isOwnerActor: boolean
  matchedRule: PolicyRule | undefined
}): GateResult {
  const { policy, sources, trigger, scope, context, isListed, isOwnerActor, matchedRule } = options
  const rec = sources.get(trigger.source)
  if (isListed && trigger.addressed !== undefined) {
    return applyMatchingRule(matchedRule, {
      allow: true,
      mode: resolveEffectiveMode({ policy, rec, trigger, strength: 'explicit' }),
      strength: 'explicit',
      basis: isOwnerActor ? 'owner' : 'listed',
      scope: scope.row ?? 'default',
    })
  }
  return gateUnlistedOrUnaddressed({ policy, rec, trigger, scope, context, isListed, matchedRule })
}

function gateTrustedBuiltIn(options: {
  policy: PolicyConfig
  sources: ReadonlyMap<string, SourceRecord>
  trigger: Trigger
  scopeRow: string
  matchedRule: PolicyRule | undefined
}): GateResult {
  const { policy, sources, trigger, scopeRow, matchedRule } = options
  return applyMatchingRule(matchedRule, {
    allow: true,
    mode: resolveEffectiveMode({
      policy,
      rec: sources.get(trigger.source),
      trigger,
      strength: 'explicit',
    }),
    strength: 'explicit',
    basis: 'owner',
    scope: scopeRow,
  })
}

function checkGatePreconditions(options: {
  policy: PolicyConfig
  sources: ReadonlyMap<string, SourceRecord>
  isOwnerActor: boolean
  trigger: Trigger
}): { scope: ScopeResolution } | { denied: GateResult } {
  const { policy, sources, isOwnerActor, trigger } = options
  if (policy.paused) {
    return { denied: { allow: false, reasons: [{ code: 'paused', detail: 'System is paused' }] } }
  }
  const scope = resolveSourceScope(sources, trigger.source, trigger.meta)
  if (!scope.listened) {
    return {
      denied: {
        allow: false,
        reasons: [{ code: 'filtered_scope', detail: scope.reason ?? `Source ${trigger.source} is disabled` }],
      },
    }
  }
  if (!isOwnerActor && policy.quietHours && isInQuietHours(trigger.at, policy.quietHours)) {
    return { denied: { allow: false, reasons: [{ code: 'filtered_quiet_hours', detail: 'Quiet hours active' }] } }
  }
  return { scope }
}

function evaluateGate(options: {
  policy: PolicyConfig
  sources: ReadonlyMap<string, SourceRecord>
  isOwner: (actor: ActorReference) => boolean
  trigger: Trigger
  context?: GateContext
}): GateResult {
  const { policy, sources, isOwner, trigger, context } = options
  const isOwnerActor = isOwner(trigger.actor)
  const pre = checkGatePreconditions({ policy, sources, isOwnerActor, trigger })
  if ('denied' in pre) {
    return pre.denied
  }

  const matchedRule = policy.rules.find(rule => isRuleMatching(rule, trigger))
  const isTrustedBuiltIn = trigger.source === 'local' || trigger.source === 'cron'
  if (isTrustedBuiltIn && trigger.strength !== 'inferred') {
    return gateTrustedBuiltIn({
      policy,
      sources,
      trigger,
      scopeRow: pre.scope.row ?? 'default',
      matchedRule,
    })
  }

  if (trigger.human === false) {
    return gateNonHuman({ policy, sources, trigger, scope: pre.scope, matchedRule })
  }

  const allowedActors = policy.sourcePolicies[trigger.source]?.allowedActors ?? []
  const isListed = isOwnerActor || allowedActors.includes(trigger.actor.id)
  return gateHumanByAdmission({
    policy,
    sources,
    trigger,
    scope: pre.scope,
    context,
    isListed,
    isOwnerActor,
    matchedRule,
  })
}

function resolveEffectiveAdmissionCell(mandate: Mandate, isListed: boolean): AdmissionCellName {
  if (isListed && mandate.cell === 'unlistedUnaddressed') {
    return 'listedUnaddressed'
  }
  return mandate.cell ?? 'unlistedAddressed'
}

function revalidateAdmissionCell(options: {
  policy: PolicyConfig
  mandate: Mandate
  scopeRow: string | undefined
  isListed: boolean
  areRulesOk: boolean
}): { ok: true } | { ok: false, reason: string } {
  const { policy, mandate, scopeRow, isListed, areRulesOk } = options
  if (isListed && mandate.cell === 'unlistedAddressed') {
    return { ok: true }
  }
  const effectiveCell = resolveEffectiveAdmissionCell(mandate, isListed)
  if (!isListed && effectiveCell === 'listedUnaddressed') {
    return { ok: false, reason: 'actor_unlisted' }
  }
  const currentCell = lookupAdmissionCell({
    policy,
    source: mandate.source,
    rowKey: scopeRow,
    cell: effectiveCell,
  })
  if (STRENGTH_RANK[currentCell] < STRENGTH_RANK[mandate.strength]) {
    return { ok: false, reason: 'admission_downgraded' }
  }
  if (mandate.strength !== 'inferred') {
    return { ok: true }
  }
  return areRulesOk ? { ok: true } : { ok: false, reason: 'inferred_revoked' }
}

function revalidateListedBasis(options: {
  isListed: boolean
  strength: Strength
  areRulesOk: boolean
}): { ok: true } | { ok: false, reason: string } {
  const { isListed, strength, areRulesOk } = options
  if (!isListed) {
    return { ok: false, reason: 'actor_unlisted' }
  }
  if (strength !== 'inferred') {
    return { ok: true }
  }
  return areRulesOk ? { ok: true } : { ok: false, reason: 'inferred_revoked' }
}

function revalidateBotBasis(
  policy: PolicyConfig,
  mandate: Mandate,
  areRulesOk: boolean,
): { ok: true } | { ok: false, reason: string } {
  const isBotListed = policy.sourcePolicies[mandate.source]?.allowedBots.includes(mandate.actorId) ?? false
  if (!isBotListed) {
    return { ok: false, reason: 'bot_revoked' }
  }
  return areRulesOk ? { ok: true } : { ok: false, reason: 'bot_revoked' }
}

function revalidateByBasis(options: {
  policy: PolicyConfig
  mandate: Mandate
  scopeRow: string | undefined
  isListed: boolean
  areRulesOk: boolean
}): { ok: true } | { ok: false, reason: string } {
  const { policy, mandate, scopeRow, isListed, areRulesOk } = options
  if (mandate.basis === 'owner') {
    return { ok: true }
  }
  if (mandate.basis === 'followup') {
    return areRulesOk || mandate.strength === 'explicit'
      ? { ok: true }
      : { ok: false, reason: 'inferred_revoked' }
  }
  if (mandate.basis === 'listed') {
    return revalidateListedBasis({ isListed, strength: mandate.strength, areRulesOk })
  }
  if (mandate.basis === 'bot') {
    return revalidateBotBasis(policy, mandate, areRulesOk)
  }
  return revalidateAdmissionCell({ policy, mandate, scopeRow, isListed, areRulesOk })
}

function revalidateMandate(options: {
  policy: PolicyConfig
  sources: ReadonlyMap<string, SourceRecord>
  isOwner: (actor: ActorReference) => boolean
  hasInferredRules: (matchedRules: string[]) => boolean
  mandate: Mandate | undefined
  fallbackActor?: ActorReference
}): { ok: true } | { ok: false, reason: string } {
  const { policy, sources, isOwner, hasInferredRules, mandate, fallbackActor } = options
  if (!mandate) {
    return fallbackActor !== undefined && isOwner(fallbackActor)
      ? { ok: true }
      : { ok: false, reason: 'legacy_owner_only' }
  }
  const scope = resolveSourceScope(sources, mandate.source, mandate.scopeMeta)
  if (!scope.listened) {
    return { ok: false, reason: scope.reason ?? 'scope_not_listened' }
  }
  const areRulesOk = hasInferredRules(mandate.matchedRules)
  const isListed = isOwner({ source: mandate.source, id: mandate.actorId })
    || (policy.sourcePolicies[mandate.source]?.allowedActors.includes(mandate.actorId) ?? false)

  return revalidateByBasis({ policy, mandate, scopeRow: scope.row, isListed, areRulesOk })
}

/**
 * Builds a synchronous PolicyView from a PolicyConfig snapshot and registered SourceRecords.
 */
export function buildPolicyView(
  policy: PolicyConfig,
  sources: ReadonlyMap<string, SourceRecord>,
  policyRevision = 1,
): PolicyView {
  const sourceMode = (source: string): AcceptMode => {
    const rec = sources.get(source)
    if (!rec || !rec.enabled) {
      return 'off'
    }
    return rec.modeOverride ?? rec.mode
  }

  const isOwner = (actor: ActorReference): boolean => {
    if (actor.source === 'local' || actor.source === 'cron') {
      return true
    }
    return policy.ownerOpenId !== '' && actor.id === policy.ownerOpenId
  }

  const hasInferredRules = (matchedRules: string[]): boolean => {
    if (policy.acceptMode !== 'auto' || matchedRules.length === 0) {
      return false
    }
    return matchedRules.every(id => policy.rules.some(rule => rule.enabled && rule.id === id))
  }

  const canControlTicket = (actor: ActorReference, ticket?: Ticket): boolean => {
    if (isOwner(actor)) {
      return true
    }
    if (policy.sourcePolicies[actor.source]?.allowedActors.includes(actor.id)) {
      return true
    }
    return ticket?.mandate?.strength === 'explicit' && ticket.mandate.actorId === actor.id
  }

  return {
    isPaused: () => policy.paused,
    policyRevision: () => policyRevision,
    isOwner,
    canControlTicket,
    resolveScope: (source, meta) => resolveSourceScope(sources, source, meta),
    gate: (trigger, context) => evaluateGate({ policy, sources, isOwner, trigger, context }),
    admitsInferred: hasInferredRules,
    revalidate: (mandate, fallbackActor) =>
      revalidateMandate({ policy, sources, isOwner, hasInferredRules, mandate, fallbackActor }),
    sourceMode,
    maxConcurrentExecutors: () => policy.maxWorkers,
  }
}
