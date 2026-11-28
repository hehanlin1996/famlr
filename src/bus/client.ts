import type { ChannelReference, Goal, GoalStatus } from '../core/index.ts'
import type { GoalCascadeResult, OutboxOutcome, OutboxRow } from '../store/index.ts'
import type {
  PostTriggersResponse,
  RpcRequest,
  TriggerInput,
} from './protocol.ts'
import { Buffer } from 'node:buffer'
import http from 'node:http'

export interface BusErrorDetails {
  code: string
  message: string
  issues?: unknown
}

export class BusError extends Error {
  readonly statusCode: number
  readonly code: string
  readonly issues?: unknown

  constructor(statusCode: number, details: BusErrorDetails) {
    super(details.message)
    this.name = 'BusError'
    this.statusCode = statusCode
    this.code = details.code
    this.issues = details.issues
  }
}

function parseResponsePayload<T>(statusCode: number, raw: string): T {
  let parsed: unknown = null
  if (raw.length > 0) {
    try {
      parsed = JSON.parse(raw) as unknown
    }
    catch {
      throw new BusError(statusCode, { code: 'invalidResponse', message: raw })
    }
  }
  if (statusCode >= 400) {
    const errorObject = (parsed as { error?: { code?: string, message?: string, issues?: unknown } } | null)?.error
    throw new BusError(statusCode, {
      code: errorObject?.code ?? 'busError',
      message: errorObject?.message ?? `HTTP ${statusCode}`,
      issues: errorObject?.issues,
    })
  }
  return parsed as T
}

/**
 * Typed client SDK communicating with BusServer over a local Unix domain socket.
 */
export class BusClient {
  private readonly socketPath: string

  constructor(socketPath: string) {
    this.socketPath = socketPath
  }

  private async request<T>(method: string, urlPath: string, body?: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const request = http.request(
        {
          socketPath: this.socketPath,
          path: urlPath,
          method,
          agent: false,
          headers: payload === undefined
            ? undefined
            : {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              },
        },
        (response) => {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer | string) => {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
          })
          response.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8')
            try {
              resolve(parseResponsePayload<T>(response.statusCode ?? 500, raw))
            }
            catch (error) {
              reject(error)
            }
          })
        },
      )
      request.on('error', reject)
      if (payload !== undefined) {
        request.write(payload)
      }
      request.end()
    })
  }

  async submitTriggers(triggers: TriggerInput[]): Promise<PostTriggersResponse> {
    return this.request<PostTriggersResponse>('POST', '/v1/triggers', { triggers })
  }

  async submitTrigger(
    trigger: TriggerInput,
  ): Promise<{ id: string, status: 'stored' | 'duplicate' | 'filtered', shouldReact?: boolean }> {
    const response = await this.submitTriggers([trigger])
    return response.results[0]
  }

  async getCursor(sourceId: string): Promise<unknown> {
    const response = await this.request<{ cursor: unknown }>(
      'GET',
      `/v1/sources/${encodeURIComponent(sourceId)}/cursor`,
    )
    return response.cursor ?? null
  }

  async setCursor(sourceId: string, cursor: unknown): Promise<void> {
    await this.request<{ ok: true }>(
      'PUT',
      `/v1/sources/${encodeURIComponent(sourceId)}/cursor`,
      { cursor },
    )
  }

  async claimOutbox(source: string, limit = 10, thread?: string): Promise<OutboxRow[]> {
    const response = await this.request<{ items: OutboxRow[] }>('POST', '/v1/outbox/claim', {
      source,
      limit,
      ...((thread !== undefined) && { thread }),
    })
    return response.items
  }

  async settleOutbox(id: string, outcome: OutboxOutcome): Promise<void> {
    await this.request<{ ok: true }>(
      'POST',
      `/v1/outbox/${encodeURIComponent(id)}/settle`,
      outcome,
    )
  }

  async rpc<T = unknown>(request: RpcRequest): Promise<T> {
    return this.request<T>('POST', '/v1/rpc', request)
  }

  async createGoal(input: {
    id?: string
    slug?: string
    title: string
    channel?: ChannelReference
  }): Promise<Goal> {
    return this.rpc<Goal>({ method: 'goals', action: 'create', ...input })
  }

  async listGoals(status?: GoalStatus): Promise<{ items: Goal[] }> {
    return this.rpc<{ items: Goal[] }>({ method: 'goals', action: 'list', status })
  }

  async getGoal(idOrSlug: string): Promise<Goal> {
    return this.rpc<Goal>({ method: 'goals', action: 'get', id: idOrSlug })
  }

  async updateGoalStatus(idOrSlug: string, status: GoalStatus, reason?: string): Promise<GoalCascadeResult> {
    return this.rpc<GoalCascadeResult>({ method: 'goals', action: 'updateStatus', id: idOrSlug, status, reason })
  }
}
