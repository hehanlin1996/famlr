import http from 'node:http'
import type { OutboxOutcome, OutboxRow } from '../store/index.ts'
import type {
  PostTriggersResponse,
  RpcRequest,
  TriggerInput,
} from './protocol.ts'

export class BusError extends Error {
  readonly statusCode: number
  readonly code: string
  readonly issues?: unknown

  constructor(statusCode: number, code: string, message: string, issues?: unknown) {
    super(message)
    this.name = 'BusError'
    this.statusCode = statusCode
    this.code = code
    this.issues = issues
  }
}

/**
 * Typed client SDK communicating with BusServer over a local Unix domain socket.
 */
export class BusClient {
  private readonly socketPath: string

  constructor(socketPath: string) {
    this.socketPath = socketPath
  }

  private request<T>(method: string, urlPath: string, body?: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const req = http.request(
        {
          socketPath: this.socketPath,
          path: urlPath,
          method,
          agent: false,
          headers: payload
            ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              }
            : undefined,
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk) => {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
          })
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8')
            let parsed: unknown = null
            if (raw.length > 0) {
              try {
                parsed = JSON.parse(raw) as unknown
              } catch {
                reject(new BusError(res.statusCode ?? 500, 'invalidResponse', raw))
                return
              }
            }
            const status = res.statusCode ?? 500
            if (status >= 400) {
              const errObj = (parsed as { error?: { code?: string; message?: string; issues?: unknown } } | null)?.error
              reject(
                new BusError(
                  status,
                  errObj?.code ?? 'busError',
                  errObj?.message ?? `HTTP ${status}`,
                  errObj?.issues,
                ),
              )
              return
            }
            resolve(parsed as T)
          })
        },
      )
      req.on('error', reject)
      if (payload !== undefined) {
        req.write(payload)
      }
      req.end()
    })
  }

  async submitTriggers(triggers: TriggerInput[]): Promise<PostTriggersResponse> {
    return this.request<PostTriggersResponse>('POST', '/v1/triggers', { triggers })
  }

  async submitTrigger(
    trigger: TriggerInput,
  ): Promise<{ id: string; status: 'stored' | 'duplicate' | 'filtered' }> {
    const res = await this.submitTriggers([trigger])
    return res.results[0]
  }

  async getCursor(sourceId: string): Promise<unknown> {
    const res = await this.request<{ cursor: unknown }>(
      'GET',
      `/v1/sources/${encodeURIComponent(sourceId)}/cursor`,
    )
    return res.cursor ?? null
  }

  async setCursor(sourceId: string, cursor: unknown): Promise<void> {
    await this.request<{ ok: true }>(
      'PUT',
      `/v1/sources/${encodeURIComponent(sourceId)}/cursor`,
      { cursor },
    )
  }

  async claimOutbox(source: string, limit = 10, thread?: string): Promise<OutboxRow[]> {
    const res = await this.request<{ items: OutboxRow[] }>('POST', '/v1/outbox/claim', {
      source,
      limit,
      ...(thread !== undefined ? { thread } : {}),
    })
    return res.items
  }

  async settleOutbox(id: string, outcome: OutboxOutcome): Promise<void> {
    await this.request<{ ok: true }>(
      'POST',
      `/v1/outbox/${encodeURIComponent(id)}/settle`,
      outcome,
    )
  }

  async rpc<T = unknown>(req: RpcRequest): Promise<T> {
    return this.request<T>('POST', '/v1/rpc', req)
  }
}
