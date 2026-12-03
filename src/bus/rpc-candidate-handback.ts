import type { DecisionOutcome, Reason, ReasonCode } from '../core/index.ts'
import type { RpcRequest } from './protocol.ts'
import type { BusRpcContext } from './rpc-handlers.ts'
import { threadKey as toThreadKey } from '../core/index.ts'
import { DecisionKindValue } from '../shared/constants.ts'
import { PolicyConfigSchema } from '../store/index.ts'
import { HttpError } from './rpc-handlers.ts'

export type ExtendedDecisionOutcome
  = | Exclude<DecisionOutcome, { kind: 'accept' }>
    | (Extract<DecisionOutcome, { kind: 'accept' }> & {
      repo?: string
      deliveryMode?: 'engine_auto' | 'main_review'
      silentWhenReady?: boolean
    })

export type CandidateDecisionRpcInput
  = | ExtendedDecisionOutcome
    | { kind: 'attach', ticketId: string, note?: string }

interface RawReasonInput {
  code: string
  detail?: string
  ruleId?: string
  message?: string
}

function validateRouteDriver(context: BusRpcContext, driver: string | undefined): void {
  if (!context.validateRouteDriver) {
    return
  }
  const policy = context.store.policyVersions.current()?.value ?? PolicyConfigSchema.parse({})
  const errorMessage = context.validateRouteDriver(driver, policy)
  if (errorMessage !== undefined) {
    throw new HttpError(400, 'invalidDriver', errorMessage)
  }
}

const VALID_REASON_CODES: ReadonlySet<ReasonCode> = new Set<ReasonCode>([
  'filtered_empty',
  'filtered_duplicate',
  'filtered_non_owner',
  'filtered_policy',
  'filtered_quiet_hours',
  'filtered_observe_only',
  'filtered_scope',
  'filtered_not_human',
  'filtered_not_listed',
  'filtered_no_mention',
  'filtered_admission_ignored',
  'inferred_cannot_reply',
  'stop_not_explicit',
  'no_rule_matched',
  'policy_changed',
  'matched_rule',
  'direct_reply',
  'accepted',
  'would_accept',
  'stopped',
  'ignored',
  'unavailable',
  'followup_owner',
  'context_only',
  'handback',
  'paused',
  'timeout',
  'other',
])

function toReasonCode(raw: string): ReasonCode {
  return VALID_REASON_CODES.has(raw as ReasonCode) ? (raw as ReasonCode) : 'other'
}

function normalizeReasonItems(reasons: RawReasonInput[] | undefined): Reason[] | undefined {
  if (!reasons) {
    return undefined
  }
  return reasons.map(({ code, message, detail, ruleId }) => {
    const resolvedDetail = detail ?? message
    return {
      code: toReasonCode(code),
      ...(ruleId !== undefined && { ruleId }),
      ...(resolvedDetail !== undefined && { detail: resolvedDetail }),
    }
  })
}

type CandidateOrRouteOutcome
  = | NonNullable<Extract<RpcRequest, { method: 'route' }>['outcome']>
    | Exclude<Extract<RpcRequest, { method: 'decideCandidate' }>['decision'], { kind: 'attach' }>

function buildAcceptOutcome(
  outcome: Extract<CandidateOrRouteOutcome, { kind: 'accept' }>,
  reasons: Reason[] | undefined,
): Extract<ExtendedDecisionOutcome, { kind: 'accept' }> {
  return {
    kind: outcome.kind,
    title: outcome.title,
    scope: outcome.scope,
    ...(outcome.slug !== undefined && { slug: outcome.slug }),
    ...(outcome.driver !== undefined && { driver: outcome.driver }),
    ...(outcome.model !== undefined && { model: outcome.model }),
    ...(outcome.repo !== undefined && { repo: outcome.repo }),
    ...(outcome.deliveryMode !== undefined && { deliveryMode: outcome.deliveryMode }),
    ...(outcome.silentWhenReady !== undefined && { silentWhenReady: outcome.silentWhenReady }),
    ...(outcome.acknowledgement !== undefined && { acknowledgement: outcome.acknowledgement }),
    ...(outcome.matchedRules && { matchedRules: outcome.matchedRules }),
    ...(reasons && { reasons }),
  }
}

function normalizeOutcomePayload(
  outcome: NonNullable<Extract<RpcRequest, { method: 'route' }>['outcome']>
    | Exclude<Extract<RpcRequest, { method: 'decideCandidate' }>['decision'], { kind: 'attach' }>,
): ExtendedDecisionOutcome {
  const reasons = normalizeReasonItems(outcome.reasons)
  if (outcome.kind === DecisionKindValue.DirectReply) {
    return {
      kind: outcome.kind,
      text: outcome.text,
      ...(outcome.matchedRules && { matchedRules: outcome.matchedRules }),
      ...(reasons && { reasons }),
    }
  }
  if (outcome.kind === 'accept') {
    return buildAcceptOutcome(outcome, reasons)
  }
  return {
    kind: outcome.kind,
    ...(outcome.matchedRules && { matchedRules: outcome.matchedRules }),
    ...(reasons && { reasons }),
  }
}

export function handleRpcRoute(context: BusRpcContext, request: Extract<RpcRequest, { method: 'route' }>): unknown {
  const { engine } = context
  if (request.attachTicketId !== undefined && request.attachTicketId !== '') {
    return engine.attach(request.attachTicketId, request.triggerId, request.note)
  }
  if (!request.outcome) {
    throw new HttpError(400, 'badRequest', 'route requires outcome or attachTicketId')
  }
  if (request.outcome.kind === 'accept') {
    validateRouteDriver(context, request.outcome.driver)
  }
  const normalizedOutcome = normalizeOutcomePayload(request.outcome)
  return engine.decide(request.triggerId, normalizedOutcome)
}

export function handleRpcDecideCandidate(
  context: BusRpcContext,
  request: Extract<RpcRequest, { method: 'decideCandidate' }>,
): unknown {
  const { engine } = context
  if (request.decision.kind === 'accept') {
    validateRouteDriver(context, request.decision.driver)
  }
  const normalizedDecision: CandidateDecisionRpcInput = request.decision.kind === 'attach'
    ? request.decision
    : normalizeOutcomePayload(request.decision)
  if (typeof engine.decideCandidate === 'function') {
    return engine.decideCandidate({
      evalId: request.evalId,
      triggerId: request.triggerId,
      decision: normalizedDecision,
    })
  }
  const active = engine.candidate(request.triggerId)
  if (!active || active.evalId !== request.evalId) {
    throw new HttpError(
      409,
      'noActiveCandidate',
      'No active candidate evaluation matches evalId/triggerId; use famlr_dispatch_ticket or famlr_followup_ticket when acting outside [FAMLR CANDIDATE].',
    )
  }
  if (normalizedDecision.kind === 'attach') {
    return engine.attach(normalizedDecision.ticketId, request.triggerId, normalizedDecision.note)
  }
  return engine.decide(request.triggerId, normalizedDecision)
}

function unsubscribeIgnoredInputThread(options: {
  context: BusRpcContext
  ticketId: string
  triggerId: string
  reason: string
}): void {
  const { context, ticketId, triggerId, reason } = options
  const trigger = context.store.triggers.get(triggerId)
  const primaryReference = trigger?.threads[0]
  if (!primaryReference) {
    return
  }
  const keyString = toThreadKey(primaryReference)
  const thread = context.store.threads.get(keyString)
  if (thread?.subscriptions.includes(ticketId)) {
    context.engine.markUnrelated(ticketId, keyString, reason)
  }
}

export function handleRpcHandback(
  context: BusRpcContext,
  request: Extract<RpcRequest, { method: 'handback' }>,
): unknown {
  const { engine, store } = context
  if (typeof engine.handbackByInput === 'function') {
    return engine.handbackByInput({
      ticketId: request.ticketId,
      inputId: request.inputId,
      reason: request.reason,
      scopeRelation: request.scopeRelation,
    })
  }
  const ticket = store.tickets.get(request.ticketId)
  if (!ticket) {
    throw new HttpError(404, 'unknownTicket', `Unknown ticket: ${request.ticketId}`)
  }
  const input = ticket.inputs.find(item => item.id === request.inputId)
  if (!input) {
    throw new HttpError(404, 'unknownInput', `Unknown input ${request.inputId} on ticket ${request.ticketId}`)
  }
  engine.inputsRead(request.ticketId, [input.id])
  if (input.triggerId === undefined || input.triggerId === '') {
    return { handedBack: false }
  }
  if (request.scopeRelation === 'ignore_unrelated') {
    unsubscribeIgnoredInputThread({
      context,
      ticketId: request.ticketId,
      triggerId: input.triggerId,
      reason: request.reason,
    })
    return { handedBack: false, triggerId: input.triggerId }
  }
  const isHandedBack = engine.handback(request.ticketId, input.triggerId, request.reason)
  return { handedBack: isHandedBack, triggerId: input.triggerId }
}
