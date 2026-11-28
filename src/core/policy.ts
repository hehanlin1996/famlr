import type {
  AdmissionRow,
  PolicyConfig,
  PolicyRule,
  QuietHours,
  SourceRecord,
} from '../store/policy.ts'
import type {
  AcceptMode,
  ActorReference,
  AdmissionCellName,
  Mandate,
  Strength,
  Ticket,
  Trigger,
} from './model.ts'
import type { GateContext, GateResult, PolicyView, ScopeResolution } from './ports.ts'
import type { Reason, ReasonCode } from './reasons.ts'
import { getSourceAdapter } from '../sources/feishu-policy.ts'

export const BUILTIN_TRUSTED_SOURCES: ReadonlySet<string> = new Set(['local', 'cron'])

export function isBuiltinTrustedSource(source: string): boolean {
  return BUILTIN_TRUSTED_SOURCES.has(source)
}

const DEFAULT_ADMISSION_ROW: AdmissionRow = {
  listedUnaddressed: 'inferred',
  unlistedAddressed: 'ignore',
  unlistedUnaddressed: 'ignore',
}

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

function resolveSourceScope(
  sources: ReadonlyMap<string, SourceRecord>,
  source: string,
  meta?: Record<string, unknown>,
): ScopeResolution {
  const rec = sources.get(source)
  if (!rec || !rec.enabled) {
    return { listened: false, observed: false, reason: 'source_disabled' }
  }
  const adapter = getSourceAdapter(source)
  if (adapter?.resolveScope) {
    return adapter.resolveScope(rec, meta)
  }
  return { listened: true, observed: true, row: 'default' }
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

/**
 * Evaluates policy admission and quiet-hours gating for an incoming trigger.
 */
export function evaluateGate(options: {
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
  const isTrustedBuiltIn = isBuiltinTrustedSource(trigger.source)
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

/**
 * Revalidates a ticket's mandate against the current policy and registered sources.
 */
export function revalidateMandate(options: {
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
    if (isBuiltinTrustedSource(actor.source)) {
      return true
    }
    const adapter = getSourceAdapter(actor.source)
    if (adapter?.isOwner) {
      const sourceConfig = sources.get(actor.source)?.config ?? {}
      return adapter.isOwner(actor.id, sourceConfig, policy.ownerOpenId)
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
    isTrustedBuiltinSource: isBuiltinTrustedSource,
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
