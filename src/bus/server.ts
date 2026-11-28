import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DriverKind } from '../agent/driver.ts'
import type {
  DecisionOutcome,
  Engine,
  Goal,
  PolicyView,
  Trigger,
} from '../core/index.ts'
import type {
  DurableOutbox,
  GoalCascadeResult,
  SourceRecord,
  SqliteStore,
} from '../store/index.ts'
import type { RpcRequest } from './protocol.ts'
import { Buffer } from 'node:buffer'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { ZodError } from 'zod'
import {
  asDriverKind,
  detectInstalledDrivers,
  resolveAvailableExecutorDrivers,
} from '../agent/driver.ts'
import {
  DomainError,
  key,
  threadKey,
} from '../core/index.ts'
import {
  buildPolicyView,
  buildUpdatedGoalStatus,
  cascadeDisableGoalSources,
  mergePolicyConfig,
  PolicyConfigSchema,
} from '../store/index.ts'
import {
  CursorPutRequestSchema,
  OutboxClaimRequestSchema,
  OutboxOutcomeSchema,
  PostTriggersRequestSchema,

  RpcRequestSchema,
} from './protocol.ts'

function formatAvailableList(available: DriverKind[]): string {
  return available.length > 0 ? available.join(', ') : 'none'
}

export interface BusAuthTokens {
  admin: string
  executor: string
}

export interface BusServerOptions {
  store: SqliteStore
  outbox: DurableOutbox
  engine: Engine
  wikiDir?: string
  policyView?: () => PolicyView
  detectInstalledDrivers?: () => ReadonlySet<DriverKind>
  unlinkStaleSocket?: boolean
  authTokens?: BusAuthTokens
  onPolicyOrSourcesChanged?: () => void
  onHookEvent?: (event: Record<string, unknown>) => Promise<unknown> | unknown
  onDaemonStatus?: () => Promise<unknown> | unknown
}

type BusAuthRole = 'admin' | 'executor'

function isTokenMatch(a: string, b: string): boolean {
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

function isExecutorAllowedRpc(rpcRequest: RpcRequest): boolean {
  if (EXECUTOR_ALLOWED_RPC_METHODS.has(rpcRequest.method)) {
    return true
  }
  return rpcRequest.method === 'subscription' && rpcRequest.action !== 'unsubscribe'
}

class HttpError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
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

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

function noop(): void {}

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

function ensureGoalWikiFile(wikiDirectory: string | undefined, goal: Goal): void {
  if (wikiDirectory === undefined || wikiDirectory === '') {
    return
  }
  const targetPath = path.join(wikiDirectory, goal.wikiPath)
  if (fs.existsSync(targetPath)) {
    return
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  const content = [
    `# ${goal.title}`,
    '',
    `- Goal ID: ${goal.id}`,
    `- Status: ${goal.status}`,
    `- Created: ${goal.createdAt}`,
    '',
    '## Objective',
    '',
    '## Acceptance / Stop Conditions',
    '',
    '## Progress Log',
    '',
  ].join('\n')
  fs.writeFileSync(targetPath, content, 'utf8')
}

/**
 * Local Unix-socket HTTP JSON bus server exposing trigger intake, source cursors,
 * outbox claim/settle, and typed internal RPCs.
 */
export class BusServer {
  private readonly options: BusServerOptions
  private readonly server: http.Server
  private socketPath?: string

  constructor(options: BusServerOptions) {
    this.options = options
    this.server = http.createServer((request, response) => {
      void this.handleRequest(request, response)
    })
  }

  private resolvePolicyView(): PolicyView {
    if (this.options.policyView) {
      return this.options.policyView()
    }
    const current = this.options.store.policyVersions.current()
    const policy = current?.value ?? PolicyConfigSchema.parse({})
    const revision = current?.revision ?? 1
    const sources = new Map<string, SourceRecord>(
      this.options.store.sources.list().map(s => [s.id, s]),
    )
    return buildPolicyView(policy, sources, revision)
  }

  private hasOwnThreadTickets(trigger: Trigger): boolean {
    return trigger.threads.some((reference) => {
      const thread = this.options.store.threads.get(threadKey(reference))
      if (!thread) {
        return false
      }
      const contextSet = new Set(thread.context)
      return thread.subscriptions.some((ticketId) => {
        if (contextSet.has(ticketId)) {
          return false
        }
        const ticket = this.options.store.tickets.get(ticketId)
        return ticket !== undefined && !(ticket.ended?.reason === 'stopped' || ticket.ended?.byOwner === true)
      })
    })
  }

  private resolveEffectiveTriggerMode(trigger: Trigger, policyView: PolicyView): string {
    if (trigger.mode !== undefined) {
      return trigger.mode
    }
    const gate = policyView.gate(trigger, {
      hasOwnTickets: this.hasOwnThreadTickets(trigger),
    })
    return gate.allow ? gate.mode : policyView.sourceMode(trigger.source)
  }

  private hasOwnDispositionFanout(disposition: ReturnType<BusServerOptions['store']['triggers']['getDisposition']>): boolean {
    const fanout = disposition?.fanout ?? []
    const contextSet = new Set(disposition?.context)
    return fanout.some(id => !contextSet.has(id))
  }

  private computeShouldReact(
    trigger: Trigger,
    status: 'stored' | 'duplicate' | 'filtered',
    policyView: PolicyView,
  ): boolean {
    if (status !== 'stored' || trigger.human === false || trigger.meta.cardAction !== undefined) {
      return false
    }
    const disposition = this.options.store.triggers.getDisposition(trigger.id)
    if (this.hasOwnDispositionFanout(disposition)) {
      return true
    }
    if (disposition?.evalId === undefined || disposition.evalId === '') {
      return false
    }
    return this.resolveEffectiveTriggerMode(trigger, policyView) !== 'observe'
  }

  private buildTriggerFromInput(
    item: ReturnType<typeof PostTriggersRequestSchema.parse> extends infer R
      ? R extends { triggers: Array<infer T> } ? T : never
      : never,
    policyView: PolicyView,
    now: string,
  ): Trigger {
    const isDerivedOwner = policyView.isOwner(item.actor)
    const fallbackId = item.externalId !== undefined && item.externalId !== ''
      ? key(item.source, item.externalId)
      : `trig-${randomUUID()}`
    return {
      id: item.id ?? fallbackId,
      source: item.source,
      externalId: item.externalId,
      threads: item.threads,
      actor: item.actor,
      isOwner: item.source === 'local' ? (item.isOwner ?? isDerivedOwner) : isDerivedOwner,
      strength: item.strength,
      ...(item.addressed !== undefined && { addressed: item.addressed }),
      ...(item.human !== undefined && { human: item.human }),
      ...(item.scope !== undefined && { scope: item.scope }),
      at: item.at ?? now,
      text: item.text,
      channel: item.channel,
      mode: item.mode,
      meta: item.meta,
    }
  }

  private async handlePostTriggers(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const raw = await readJsonBody(request)
    const parsed = PostTriggersRequestSchema.parse(raw)
    const list = 'triggers' in parsed ? parsed.triggers : [parsed]
    const policyView = this.resolvePolicyView()
    const now = new Date().toISOString()

    const results = list.map((item) => {
      const trigger = this.buildTriggerFromInput(item, policyView, now)
      const status = this.options.engine.receive(trigger)
      const shouldReact = this.computeShouldReact(trigger, status, policyView)
      return { id: trigger.id, status, ...(shouldReact && { shouldReact: true }) }
    })

    sendJson(response, 200, { results })
  }

  private async handleSourceCursor(
    sourceId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<boolean> {
    const method = request.method ?? 'GET'
    const source = this.options.store.sources.get(sourceId)
    if (!source) {
      throw new HttpError(404, 'notFound', `Unknown source: ${sourceId}`)
    }
    if (method === 'GET') {
      sendJson(response, 200, { cursor: source.cursor ?? null })
      return true
    }
    if (method === 'PUT') {
      const body = CursorPutRequestSchema.parse(await readJsonBody(request))
      this.options.store.sources.updateCursor(sourceId, body.cursor)
      sendJson(response, 200, { ok: true })
      return true
    }
    return false
  }

  private async handleOutboxClaim(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = OutboxClaimRequestSchema.parse(await readJsonBody(request))
    const items = this.options.outbox.claim(body.source, body.limit, body.thread)
    sendJson(response, 200, { items })
  }

  private async handleOutboxSettle(id: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const outcome = OutboxOutcomeSchema.parse(await readJsonBody(request))
    const existing = this.options.outbox.status(id)
    if (!existing) {
      throw new HttpError(404, 'notFound', `Unknown outbox message: ${id}`)
    }
    this.options.outbox.settle(id, outcome)
    sendJson(response, 200, { ok: true })
  }

  private assertDefaultDriverEnabled(
    policy: ReturnType<typeof PolicyConfigSchema.parse>,
    available: DriverKind[],
  ): void {
    const defaultKind = asDriverKind(policy.defaultExecutorDriver) ?? 'claude'
    if (policy.executorDrivers?.[defaultKind]?.enabled === false) {
      throw new HttpError(400, 'invalidDriver', `Default driver "${defaultKind}" is disabled. Available drivers: ${formatAvailableList(available)}`)
    }
  }

  private validateRouteDriver(driver: string | undefined): void {
    const policy = this.options.store.policyVersions.current()?.value ?? PolicyConfigSchema.parse({})
    const detectInstalled = this.options.detectInstalledDrivers ?? detectInstalledDrivers
    const available = resolveAvailableExecutorDrivers(policy, detectInstalled())
    if (driver === undefined) {
      this.assertDefaultDriverEnabled(policy, available)
      return
    }
    const kind = asDriverKind(driver)
    if (kind === undefined || !available.includes(kind)) {
      throw new HttpError(400, 'invalidDriver', `Driver "${driver}" is not available. Available drivers: ${formatAvailableList(available)}`)
    }
  }

  private async handleRpcRoute(request: Extract<RpcRequest, { method: 'route' }>): Promise<unknown> {
    const { engine } = this.options
    if (request.attachTicketId !== undefined && request.attachTicketId !== '') {
      return engine.attach(request.attachTicketId, request.triggerId, request.note)
    }
    if (!request.outcome) {
      throw new HttpError(400, 'badRequest', 'route requires outcome or attachTicketId')
    }
    if (request.outcome.kind === 'accept') {
      this.validateRouteDriver(request.outcome.driver)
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

  private handleRpcSubscription(request: Extract<RpcRequest, { method: 'subscription' }>): unknown {
    const { engine } = this.options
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

  private queryTicketById(rawId: string | undefined): unknown {
    const id = requireNonEmpty(rawId, 'id')
    const ticket = this.options.store.tickets.get(id)
    if (!ticket) {
      throw new HttpError(404, 'notFound', `Unknown ticket: ${id}`)
    }
    return ticket
  }

  private queryVersions(limit = 50): unknown {
    return {
      policy: this.options.store.policyVersions.history(limit),
      sources: this.options.store.sourceVersions.history(limit),
    }
  }

  private handleRpcQuery(request: Extract<RpcRequest, { method: 'query' }>): unknown {
    const { store } = this.options
    const handlers: Record<Extract<RpcRequest, { method: 'query' }>['target'], () => unknown> = {
      tickets: () => store.query.tickets({ limit: request.limit, offset: request.offset, ended: request.ended }),
      triggers: () => store.query.triggers({ limit: request.limit, offset: request.offset, source: request.source }),
      decisions: () => store.query.decisions({
        limit: request.limit,
        offset: request.offset,
        threadKey: request.threadKey,
      }),
      threads: () => store.query.threads({ limit: request.limit, offset: request.offset }),
      ticket: () => this.queryTicketById(request.id),
      sources: () => ({ items: store.sources.list() }),
      policy: () => store.policyVersions.current() ?? null,
      outbox: () => this.options.outbox.list({
        source: request.source,
        limit: request.limit,
        offset: request.offset,
      }),
      versions: () => this.queryVersions(request.limit),
    }
    return handlers[request.target]()
  }

  private configurePolicy(request: Extract<RpcRequest, { method: 'configure' }>): unknown {
    if (!request.policy) {
      throw new HttpError(400, 'badRequest', 'policy is required')
    }
    const { store } = this.options
    const current = store.policyVersions.current()?.value ?? PolicyConfigSchema.parse({})
    const merged = mergePolicyConfig(current, request.policy)
    const version = store.policyVersions.save(merged, request.actor ?? 'rpc')
    this.options.onPolicyOrSourcesChanged?.()
    return version
  }

  private configureSource(request: Extract<RpcRequest, { method: 'configure' }>): unknown {
    if (!request.source) {
      throw new HttpError(400, 'badRequest', 'source is required')
    }
    const { store } = this.options
    store.sources.save(request.source)
    store.sourceVersions.save(store.sources.list(), request.actor ?? 'rpc')
    this.options.onPolicyOrSourcesChanged?.()
    return { ok: true, source: request.source }
  }

  private deleteConfiguredSource(request: Extract<RpcRequest, { method: 'configure' }>): unknown {
    const id = requireNonEmpty(request.id, 'id')
    const { store } = this.options
    const isDeleted = store.sources.delete(id)
    if (isDeleted) {
      store.sourceVersions.save(store.sources.list(), request.actor ?? 'rpc')
    }
    this.options.onPolicyOrSourcesChanged?.()
    return { deleted: isDeleted }
  }

  private handleRpcConfigure(request: Extract<RpcRequest, { method: 'configure' }>): unknown {
    switch (request.target) {
      case 'policy': {
        return this.configurePolicy(request)
      }
      case 'source': {
        return this.configureSource(request)
      }
      case 'deleteSource': {
        return this.deleteConfiguredSource(request)
      }
    }
  }

  private assertTicketControlAuthorized(
    actor: Extract<RpcRequest, { method: 'policyAction' }>['actor'],
    ticketId: string,
  ): void {
    if (!actor || actor.id.trim() === '' || actor.source.trim() === '') {
      throw new HttpError(403, 'forbidden', 'actor is required to control this ticket')
    }
    const ticket = this.options.store.tickets.get(ticketId)
    if (!this.resolvePolicyView().canControlTicket(actor, ticket)) {
      throw new HttpError(403, 'forbidden', 'Actor is not authorized to control this ticket')
    }
  }

  private handleRpcPolicyAction(request: Extract<RpcRequest, { method: 'policyAction' }>): unknown {
    const { engine } = this.options
    switch (request.action) {
      case 'stopTicket': {
        const ticketId = requireNonEmpty(request.ticketId, 'ticketId')
        this.assertTicketControlAuthorized(request.actor, ticketId)
        return engine.stopTicket(ticketId, request.reason)
      }
      case 'retryTicket': {
        const ticketId = requireNonEmpty(request.ticketId, 'ticketId')
        this.assertTicketControlAuthorized(request.actor, ticketId)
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

  private createGoalFromRpc(request: Extract<RpcRequest, { method: 'goals' }>): Goal {
    const { store } = this.options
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
    ensureGoalWikiFile(this.options.wikiDir, goal)
    return store.goals.create(goal)
  }

  private updateGoalStatusFromRpc(request: Extract<RpcRequest, { method: 'goals' }>): GoalCascadeResult {
    const idOrSlug = requireNonEmpty(request.id ?? request.slug, 'id')
    if (!request.status) {
      throw new HttpError(400, 'badRequest', 'status is required')
    }
    const { store, engine } = this.options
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
          this.options.onPolicyOrSourcesChanged?.()
        })
      }
      return { goal: updated, disabledCronJobs, disabledSources, stoppedTicketIds }
    })
  }

  private handleRpcGoals(request: Extract<RpcRequest, { method: 'goals' }>): unknown {
    const { store } = this.options
    switch (request.action) {
      case 'create': {
        return this.createGoalFromRpc(request)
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
        return this.updateGoalStatusFromRpc(request)
      }
    }
  }

  private async dispatchRpc(request: RpcRequest): Promise<unknown> {
    const { engine, store } = this.options
    const handlers: Record<RpcRequest['method'], () => Promise<unknown> | unknown> = {
      route: async () => this.handleRpcRoute(request as Extract<RpcRequest, { method: 'route' }>),
      reply: () => engine.reply((request as Extract<RpcRequest, { method: 'reply' }>).request),
      ack: () => {
        const ackRequest = request as Extract<RpcRequest, { method: 'ack' }>
        return { acked: engine.ack(ackRequest.ticketId, ackRequest.triggerId, ackRequest.text) }
      },
      report: () => {
        const reportRequest = request as Extract<RpcRequest, { method: 'report' }>
        return engine.report(reportRequest.ticketId, reportRequest.report)
      },
      subscription: () => this.handleRpcSubscription(request as Extract<RpcRequest, { method: 'subscription' }>),
      query: () => this.handleRpcQuery(request as Extract<RpcRequest, { method: 'query' }>),
      configure: () => this.handleRpcConfigure(request as Extract<RpcRequest, { method: 'configure' }>),
      policyAction: () => this.handleRpcPolicyAction(request as Extract<RpcRequest, { method: 'policyAction' }>),
      goals: () => this.handleRpcGoals(request as Extract<RpcRequest, { method: 'goals' }>),
      hookEvent: async () => {
        const hookRequest = request as Extract<RpcRequest, { method: 'hookEvent' }>
        return this.options.onHookEvent
          ? await this.options.onHookEvent(hookRequest.event)
          : { ok: true, handled: false }
      },
      daemonStatus: async () => {
        return this.options.onDaemonStatus
          ? await this.options.onDaemonStatus()
          : { status: 'ok', sources: store.sources.list().length }
      },
    }
    return await handlers[request.method]()
  }

  private sendError(response: ServerResponse, error: unknown): void {
    if (error instanceof HttpError) {
      sendJson(response, error.statusCode, { error: { code: error.code, message: error.message } })
      return
    }
    if (error instanceof ZodError) {
      sendJson(response, 400, {
        error: { code: 'badRequest', message: 'Validation failed', issues: error.issues },
      })
      return
    }
    if (error instanceof DomainError) {
      const status = error.code === 'unknownTrigger' || error.code === 'unknownTicket' ? 404 : 409
      sendJson(response, status, { error: { code: error.code, message: error.message } })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    sendJson(response, 500, { error: { code: 'internalError', message } })
  }

  private resolveAuthRole(request: IncomingMessage): BusAuthRole {
    const { authTokens } = this.options
    if (!authTokens) {
      return 'admin'
    }
    const header = request.headers.authorization
    const match = typeof header === 'string' ? /^Bearer\s+(\S+)$/i.exec(header.trim()) : null
    const token = match?.[1]
    if (token === undefined || token === '') {
      throw new HttpError(401, 'unauthorized', 'Missing or invalid bearer token')
    }
    if (isTokenMatch(token, authTokens.admin)) {
      return 'admin'
    }
    if (isTokenMatch(token, authTokens.executor)) {
      return 'executor'
    }
    throw new HttpError(401, 'unauthorized', 'Invalid bearer token')
  }

  private assertExecutorRouteAllowed(authRole: BusAuthRole, method: string, pathname: string): void {
    if (authRole !== 'executor') {
      return
    }
    if (method === 'POST' && (pathname === '/v1/rpc' || pathname === '/v1/hooks')) {
      return
    }
    throw new HttpError(403, 'forbidden', `Executor token is not authorized for ${method} ${pathname}`)
  }

  private async handlePostRoute(
    context: {
      pathname: string
      request: IncomingMessage
      response: ServerResponse
      authRole: BusAuthRole
    },
  ): Promise<boolean> {
    const { pathname, request, response, authRole } = context
    if (pathname === '/v1/triggers') {
      await this.handlePostTriggers(request, response)
      return true
    }
    if (pathname === '/v1/outbox/claim') {
      await this.handleOutboxClaim(request, response)
      return true
    }
    if (pathname === '/v1/rpc') {
      const rpcRequest = RpcRequestSchema.parse(await readJsonBody(request))
      if (authRole === 'executor' && !isExecutorAllowedRpc(rpcRequest)) {
        throw new HttpError(403, 'forbidden', `Executor token is not authorized for RPC method "${rpcRequest.method}"`)
      }
      sendJson(response, 200, await this.dispatchRpc(rpcRequest))
      return true
    }
    const settleMatch = /^\/v1\/outbox\/([^/]+)\/settle$/.exec(pathname)
    if (settleMatch) {
      await this.handleOutboxSettle(decodeURIComponent(settleMatch[1]), request, response)
      return true
    }
    return false
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const authRole = this.resolveAuthRole(request)
      const method = request.method ?? 'GET'
      const url = new URL(request.url ?? '/', 'http://localhost')
      const pathname = url.pathname

      this.assertExecutorRouteAllowed(authRole, method, pathname)

      if (method === 'POST' && await this.handlePostRoute({ pathname, request, response, authRole })) {
        return
      }

      const cursorMatch = /^\/v1\/sources\/([^/]+)\/cursor$/.exec(pathname)
      if (cursorMatch && await this.handleSourceCursor(decodeURIComponent(cursorMatch[1]), request, response)) {
        return
      }

      throw new HttpError(404, 'notFound', `Route not found: ${method} ${pathname}`)
    }
    catch (error) {
      this.sendError(response, error)
    }
  }

  async listen(socketPath: string): Promise<void> {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true })
    if (this.options.unlinkStaleSocket) {
      try {
        fs.unlinkSync(socketPath)
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error
        }
      }
    }

    await new Promise<void>((resolve, reject) => {
      let onListening: () => void = noop
      const onError = (error: Error): void => {
        this.server.off('listening', onListening)
        reject(error)
      }
      onListening = (): void => {
        this.server.off('error', onError)
        fs.chmodSync(socketPath, 0o600)
        this.socketPath = socketPath
        resolve()
      }
      this.server.once('error', onError)
      this.server.once('listening', onListening)
      this.server.listen(socketPath)
    })
  }

  async close(): Promise<void> {
    if (!this.server.listening) {
      return
    }
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error)
          reject(error)
        else resolve()
      })
      this.server.closeAllConnections?.()
    })
    if (this.socketPath !== undefined) {
      try {
        fs.unlinkSync(this.socketPath)
      }
      catch {
        // ignore if already removed
      }
      this.socketPath = undefined
    }
  }
}
