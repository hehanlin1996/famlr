import type { PolicyConfig, SourceRecord } from '../../store/policy.ts'
import type { ActorReference, AdmissionCellName, Mandate, Strength } from '../domain/model.ts'
import { lookupAdmissionCell, resolveSourceScope } from './helpers.ts'

const STRENGTH_RANK: Readonly<Record<'ignore' | Strength, number>> = {
  ignore: 0,
  inferred: 1,
  explicit: 2,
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
