import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ChannelReference, Goal, PolicyView, Trigger } from '../core/index.ts'
import type { DurableOutbox, PolicyConfig, SourceRecord, SqliteStore } from '../store/index.ts'
import type { ContextCommandRunner } from './fetch-context.ts'
import type { PendingSourceApproval } from './rpc-approvals.ts'
import type { BusAuthRole, BusRpcContext, BusRpcEngine } from './rpc-handlers.ts'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { ZodError } from 'zod'
import { buildPolicyView, DomainError, key, threadKey } from '../core/index.ts'
import { isBusHttpRouteAllowed } from '../shared/permissions.ts'
import { PolicyConfigSchema } from '../store/index.ts'
import { BUS_ORIGIN_HEADER_NAME } from './client.ts'
import {
  CursorPutRequestSchema,
  OutboxClaimRequestSchema,
  OutboxOutcomeSchema,
  PostTriggersRequestSchema,
  RpcRequestSchema,
} from './protocol.ts'
import {
  dispatchBusRpc,
  HttpError,
  isExecutorAllowedRpc,
  isTokenMatch,
  readJsonBody,
  sendJson,
} from './rpc-handlers.ts'
import { createWikiSaveQueue } from './wiki-save.ts'

export interface BusAuthTokens {
  admin: string
  executor: string
}

export interface BusServerOptions {
  store: SqliteStore
  outbox: DurableOutbox
  engine: BusRpcEngine
  famlrHome?: string
  wikiDir?: string
  resolveAlertChannel?: () => ChannelReference | undefined
  execContextCommand?: ContextCommandRunner
  policyView?: () => PolicyView
  validateRouteDriver?: (driver: string | undefined, policy: PolicyConfig) => string | undefined
  ensureGoalWikiFile?: (goal: Goal) => void
  unlinkStaleSocket?: boolean
  authTokens?: BusAuthTokens
  onPolicyOrSourcesChanged?: () => void
  onHookEvent?: (event: Record<string, unknown>) => Promise<unknown> | unknown
  onDaemonStatus?: () => Promise<unknown> | unknown
  onPluginPanels?: () => Promise<unknown> | unknown
}

const NOT_FOUND_DOMAIN_CODES: ReadonlySet<string> = new Set([
  'unknownTrigger',
  'unknownTicket',
  'unknownInput',
])
const NOT_FOUND_ERROR_CODE = 'notFound'
const UNAUTHORIZED_ERROR_CODE = 'unauthorized'

function noop(): void {}

function isMcpOriginRequest(request: IncomingMessage): boolean {
  const header = request.headers[BUS_ORIGIN_HEADER_NAME]
  const raw = Array.isArray(header) ? header[0] : header
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'mcp'
}

/**
 * Local Unix-socket HTTP JSON bus server exposing trigger intake, source cursors,
 * outbox claim/settle, and typed internal RPCs.
 */
export class BusServer {
  private readonly options: BusServerOptions
  private readonly server: http.Server
  private readonly pendingApprovals = new Map<string, PendingSourceApproval>()
  private readonly enqueueWikiTask = createWikiSaveQueue()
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
      throw new HttpError(404, NOT_FOUND_ERROR_CODE, `Unknown source: ${sourceId}`)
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
      throw new HttpError(404, NOT_FOUND_ERROR_CODE, `Unknown outbox message: ${id}`)
    }
    this.options.outbox.settle(id, outcome)
    sendJson(response, 200, { ok: true })
  }

  private createRpcContext(isMcpOrigin: boolean): BusRpcContext {
    return {
      store: this.options.store,
      outbox: this.options.outbox,
      engine: this.options.engine,
      famlrHome: this.options.famlrHome,
      wikiDir: this.options.wikiDir,
      isMcpOrigin,
      pendingApprovals: this.pendingApprovals,
      enqueueWikiTask: this.enqueueWikiTask,
      resolveAlertChannel: this.options.resolveAlertChannel,
      execContextCommand: this.options.execContextCommand,
      resolvePolicyView: () => this.resolvePolicyView(),
      validateRouteDriver: this.options.validateRouteDriver,
      ensureGoalWikiFile: this.options.ensureGoalWikiFile,
      onPolicyOrSourcesChanged: this.options.onPolicyOrSourcesChanged,
      onHookEvent: this.options.onHookEvent,
      onDaemonStatus: this.options.onDaemonStatus,
      onPluginPanels: this.options.onPluginPanels,
    }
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
      const status = NOT_FOUND_DOMAIN_CODES.has(error.code) ? 404 : 409
      sendJson(response, status, { error: { code: error.code, message: error.message } })
      return
    }
    sendJson(response, 500, { error: { code: 'internalError', message: 'Internal server error' } })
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
      throw new HttpError(401, UNAUTHORIZED_ERROR_CODE, 'Missing or invalid bearer token')
    }
    if (isTokenMatch(token, authTokens.admin)) {
      return 'admin'
    }
    if (isTokenMatch(token, authTokens.executor)) {
      return 'executor'
    }
    throw new HttpError(401, UNAUTHORIZED_ERROR_CODE, 'Invalid bearer token')
  }

  private assertRouteAllowed(authRole: BusAuthRole, method: string, pathname: string): void {
    if (!isBusHttpRouteAllowed(authRole, method, pathname)) {
      throw new HttpError(403, 'forbidden', `Executor token is not authorized for ${method} ${pathname}`)
    }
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
      const rpcContext = this.createRpcContext(isMcpOriginRequest(request))
      sendJson(response, 200, await dispatchBusRpc(rpcContext, rpcRequest))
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

      this.assertRouteAllowed(authRole, method, pathname)

      if (method === 'POST' && await this.handlePostRoute({ pathname, request, response, authRole })) {
        return
      }

      const cursorMatch = /^\/v1\/sources\/([^/]+)\/cursor$/.exec(pathname)
      if (cursorMatch && await this.handleSourceCursor(decodeURIComponent(cursorMatch[1]), request, response)) {
        return
      }

      throw new HttpError(404, NOT_FOUND_ERROR_CODE, `Route not found: ${method} ${pathname}`)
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
