import type { PolicyConfig, SourceRecord } from '../../store/policy.ts'
import type { AcceptMode, ActorReference, Ticket } from '../domain/model.ts'
import type { PolicyView } from '../domain/ports.ts'
import { isBuiltinTrustedSource } from '../../shared/policy-utilities.ts'
import { getSourceAdapter } from '../../shared/source-adapters.ts'
import { evaluateGate } from './gate.ts'
import { resolveSourceScope } from './helpers.ts'
import { revalidateMandate } from './mandate.ts'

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
    stallWatchdog: () => ({ maxNudges: policy.maxStallNudges, nudgeDelayMs: policy.stallNudgeDelayMs }),
  }
}
