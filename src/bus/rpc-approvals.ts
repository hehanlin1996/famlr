import type { ChannelReference } from '../core/index.ts'
import type { PolicyConfig, SourceRecord, SqliteStore } from '../store/index.ts'
import type { RpcRequest } from './protocol.ts'
import type { BusRpcContext } from './rpc-handlers.ts'
import { randomUUID } from 'node:crypto'
import { ApprovalModeValue, BuiltinSourceId } from '../shared/constants.ts'
import { mergePolicyConfig, PolicyConfigSchema, SourceRecordSchema } from '../store/index.ts'
import { HttpError } from './rpc-handlers.ts'

type ConfigureRpcRequest = Extract<RpcRequest, { method: 'configure' }>
type ApprovalAction = 'createSource' | 'deleteSource'

const CREATE_SOURCE_ACTION: ApprovalAction = 'createSource'
const DELETE_SOURCE_ACTION: ApprovalAction = 'deleteSource'
const DEFAULT_RPC_ACTOR = 'rpc'
const WEB_OWNER_ACTOR = 'web:owner'

export interface PendingSourceApproval {
  approvalId: string
  action: ApprovalAction
  sourceId: string
  source?: SourceRecord
  reason: string
  createdAt: string
}

const FALLBACK_APPROVALS_BY_STORE = new WeakMap<SqliteStore, Map<string, PendingSourceApproval>>()

const LOW_RISK_BUILTIN_SOURCE_IDS: ReadonlySet<string> = new Set([
  BuiltinSourceId.Cron,
  BuiltinSourceId.Telemetry,
  BuiltinSourceId.Local,
])

const FORBIDDEN_MERGE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

function resolveApprovalsMap(context: BusRpcContext): Map<string, PendingSourceApproval> {
  if (context.pendingApprovals) {
    return context.pendingApprovals
  }
  let existing = FALLBACK_APPROVALS_BY_STORE.get(context.store)
  if (!existing) {
    existing = new Map<string, PendingSourceApproval>()
    FALLBACK_APPROVALS_BY_STORE.set(context.store, existing)
  }
  return existing
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepMergeRecord(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (FORBIDDEN_MERGE_KEYS.has(key)) {
      continue
    }
    const existingChild = merged[key]
    if (value === null) {
      delete merged[key]
    }
    else if (isPlainRecord(existingChild) && isPlainRecord(value)) {
      merged[key] = deepMergeRecord(existingChild, value)
    }
    else {
      merged[key] = value
    }
  }
  return merged
}

function resolveCurrentPolicy(store: SqliteStore): PolicyConfig {
  return store.policyVersions.current()?.value ?? PolicyConfigSchema.parse({})
}

function isTrustedDirectManagementActor(actor: string): boolean {
  if (actor === '' || actor === 'mcp' || actor.startsWith('mcp:')) {
    return false
  }
  return actor === WEB_OWNER_ACTOR || actor === 'cli' || actor.startsWith('cli:') || actor.startsWith('web:')
}

function isDirectManagementBypassAllowed(context: BusRpcContext, request: ConfigureRpcRequest): boolean {
  if (context.isMcpOrigin === true) {
    return false
  }
  if (request.approved === true) {
    return true
  }
  return isTrustedDirectManagementActor(request.actor?.trim() ?? '')
}

function hasConsumedMatchingApproval(
  context: BusRpcContext,
  options: { approvalId: string | undefined, expectedAction: ApprovalAction, sourceId: string },
): boolean {
  const { approvalId, expectedAction, sourceId } = options
  if (approvalId === undefined || approvalId === '') {
    return false
  }
  const approvals = resolveApprovalsMap(context)
  const pending = approvals.get(approvalId)
  if (!pending || pending.action !== expectedAction || pending.sourceId !== sourceId) {
    throw new HttpError(403, 'invalidApproval', `Invalid or mismatched approvalId: ${approvalId}`)
  }
  approvals.delete(approvalId)
  return true
}

function requiresSourceCrudApproval(
  context: BusRpcContext,
  request: ConfigureRpcRequest,
  target: { expectedAction: ApprovalAction, sourceId: string },
): boolean {
  if (hasConsumedMatchingApproval(context, { approvalId: request.approvalId, ...target })) {
    return false
  }
  if (isDirectManagementBypassAllowed(context, request)) {
    return false
  }
  return resolveCurrentPolicy(context.store).sourceCrudApproval === ApprovalModeValue.RequireApproval
}

function resolveOwnerAlertChannel(context: BusRpcContext): ChannelReference | undefined {
  if (context.resolveAlertChannel) {
    return context.resolveAlertChannel()
  }
  const sources = context.store.sources.list()
  const enabledWithOwner = sources.find(
    source => source.enabled && typeof source.config?.ownerOpenId === 'string' && source.config.ownerOpenId !== '',
  )
  const fallbackSource = enabledWithOwner ?? sources.find(source => source.enabled && source.id === BuiltinSourceId.Feishu)
  if (!fallbackSource) {
    return undefined
  }
  const sourceOwner = typeof fallbackSource.config?.ownerOpenId === 'string' ? fallbackSource.config.ownerOpenId : ''
  const ownerOpenId = sourceOwner === '' ? resolveCurrentPolicy(context.store).ownerOpenId : sourceOwner
  if (ownerOpenId === '') {
    return undefined
  }
  return {
    source: fallbackSource.id,
    thread: { source: fallbackSource.id, id: ownerOpenId },
    meta: { ownerOpenId },
  }
}

function findMatchingApproval(
  approvals: Map<string, PendingSourceApproval>,
  action: ApprovalAction,
  sourceId: string,
): PendingSourceApproval | undefined {
  for (const candidate of approvals.values()) {
    if (candidate.action === action && candidate.sourceId === sourceId) {
      return candidate
    }
  }
  return undefined
}

function enqueueApprovalNoticeIfNeeded(
  context: BusRpcContext,
  approval: { approvalId: string, reason: string, createdAt: string, isNew: boolean },
): void {
  if (!approval.isNew) {
    return
  }
  const channel = resolveOwnerAlertChannel(context)
  if (!channel) {
    return
  }
  context.outbox.enqueue({
    idempotencyKey: `source_approval:${approval.approvalId}`,
    channel,
    kind: 'attention',
    text: `[Approval Required] (${approval.approvalId}) ${approval.reason}. Approve via famlr_configure confirmApproval with approvalId="${approval.approvalId}".`,
    at: approval.createdAt,
  })
}

function recordPendingApproval(
  context: BusRpcContext,
  details: { action: ApprovalAction, sourceId: string, reason: string, source?: SourceRecord },
): { ok: false, approvalRequired: true, approvalId: string, action: ApprovalAction, sourceId: string, reason: string } {
  const approvals = resolveApprovalsMap(context)
  const existing = findMatchingApproval(approvals, details.action, details.sourceId)
  const createdAt = existing?.createdAt ?? new Date().toISOString()
  const approvalId = existing?.approvalId ?? `apr-${randomUUID()}`
  approvals.set(approvalId, {
    approvalId,
    action: details.action,
    sourceId: details.sourceId,
    ...(details.source && { source: details.source }),
    reason: details.reason,
    createdAt,
  })
  enqueueApprovalNoticeIfNeeded(context, {
    approvalId,
    reason: details.reason,
    createdAt,
    isNew: existing === undefined,
  })
  return {
    ok: false,
    approvalRequired: true,
    approvalId,
    action: details.action,
    sourceId: details.sourceId,
    reason: details.reason,
  }
}

function resolveEffectiveConfigureActor(context: BusRpcContext, rawActor: string | undefined): string {
  if (context.isMcpOrigin === true) {
    return rawActor !== undefined && rawActor.startsWith('mcp') ? rawActor : 'mcp'
  }
  return rawActor ?? DEFAULT_RPC_ACTOR
}

function configurePolicy(context: BusRpcContext, request: ConfigureRpcRequest): unknown {
  if (!request.policy) {
    throw new HttpError(400, 'badRequest', 'policy is required')
  }
  const { store } = context
  const nextPolicy = request.replace === true
    ? PolicyConfigSchema.parse(request.policy)
    : mergePolicyConfig(resolveCurrentPolicy(store), request.policy)
  const version = store.policyVersions.save(nextPolicy, resolveEffectiveConfigureActor(context, request.actor))
  context.onPolicyOrSourcesChanged?.()
  return version
}

function configureSource(context: BusRpcContext, request: ConfigureRpcRequest): unknown {
  if (!request.source) {
    throw new HttpError(400, 'badRequest', 'source is required')
  }
  const { store } = context
  const isNewSource = !store.sources.get(request.source.id)
  const isLowRiskBuiltin = LOW_RISK_BUILTIN_SOURCE_IDS.has(request.source.id)
  if (
    isNewSource
    && !isLowRiskBuiltin
    && requiresSourceCrudApproval(context, request, { expectedAction: CREATE_SOURCE_ACTION, sourceId: request.source.id })
  ) {
    return recordPendingApproval(context, {
      action: CREATE_SOURCE_ACTION,
      sourceId: request.source.id,
      source: request.source,
      reason: `Creating external source "${request.source.id}" requires owner approval`,
    })
  }
  store.sources.save(request.source)
  store.sourceVersions.save(store.sources.list(), resolveEffectiveConfigureActor(context, request.actor))
  context.onPolicyOrSourcesChanged?.()
  return { ok: true, source: request.source }
}

function buildPatchedSourceRecord(
  existing: SourceRecord,
  request: ConfigureRpcRequest,
  configPatch: Record<string, unknown>,
): SourceRecord {
  const nextFields: Record<string, unknown> = {
    ...existing,
    config: deepMergeRecord(existing.config, configPatch),
  }
  const optionalKeys = ['title', 'enabled', 'mode', 'modeOverride', 'schedule'] as const
  for (const key of optionalKeys) {
    if (request[key] !== undefined) {
      nextFields[key] = request[key]
    }
  }
  return SourceRecordSchema.parse(nextFields)
}

function patchSourceConfig(context: BusRpcContext, request: ConfigureRpcRequest): unknown {
  const sourceId = request.id?.trim() ?? ''
  if (sourceId === '') {
    throw new HttpError(400, 'badRequest', 'id is required for patchSourceConfig')
  }
  if (!request.configPatch) {
    throw new HttpError(400, 'badRequest', 'configPatch is required for patchSourceConfig')
  }
  const { store } = context
  const existing = store.sources.get(sourceId)
  if (!existing) {
    throw new HttpError(404, 'notFound', `Unknown source: ${sourceId}`)
  }
  const updated = buildPatchedSourceRecord(existing, request, request.configPatch)
  store.sources.save(updated)
  store.sourceVersions.save(store.sources.list(), resolveEffectiveConfigureActor(context, request.actor))
  context.onPolicyOrSourcesChanged?.()
  return { ok: true, source: updated }
}

function deleteConfiguredSource(context: BusRpcContext, request: ConfigureRpcRequest): unknown {
  const id = request.id?.trim() ?? ''
  if (id === '') {
    throw new HttpError(400, 'badRequest', 'id is required')
  }
  if (requiresSourceCrudApproval(context, request, { expectedAction: DELETE_SOURCE_ACTION, sourceId: id })) {
    return recordPendingApproval(context, {
      action: DELETE_SOURCE_ACTION,
      sourceId: id,
      reason: `Deleting source "${id}" requires owner approval`,
    })
  }
  const { store } = context
  const isDeleted = store.sources.delete(id)
  if (isDeleted) {
    store.sourceVersions.save(store.sources.list(), resolveEffectiveConfigureActor(context, request.actor))
  }
  context.onPolicyOrSourcesChanged?.()
  return { deleted: isDeleted }
}

function confirmPendingApproval(context: BusRpcContext, request: ConfigureRpcRequest): unknown {
  const approvalId = request.approvalId?.trim() ?? ''
  if (approvalId === '') {
    throw new HttpError(400, 'badRequest', 'approvalId is required for confirmApproval')
  }
  const approvals = resolveApprovalsMap(context)
  const pending = approvals.get(approvalId)
  if (!pending) {
    throw new HttpError(404, 'notFound', `Unknown or expired approvalId: ${approvalId}`)
  }
  approvals.delete(approvalId)
  const actor = resolveEffectiveConfigureActor(context, request.actor)
  const { store } = context
  if (pending.action === CREATE_SOURCE_ACTION) {
    if (!pending.source) {
      throw new HttpError(400, 'badRequest', `Approval ${approvalId} is missing source payload`)
    }
    store.sources.save(pending.source)
    store.sourceVersions.save(store.sources.list(), actor)
    context.onPolicyOrSourcesChanged?.()
    return { ok: true, approved: true, approvalId, action: CREATE_SOURCE_ACTION, source: pending.source }
  }
  const isDeleted = store.sources.delete(pending.sourceId)
  if (isDeleted) {
    store.sourceVersions.save(store.sources.list(), actor)
  }
  context.onPolicyOrSourcesChanged?.()
  return { ok: true, approved: true, approvalId, action: DELETE_SOURCE_ACTION, sourceId: pending.sourceId, deleted: isDeleted }
}

/**
 * Dispatches policy and source configuration RPCs with server-bound approval verification.
 */
export function handleRpcConfigure(context: BusRpcContext, request: ConfigureRpcRequest): unknown {
  switch (request.target) {
    case 'policy': {
      return configurePolicy(context, request)
    }
    case 'source': {
      return configureSource(context, request)
    }
    case 'patchSourceConfig': {
      return patchSourceConfig(context, request)
    }
    case 'deleteSource': {
      return deleteConfiguredSource(context, request)
    }
    case 'confirmApproval': {
      return confirmPendingApproval(context, request)
    }
  }
}
