import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DecisionOutcome, Engine, Goal, PolicyView } from '../core/index.ts'
import type { DurableOutbox, GoalCascadeResult, PolicyConfig, SqliteStore } from '../store/index.ts'
import type { RpcRequest } from './protocol.ts'
import { Buffer } from 'node:buffer'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { ApprovalModeValue, BuiltinSourceId } from '../shared/constants.ts'
import { buildUpdatedGoalStatus, cascadeDisableGoalSources, mergePolicyConfig, PolicyConfigSchema, queryTraceOnDatabase } from '../store/index.ts'
import { handleRpcDispatch } from './rpc-dispatch.ts'

export type BusAuthRole = 'admin' | 'executor'

export interface BusRpcContext {
  store: SqliteStore
  outbox: DurableOutbox
  engine: Engine
  resolvePolicyView: () => PolicyView
  validateRouteDriver?: (driver: string | undefined, policy: PolicyConfig) => string | undefined
  ensureGoalWikiFile?: (goal: Goal) => void
  onPolicyOrSourcesChanged?: () => void
  onHookEvent?: (event: Record<string, unknown>) => Promise<unknown> | unknown
  onDaemonStatus?: () => Promise<unknown> | unknown
  onPluginPanels?: () => Promise<unknown> | unknown
}

export class HttpError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

export function isTokenMatch(a: string, b: string): boolean {
  const bufferA = Buffer.from(a, 'utf8')
  const bufferB = Buffer.from(b, 'utf8')
  if (bufferA.length !== bufferB.length) {
    return false
  }
  return timingSafeEqual(bufferA, bufferB)
}

const EXECUTOR_ALLOWED_RPC_METHODS = new Set<RpcRequest['method']>([
  'report',
  'ack',
  'hookEvent',
])

export function isExecutorAllowedRpc(rpcRequest: RpcRequest): boolean {
  if (EXECUTOR_ALLOWED_RPC_METHODS.has(rpcRequest.method)) {
    return true
  }
  return rpcRequest.method === 'subscription' && rpcRequest.action !== 'unsubscribe'
}

export async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(String(chunk)))
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') {
    return {}
  }
  try {
    return JSON.parse(raw) as unknown
  }
  catch {
    throw new HttpError(400, 'invalidJson', 'Request body is not valid JSON')
  }
}

export function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

function requireNonEmpty(value: string | undefined, label: string): string {
  if (value === undefined || value === '') {
    throw new HttpError(400, 'badRequest', `${label} is required`)
  }
  return value
}

function slugifyGoalInput(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join('-')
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

function handleRpcRoute(context: BusRpcContext, request: Extract<RpcRequest, { method: 'route' }>): unknown {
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
  const normalizedOutcome = {
    ...request.outcome,
    ...(request.outcome.reasons && {
      reasons: request.outcome.reasons.map(({ message, detail, ...rest }) => {
        const resolvedDetail = detail ?? message
        return {
          ...rest,
          ...(resolvedDetail !== undefined && { detail: resolvedDetail }),
        }
      }),
    }),
  }
  return engine.decide(request.triggerId, normalizedOutcome as DecisionOutcome)
}

function handleRpcSubscription(
  context: BusRpcContext,
  request: Extract<RpcRequest, { method: 'subscription' }>,
): unknown {
  const { engine } = context
  switch (request.action) {
    case 'unsubscribe': {
      const threadKey = requireNonEmpty(request.threadKey, 'threadKey')
      return { unsubscribed: engine.unsubscribe(threadKey) }
    }
    case 'followForContext': {
      const ticketId = requireNonEmpty(request.ticketId, 'ticketId')
      if (!request.thread) {
        throw new HttpError(400, 'badRequest', 'ticketId and thread are required')
      }
      return { followed: engine.followForContext(ticketId, request.thread) }
    }
    case 'markUnrelated': {
      const ticketId = requireNonEmpty(request.ticketId, 'ticketId')
      const threadKey = requireNonEmpty(request.threadKey, 'threadKey')
      const reason = requireNonEmpty(request.reason, 'reason')
      engine.markUnrelated(ticketId, threadKey, reason)
      return { ok: true }
    }
    case 'handback': {
      const ticketId = requireNonEmpty(request.ticketId, 'ticketId')
      const triggerId = requireNonEmpty(request.triggerId, 'triggerId')
      const reason = requireNonEmpty(request.reason, 'reason')
      return { handedBack: engine.handback(ticketId, triggerId, reason) }
    }
  }
}

function handleRpcQuery(context: BusRpcContext, request: Extract<RpcRequest, { method: 'query' }>): unknown {
  const { store, outbox } = context
  const handlers: Record<Extract<RpcRequest, { method: 'query' }>['target'], () => unknown> = {
    tickets: () => store.query.tickets({ limit: request.limit, offset: request.offset, ended: request.ended }),
    triggers: () => store.query.triggers({ limit: request.limit, offset: request.offset, source: request.source }),
    decisions: () => store.query.decisions({
      limit: request.limit,
      offset: request.offset,
      threadKey: request.threadKey,
    }),
    threads: () => store.query.threads({ limit: request.limit, offset: request.offset }),
    ticket: () => {
      const id = requireNonEmpty(request.id, 'id')
      const ticket = store.tickets.get(id)
      if (!ticket) {
        throw new HttpError(404, 'notFound', `Unknown ticket: ${id}`)
      }
      return ticket
    },
    sources: () => ({ items: store.sources.list() }),
    policy: () => store.policyVersions.current() ?? null,
    outbox: () => outbox.list({
      source: request.source,
      limit: request.limit,
      offset: request.offset,
    }),
    versions: () => ({
      policy: store.policyVersions.history(request.limit ?? 50),
      sources: store.sourceVersions.history(request.limit ?? 50),
    }),
    trace: () => ({
      traces: queryTraceOnDatabase(store.db, { id: request.id, limit: request.limit ?? 20 }),
    }),
    pluginPanels: async () => ({
      panels: context.onPluginPanels ? await context.onPluginPanels() : [],
    }),
  }
  return handlers[request.target]()
}

function configurePolicy(context: BusRpcContext, request: Extract<RpcRequest, { method: 'configure' }>): unknown {
  if (!request.policy) {
    throw new HttpError(400, 'badRequest', 'policy is required')
  }
  const { store } = context
  const nextPolicy = request.replace === true
    ? PolicyConfigSchema.parse(request.policy)
    : mergePolicyConfig(store.policyVersions.current()?.value ?? PolicyConfigSchema.parse({}), request.policy)
  const version = store.policyVersions.save(nextPolicy, request.actor ?? 'rpc')
  context.onPolicyOrSourcesChanged?.()
  return version
}

function isTrustedDirectActor(actor: string | undefined): boolean {
  if (actor === undefined || actor === '') {
    return false
  }
  return actor === 'web:owner' || actor === 'cli' || actor.startsWith('cli:') || actor.startsWith('web:')
}

function requiresSourceCrudApproval(
  context: BusRpcContext,
  request: Extract<RpcRequest, { method: 'configure' }>,
): boolean {
  if (request.approved === true || isTrustedDirectActor(request.actor)) {
    return false
  }
  const policy = context.store.policyVersions.current()?.value ?? PolicyConfigSchema.parse({})
  return policy.sourceCrudApproval === ApprovalModeValue.RequireApproval
}

const LOW_RISK_BUILTIN_SOURCE_IDS: ReadonlySet<string> = new Set([
  BuiltinSourceId.Cron,
  BuiltinSourceId.Telemetry,
  BuiltinSourceId.Local,
])

function isLowRiskBuiltinSourceId(id: string): boolean {
  return LOW_RISK_BUILTIN_SOURCE_IDS.has(id)
}

function configureSource(context: BusRpcContext, request: Extract<RpcRequest, { method: 'configure' }>): unknown {
  if (!request.source) {
    throw new HttpError(400, 'badRequest', 'source is required')
  }
  const { store } = context
  const isNewSource = !store.sources.get(request.source.id)
  if (isNewSource && !isLowRiskBuiltinSourceId(request.source.id) && requiresSourceCrudApproval(context, request)) {
    return {
      ok: false,
      approvalRequired: true,
      action: 'createSource',
      sourceId: request.source.id,
      reason: `Creating external source "${request.source.id}" requires owner approval`,
    }
  }
  store.sources.save(request.source)
  store.sourceVersions.save(store.sources.list(), request.actor ?? 'rpc')
  context.onPolicyOrSourcesChanged?.()
  return { ok: true, source: request.source }
}

function deleteConfiguredSource(context: BusRpcContext, request: Extract<RpcRequest, { method: 'configure' }>): unknown {
  const id = requireNonEmpty(request.id, 'id')
  if (requiresSourceCrudApproval(context, request)) {
    return {
      ok: false,
      approvalRequired: true,
      action: 'deleteSource',
      sourceId: id,
      reason: `Deleting source "${id}" requires owner approval`,
    }
  }
  const { store } = context
  const isDeleted = store.sources.delete(id)
  if (isDeleted) {
    store.sourceVersions.save(store.sources.list(), request.actor ?? 'rpc')
  }
  context.onPolicyOrSourcesChanged?.()
  return { deleted: isDeleted }
}

function handleRpcConfigure(context: BusRpcContext, request: Extract<RpcRequest, { method: 'configure' }>): unknown {
  switch (request.target) {
    case 'policy': {
      return configurePolicy(context, request)
    }
    case 'source': {
      return configureSource(context, request)
    }
    case 'deleteSource': {
      return deleteConfiguredSource(context, request)
    }
  }
}

function assertTicketControlAuthorized(
  context: BusRpcContext,
  actor: Extract<RpcRequest, { method: 'policyAction' }>['actor'],
  ticketId: string,
): void {
  if (!actor || actor.id.trim() === '' || actor.source.trim() === '') {
    throw new HttpError(403, 'forbidden', 'actor is required to control this ticket')
  }
  const ticket = context.store.tickets.get(ticketId)
  if (!context.resolvePolicyView().canControlTicket(actor, ticket)) {
    throw new HttpError(403, 'forbidden', 'Actor is not authorized to control this ticket')
  }
}

function handleRpcPolicyAction(
  context: BusRpcContext,
  request: Extract<RpcRequest, { method: 'policyAction' }>,
): unknown {
  const { engine } = context
  switch (request.action) {
    case 'stopTicket': {
      const ticketId = requireNonEmpty(request.ticketId, 'ticketId')
      assertTicketControlAuthorized(context, request.actor, ticketId)
      return engine.stopTicket(ticketId, request.reason)
    }
    case 'retryTicket': {
      const ticketId = requireNonEmpty(request.ticketId, 'ticketId')
      assertTicketControlAuthorized(context, request.actor, ticketId)
      return engine.retryTicket(ticketId)
    }
    case 'reevaluate': {
      const triggerId = requireNonEmpty(request.triggerId, 'triggerId')
      return { reevaluated: engine.reevaluate(triggerId) }
    }
    case 'note': {
      const ticketId = requireNonEmpty(request.ticketId, 'ticketId')
      if (request.text === undefined) {
        throw new HttpError(400, 'badRequest', 'ticketId and text are required')
      }
      return engine.note(ticketId, request.text)
    }
    case 'requestStatus': {
      const ticketId = requireNonEmpty(request.ticketId, 'ticketId')
      return { requested: engine.requestStatus(ticketId) }
    }
  }
}

function createGoalFromRpc(context: BusRpcContext, request: Extract<RpcRequest, { method: 'goals' }>): Goal {
  const { store } = context
  const rawSlug = request.slug ?? (request.title === undefined ? '' : slugifyGoalInput(request.title))
  const slug = requireNonEmpty(rawSlug, 'slug or title')
  if (store.goals.getBySlug(slug)) {
    throw new HttpError(409, 'conflict', `Goal slug already exists: ${slug}`)
  }
  const nowIso = new Date().toISOString()
  const goal: Goal = {
    id: request.id ?? `goal-${randomUUID()}`,
    slug,
    title: request.title ?? slug,
    status: 'active',
    wikiPath: `wiki/goals/${slug}.md`,
    channel: request.channel ?? { source: 'local', thread: { source: 'local', id: `goal:${slug}` } },
    consecutiveFailures: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  }
  context.ensureGoalWikiFile?.(goal)
  return store.goals.create(goal)
}

function updateGoalStatusFromRpc(
  context: BusRpcContext,
  request: Extract<RpcRequest, { method: 'goals' }>,
): GoalCascadeResult {
  const idOrSlug = requireNonEmpty(request.id ?? request.slug, 'id')
  if (!request.status) {
    throw new HttpError(400, 'badRequest', 'status is required')
  }
  const { store, engine } = context
  const status = request.status
  const reason = request.reason ?? `Goal ${status}`
  const nowIso = new Date().toISOString()

  return store.atomic(() => {
    const existing = store.goals.get(idOrSlug) ?? store.goals.getBySlug(idOrSlug)
    if (!existing) {
      throw new HttpError(404, 'notFound', `Unknown goal: ${idOrSlug}`)
    }
    const updated = store.goals.update(buildUpdatedGoalStatus(existing, status, nowIso))
    if (status === 'active') {
      return { goal: updated, disabledCronJobs: [], disabledSources: [], stoppedTicketIds: [] }
    }
    const { disabledCronJobs, disabledSources } = cascadeDisableGoalSources(store, updated.id, 'goal:cascade')
    const stoppedTicketIds: string[] = []
    for (const ticket of store.tickets.list()) {
      if (ticket.goalId !== updated.id || ticket.ended !== undefined) {
        continue
      }
      engine.stopTicket(ticket.id, reason)
      stoppedTicketIds.push(ticket.id)
    }
    if (disabledCronJobs.length > 0 || disabledSources.length > 0) {
      store.afterCommit(() => {
        context.onPolicyOrSourcesChanged?.()
      })
    }
    return { goal: updated, disabledCronJobs, disabledSources, stoppedTicketIds }
  })
}

function handleRpcGoals(context: BusRpcContext, request: Extract<RpcRequest, { method: 'goals' }>): unknown {
  const { store } = context
  switch (request.action) {
    case 'create': {
      return createGoalFromRpc(context, request)
    }
    case 'list': {
      return { items: store.goals.list(request.status === undefined ? undefined : { status: request.status }) }
    }
    case 'get': {
      const idOrSlug = requireNonEmpty(request.id ?? request.slug, 'id')
      const goal = store.goals.get(idOrSlug) ?? store.goals.getBySlug(idOrSlug)
      if (!goal) {
        throw new HttpError(404, 'notFound', `Unknown goal: ${idOrSlug}`)
      }
      return goal
    }
    case 'updateStatus': {
      return updateGoalStatusFromRpc(context, request)
    }
  }
}

export async function dispatchBusRpc(context: BusRpcContext, request: RpcRequest): Promise<unknown> {
  const { engine, store } = context
  const handlers: Record<RpcRequest['method'], () => Promise<unknown> | unknown> = {
    route: () => handleRpcRoute(context, request as Extract<RpcRequest, { method: 'route' }>),
    reply: () => engine.reply((request as Extract<RpcRequest, { method: 'reply' }>).request),
    ack: () => {
      const ackRequest = request as Extract<RpcRequest, { method: 'ack' }>
      return { acked: engine.ack(ackRequest.ticketId, ackRequest.triggerId, ackRequest.text) }
    },
    report: () => {
      const reportRequest = request as Extract<RpcRequest, { method: 'report' }>
      return engine.report(reportRequest.ticketId, reportRequest.report)
    },
    subscription: () => handleRpcSubscription(context, request as Extract<RpcRequest, { method: 'subscription' }>),
    query: () => handleRpcQuery(context, request as Extract<RpcRequest, { method: 'query' }>),
    configure: () => handleRpcConfigure(context, request as Extract<RpcRequest, { method: 'configure' }>),
    policyAction: () => handleRpcPolicyAction(context, request as Extract<RpcRequest, { method: 'policyAction' }>),
    goals: () => handleRpcGoals(context, request as Extract<RpcRequest, { method: 'goals' }>),
    dispatch: () => handleRpcDispatch(context, request as Extract<RpcRequest, { method: 'dispatch' }>),
    hookEvent: async () => {
      const hookRequest = request as Extract<RpcRequest, { method: 'hookEvent' }>
      return context.onHookEvent
        ? await context.onHookEvent(hookRequest.event)
        : { ok: true, handled: false }
    },
    daemonStatus: async () => {
      return context.onDaemonStatus
        ? await context.onDaemonStatus()
        : { status: 'ok', sources: store.sources.list().length }
    },
  }
  return await handlers[request.method]()
}
