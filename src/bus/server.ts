import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import { ZodError } from 'zod'
import {
  DomainError,
  Engine,
  key,
  type DecisionOutcome,
  type PolicyView,
  type Trigger,
} from '../core/index.ts'
import {
  buildPolicyView,
  DurableOutbox,
  PolicyConfigSchema,
  type SourceRecord,
  SqliteStore,
} from '../store/index.ts'
import {
  CursorPutRequestSchema,
  OutboxClaimRequestSchema,
  OutboxOutcomeSchema,
  PostTriggersRequestSchema,
  RpcRequestSchema,
  type RpcRequest,
} from './protocol.ts'

export interface BusServerOptions {
  store: SqliteStore
  outbox: DurableOutbox
  engine: Engine
  policyView?: () => PolicyView
  unlinkStaleSocket?: boolean
  onPolicyOrSourcesChanged?: () => void
  onHookEvent?: (event: Record<string, unknown>) => Promise<unknown> | unknown
  onDaemonStatus?: () => Promise<unknown> | unknown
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

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') {
    return {}
  }
  try {
    return JSON.parse(raw) as unknown
  } catch {
    throw new HttpError(400, 'invalidJson', 'Request body is not valid JSON')
  }
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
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
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res)
    })
  }

  async listen(socketPath: string): Promise<void> {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true })
    if (this.options.unlinkStaleSocket) {
      try {
        fs.unlinkSync(socketPath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err
        }
      }
    }

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        this.server.off('error', onError)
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
      this.server.close((err) => {
        if (err) reject(err)
        else resolve()
      })
      this.server.closeAllConnections?.()
    })
    if (this.socketPath) {
      try {
        fs.unlinkSync(this.socketPath)
      } catch {
        // ignore if already removed
      }
      this.socketPath = undefined
    }
  }

  private resolvePolicyView(): PolicyView {
    if (this.options.policyView) {
      return this.options.policyView()
    }
    const policy = this.options.store.policyVersions.current()?.value ?? PolicyConfigSchema.parse({})
    const sources = new Map<string, SourceRecord>(
      this.options.store.sources.list().map((s) => [s.id, s]),
    )
    return buildPolicyView(policy, sources)
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = req.method ?? 'GET'
      const url = new URL(req.url ?? '/', 'http://localhost')
      const pathname = url.pathname

      if (method === 'POST' && pathname === '/v1/triggers') {
        const raw = await readJsonBody(req)
        const parsed = PostTriggersRequestSchema.parse(raw)
        const list = 'triggers' in parsed ? parsed.triggers : [parsed]
        const policyView = this.resolvePolicyView()
        const now = new Date().toISOString()

        const results = list.map((item) => {
          const derivedOwner = policyView.isOwner(item.actor)
          const trigger: Trigger = {
            id: item.id ?? (item.externalId ? key(item.source, item.externalId) : `trig-${randomUUID()}`),
            source: item.source,
            externalId: item.externalId,
            threads: item.threads,
            actor: item.actor,
            isOwner: item.source === 'local' ? (item.isOwner ?? derivedOwner) : derivedOwner,
            strength: item.strength,
            at: item.at ?? now,
            text: item.text,
            channel: item.channel,
            mode: item.mode,
            meta: item.meta,
          }
          const status = this.options.engine.receive(trigger)
          return { id: trigger.id, status }
        })

        sendJson(res, 200, { results })
        return
      }

      const cursorMatch = /^\/v1\/sources\/([^/]+)\/cursor$/.exec(pathname)
      if (cursorMatch) {
        const sourceId = decodeURIComponent(cursorMatch[1])
        const source = this.options.store.sources.get(sourceId)
        if (!source) {
          throw new HttpError(404, 'notFound', `Unknown source: ${sourceId}`)
        }
        if (method === 'GET') {
          sendJson(res, 200, { cursor: source.cursor ?? null })
          return
        }
        if (method === 'PUT') {
          const body = CursorPutRequestSchema.parse(await readJsonBody(req))
          this.options.store.sources.updateCursor(sourceId, body.cursor)
          sendJson(res, 200, { ok: true })
          return
        }
      }

      if (method === 'POST' && pathname === '/v1/outbox/claim') {
        const body = OutboxClaimRequestSchema.parse(await readJsonBody(req))
        const items = this.options.outbox.claim(body.source, body.limit, body.thread)
        sendJson(res, 200, { items })
        return
      }

      const settleMatch = /^\/v1\/outbox\/([^/]+)\/settle$/.exec(pathname)
      if (method === 'POST' && settleMatch) {
        const id = decodeURIComponent(settleMatch[1])
        const outcome = OutboxOutcomeSchema.parse(await readJsonBody(req))
        const existing = this.options.outbox.status(id)
        if (!existing) {
          throw new HttpError(404, 'notFound', `Unknown outbox message: ${id}`)
        }
        this.options.outbox.settle(id, outcome)
        sendJson(res, 200, { ok: true })
        return
      }

      if (method === 'POST' && pathname === '/v1/rpc') {
        const rpcReq = RpcRequestSchema.parse(await readJsonBody(req))
        const result = await this.dispatchRpc(rpcReq)
        sendJson(res, 200, result)
        return
      }

      throw new HttpError(404, 'notFound', `Route not found: ${method} ${pathname}`)
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.statusCode, { error: { code: err.code, message: err.message } })
        return
      }
      if (err instanceof ZodError) {
        sendJson(res, 400, {
          error: { code: 'badRequest', message: 'Validation failed', issues: err.issues },
        })
        return
      }
      if (err instanceof DomainError) {
        const status = err.code === 'unknownTrigger' || err.code === 'unknownTicket' ? 404 : 409
        sendJson(res, status, { error: { code: err.code, message: err.message } })
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      sendJson(res, 500, { error: { code: 'internalError', message } })
    }
  }

  private async dispatchRpc(req: RpcRequest): Promise<unknown> {
    const { engine, store } = this.options

    switch (req.method) {
      case 'route': {
        if (req.attachTicketId) {
          return engine.attach(req.attachTicketId, req.triggerId, req.note)
        }
        if (!req.outcome) {
          throw new HttpError(400, 'badRequest', 'route requires outcome or attachTicketId')
        }
        const normalizedOutcome = {
          ...req.outcome,
          ...(req.outcome.reasons
            ? {
                reasons: req.outcome.reasons.map(({ message, detail, ...rest }) => ({
                  ...rest,
                  ...(detail !== undefined ? { detail } : message !== undefined ? { detail: message } : {}),
                })),
              }
            : {}),
        }
        return engine.decide(req.triggerId, normalizedOutcome as DecisionOutcome)
      }

      case 'reply': {
        return engine.reply(req.request)
      }

      case 'ack': {
        return { acked: engine.ack(req.ticketId, req.triggerId, req.text) }
      }

      case 'report': {
        return engine.report(req.ticketId, req.report)
      }

      case 'subscription': {
        switch (req.action) {
          case 'unsubscribe':
            if (!req.threadKey) throw new HttpError(400, 'badRequest', 'threadKey is required')
            return { unsubscribed: engine.unsubscribe(req.threadKey) }
          case 'followForContext':
            if (!req.ticketId || !req.thread) {
              throw new HttpError(400, 'badRequest', 'ticketId and thread are required')
            }
            return { followed: engine.followForContext(req.ticketId, req.thread) }
          case 'markUnrelated':
            if (!req.ticketId || !req.threadKey || !req.reason) {
              throw new HttpError(400, 'badRequest', 'ticketId, threadKey, and reason are required')
            }
            engine.markUnrelated(req.ticketId, req.threadKey, req.reason)
            return { ok: true }
          case 'handback':
            if (!req.ticketId || !req.triggerId || !req.reason) {
              throw new HttpError(400, 'badRequest', 'ticketId, triggerId, and reason are required')
            }
            return { handedBack: engine.handback(req.ticketId, req.triggerId, req.reason) }
        }
        break
      }

      case 'query': {
        switch (req.target) {
          case 'tickets':
            return store.query.tickets({ limit: req.limit, offset: req.offset, ended: req.ended })
          case 'triggers':
            return store.query.triggers({ limit: req.limit, offset: req.offset, source: req.source })
          case 'decisions':
            return store.query.decisions({
              limit: req.limit,
              offset: req.offset,
              threadKey: req.threadKey,
            })
          case 'threads':
            return store.query.threads({ limit: req.limit, offset: req.offset })
          case 'ticket': {
            if (!req.id) throw new HttpError(400, 'badRequest', 'id is required')
            const ticket = store.tickets.get(req.id)
            if (!ticket) throw new HttpError(404, 'notFound', `Unknown ticket: ${req.id}`)
            return ticket
          }
          case 'sources':
            return { items: store.sources.list() }
          case 'policy':
            return store.policyVersions.current() ?? null
          case 'outbox':
            return this.options.outbox.list({
              source: req.source,
              limit: req.limit,
              offset: req.offset,
            })
          case 'versions':
            return {
              policy: store.policyVersions.history(req.limit ?? 50),
              sources: store.sourceVersions.history(req.limit ?? 50),
            }
        }
        break
      }

      case 'configure': {
        switch (req.target) {
          case 'policy': {
            if (!req.policy) throw new HttpError(400, 'badRequest', 'policy is required')
            const current = store.policyVersions.current()?.value ?? PolicyConfigSchema.parse({})
            const merged = PolicyConfigSchema.parse({ ...current, ...req.policy })
            const version = store.policyVersions.save(merged, req.actor ?? 'rpc')
            this.options.onPolicyOrSourcesChanged?.()
            return version
          }
          case 'source': {
            if (!req.source) throw new HttpError(400, 'badRequest', 'source is required')
            store.sources.save(req.source)
            store.sourceVersions.save(store.sources.list(), req.actor ?? 'rpc')
            this.options.onPolicyOrSourcesChanged?.()
            return { ok: true, source: req.source }
          }
          case 'deleteSource': {
            if (!req.id) throw new HttpError(400, 'badRequest', 'id is required')
            const deleted = store.sources.delete(req.id)
            if (deleted) {
              store.sourceVersions.save(store.sources.list(), req.actor ?? 'rpc')
            }
            this.options.onPolicyOrSourcesChanged?.()
            return { deleted }
          }
        }
        break
      }

      case 'policyAction': {
        switch (req.action) {
          case 'stopTicket':
            if (!req.ticketId) throw new HttpError(400, 'badRequest', 'ticketId is required')
            return engine.stopTicket(req.ticketId, req.reason)
          case 'retryTicket':
            if (!req.ticketId) throw new HttpError(400, 'badRequest', 'ticketId is required')
            return engine.retryTicket(req.ticketId)
          case 'reevaluate':
            if (!req.triggerId) throw new HttpError(400, 'badRequest', 'triggerId is required')
            return { reevaluated: engine.reevaluate(req.triggerId) }
          case 'note':
            if (!req.ticketId || req.text === undefined) {
              throw new HttpError(400, 'badRequest', 'ticketId and text are required')
            }
            return engine.note(req.ticketId, req.text)
          case 'requestStatus':
            if (!req.ticketId) throw new HttpError(400, 'badRequest', 'ticketId is required')
            return { requested: engine.requestStatus(req.ticketId) }
        }
        break
      }

      case 'hookEvent': {
        if (this.options.onHookEvent) {
          return await this.options.onHookEvent(req.event)
        }
        return { ok: true, handled: false }
      }

      case 'daemonStatus': {
        if (this.options.onDaemonStatus) {
          return await this.options.onDaemonStatus()
        }
        return {
          status: 'ok',
          sources: store.sources.list().length,
        }
      }
    }
  }
}
