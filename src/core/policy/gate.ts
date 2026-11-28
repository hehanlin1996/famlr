import type { PolicyConfig, PolicyRule, SourceRecord } from '../../store/policy.ts'
import type { AcceptMode, ActorReference, AdmissionCellName, Strength, Trigger } from '../domain/model.ts'
import type { GateContext, GateResult, ScopeResolution } from '../domain/ports.ts'
import type { Reason, ReasonCode } from '../domain/reasons.ts'
import { isBuiltinTrustedSource, isInQuietHours } from '../../shared/policy-utilities.ts'
import { lookupAdmissionCell, resolveSourceScope } from './helpers.ts'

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
