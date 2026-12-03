import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  ChannelReference,
  Decision,
  Engine,
  Goal,
  PolicyView,
  ReplyRequest,
  Ticket,
  WorkerReport,
} from '../core/index.ts'
import type { DurableOutbox, GoalCascadeResult, PolicyConfig, SqliteStore } from '../store/index.ts'
import type { ContextCommandRunner } from './fetch-context.ts'
import type { RpcRequest } from './protocol.ts'
import type { PendingSourceApproval } from './rpc-approvals.ts'
import type { CandidateDecisionRpcInput } from './rpc-candidate-handback.ts'
import type { WikiTaskQueue } from './wiki-save.ts'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { latestAssignment } from '../core/index.ts'
import { isBusRpcAllowed, isConstantTimeTokenMatch } from '../shared/permissions.ts'
import { buildUpdatedGoalStatus, cascadeDisableGoalSources, queryTraceOnDatabase } from '../store/index.ts'
import { handleRpcFetchContext } from './fetch-context.ts'
import { handleRpcConfigure } from './rpc-approvals.ts'
import { handleRpcDecideCandidate, handleRpcHandback, handleRpcRoute } from './rpc-candidate-handback.ts'
import { handleRpcDispatch } from './rpc-dispatch.ts'
import { handleRpcWikiSave } from './wiki-save.ts'

export type { BusAuthRole } from '../shared/permissions.ts'
export type { CandidateDecisionRpcInput } from './rpc-candidate-handback.ts'

export interface OutboundAttachmentPayload {
  path: string
  kind?: 'image' | 'file'
  name?: string
}

interface ExtendedReplyRequest extends ReplyRequest {
  assignmentId?: string
  attachments?: OutboundAttachmentPayload[]
  card?: Record<string, unknown>
}

interface ExtendedWorkerReport extends WorkerReport {
  attachments?: OutboundAttachmentPayload[]
  card?: Record<string, unknown>
}

export type BusRpcEngine = Omit<Engine, 'decideCandidate' | 'handbackByInput'> & {
  decideCandidate?: (options: {
    evalId: string
    triggerId: string
    decision: CandidateDecisionRpcInput
  }) => Decision | Ticket
  handbackByInput?: (options: {
    ticketId: string
    inputId: string
    reason: string
    scopeRelation?: 'handback_to_main' | 'ignore_unrelated'
  }) => { handedBack: boolean, triggerId?: string }
}

export interface BusRpcContext {
  store: SqliteStore
  outbox: DurableOutbox
  engine: BusRpcEngine
  famlrHome?: string
  wikiDir?: string
  isMcpOrigin?: boolean
  pendingApprovals?: Map<string, PendingSourceApproval>
  enqueueWikiTask?: WikiTaskQueue
  resolveAlertChannel?: () => ChannelReference | undefined
  execContextCommand?: ContextCommandRunner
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
  return isConstantTimeTokenMatch(a, b)
}

export function isExecutorAllowedRpc(rpcRequest: RpcRequest): boolean {
  const action = 'action' in rpcRequest && typeof rpcRequest.action === 'string'
    ? rpcRequest.action
    : undefined
  return isBusRpcAllowed('executor', { method: rpcRequest.method, action })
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

const BAD_REQUEST_CODE = 'badRequest'
const NOT_FOUND_CODE = 'notFound'
const TICKET_ID_FIELD = 'ticketId'
const THREAD_KEY_FIELD = 'threadKey'
const TRIGGER_ID_FIELD = 'triggerId'
const REASON_FIELD = 'reason'

function requireNonEmpty(value: string | undefined, label: string): string {
  if (value === undefined || value === '') {
    throw new HttpError(400, BAD_REQUEST_CODE, `${label} is required`)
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

function handleRpcSubscription(
  context: BusRpcContext,
  request: Extract<RpcRequest, { method: 'subscription' }>,
): unknown {
  const { engine } = context
  switch (request.action) {
    case 'unsubscribe': {
      const threadKeyValue = requireNonEmpty(request.threadKey, THREAD_KEY_FIELD)
      return { unsubscribed: engine.unsubscribe(threadKeyValue) }
    }
    case 'followForContext': {
      const ticketId = requireNonEmpty(request.ticketId, TICKET_ID_FIELD)
      if (!request.thread) {
        throw new HttpError(400, BAD_REQUEST_CODE, 'ticketId and thread are required')
      }
      return { followed: engine.followForContext(ticketId, request.thread) }
    }
    case 'markUnrelated': {
      const ticketId = requireNonEmpty(request.ticketId, TICKET_ID_FIELD)
      const threadKeyValue = requireNonEmpty(request.threadKey, THREAD_KEY_FIELD)
      const reason = requireNonEmpty(request.reason, REASON_FIELD)
      engine.markUnrelated(ticketId, threadKeyValue, reason)
      return { ok: true }
    }
    case 'handback': {
      const ticketId = requireNonEmpty(request.ticketId, TICKET_ID_FIELD)
      const triggerId = requireNonEmpty(request.triggerId, TRIGGER_ID_FIELD)
      const reason = requireNonEmpty(request.reason, REASON_FIELD)
      return { handedBack: engine.handback(ticketId, triggerId, reason) }
    }
  }
}

type CompactableTicket = Ticket & {
  deliveryMode?: 'engine_auto' | 'main_review'
}

function resolveTicketStatusLabel(ticket: Ticket): string {
  if (ticket.ended !== undefined) {
    return ticket.ended.reason
  }
  const latest = latestAssignment(ticket)
  return latest?.report?.state ?? latest?.state ?? 'queued'
}

function resolveCompactDeliveryMode(ticket: CompactableTicket): 'engine_auto' | 'main_review' {
  if (ticket.deliveryMode !== undefined) {
    return ticket.deliveryMode
  }
  return ticket.goalId !== undefined || ticket.parentTicketId !== undefined ? 'main_review' : 'engine_auto'
}

function toCompactTicketItem(ticket: CompactableTicket): Record<string, unknown> {
  return {
    id: ticket.id,
    slug: ticket.slug,
    title: ticket.title,
    status: resolveTicketStatusLabel(ticket),
    deliveryMode: resolveCompactDeliveryMode(ticket),
    goalId: ticket.goalId,
    parentTicketId: ticket.parentTicketId,
    ended: ticket.ended,
    updatedAt: ticket.updatedAt,
  }
}

function handleRpcQuery(context: BusRpcContext, request: Extract<RpcRequest, { method: 'query' }>): unknown {
  const { store, outbox } = context
  const handlers: Record<Extract<RpcRequest, { method: 'query' }>['target'], () => unknown> = {
    tickets: () => {
      const page = store.query.tickets({ limit: request.limit, offset: request.offset, ended: request.ended })
      if (request.compact === true) {
        return {
          items: page.items.map(ticket => toCompactTicketItem(ticket)),
          total: page.total,
        }
      }
      return page
    },
    triggers: () => store.query.triggers({
      limit: request.limit,
      offset: request.offset,
      source: request.source,
      threadId: request.threadId,
    }),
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
        throw new HttpError(404, NOT_FOUND_CODE, `Unknown ticket: ${id}`)
      }
      return ticket
    },
    sources: () => ({ items: store.sources.list() }),
    policy: () => store.policyVersions.current() ?? null,
    outbox: () => outbox.list({
      source: request.source,
      channelKey: request.channelKey,
      excludeWithdrawn: request.excludeWithdrawn,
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
      const ticketId = requireNonEmpty(request.ticketId, TICKET_ID_FIELD)
      assertTicketControlAuthorized(context, request.actor, ticketId)
      return engine.stopTicket(ticketId, request.reason)
    }
    case 'retryTicket': {
      const ticketId = requireNonEmpty(request.ticketId, TICKET_ID_FIELD)
      assertTicketControlAuthorized(context, request.actor, ticketId)
      return engine.retryTicket(ticketId)
    }
    case 'reevaluate': {
      const triggerId = requireNonEmpty(request.triggerId, TRIGGER_ID_FIELD)
      return { reevaluated: engine.reevaluate(triggerId) }
    }
    case 'note': {
      const ticketId = requireNonEmpty(request.ticketId, TICKET_ID_FIELD)
      if (request.text === undefined) {
        throw new HttpError(400, BAD_REQUEST_CODE, 'ticketId and text are required')
      }
      return engine.note(ticketId, request.text)
    }
    case 'requestStatus': {
      const ticketId = requireNonEmpty(request.ticketId, TICKET_ID_FIELD)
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
    throw new HttpError(400, BAD_REQUEST_CODE, 'status is required')
  }
  const { store, engine } = context
  const status = request.status
  const reason = request.reason ?? `Goal ${status}`
  const nowIso = new Date().toISOString()

  return store.atomic(() => {
    const existing = store.goals.get(idOrSlug) ?? store.goals.getBySlug(idOrSlug)
    if (!existing) {
      throw new HttpError(404, NOT_FOUND_CODE, `Unknown goal: ${idOrSlug}`)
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
        throw new HttpError(404, NOT_FOUND_CODE, `Unknown goal: ${idOrSlug}`)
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
    decideCandidate: () => handleRpcDecideCandidate(context, request as Extract<RpcRequest, { method: 'decideCandidate' }>),
    route: () => handleRpcRoute(context, request as Extract<RpcRequest, { method: 'route' }>),
    reply: () => {
      const replyRequest: ExtendedReplyRequest = (request as Extract<RpcRequest, { method: 'reply' }>).request
      return engine.reply(replyRequest)
    },
    ack: () => {
      const ackRequest = request as Extract<RpcRequest, { method: 'ack' }>
      return { acked: engine.ack(ackRequest.ticketId, ackRequest.triggerId, ackRequest.text) }
    },
    report: () => {
      const reportRequest = request as Extract<RpcRequest, { method: 'report' }>
      const reportPayload: ExtendedWorkerReport = reportRequest.report
      return engine.report(reportRequest.ticketId, reportPayload)
    },
    handback: () => handleRpcHandback(context, request as Extract<RpcRequest, { method: 'handback' }>),
    subscription: () => handleRpcSubscription(context, request as Extract<RpcRequest, { method: 'subscription' }>),
    query: () => handleRpcQuery(context, request as Extract<RpcRequest, { method: 'query' }>),
    configure: () => handleRpcConfigure(context, request as Extract<RpcRequest, { method: 'configure' }>),
    policyAction: () => handleRpcPolicyAction(context, request as Extract<RpcRequest, { method: 'policyAction' }>),
    goals: () => handleRpcGoals(context, request as Extract<RpcRequest, { method: 'goals' }>),
    dispatch: () => handleRpcDispatch(context, request as Extract<RpcRequest, { method: 'dispatch' }>),
    wikiSave: async () => handleRpcWikiSave(context, request as Extract<RpcRequest, { method: 'wikiSave' }>),
    fetchContext: async () => handleRpcFetchContext(context, (request as Extract<RpcRequest, { method: 'fetchContext' }>).request),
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
