import type { ChannelReference, Goal, GoalStatus } from '../core/index.ts'
import type { GoalCascadeResult, OutboxOutcome, OutboxRow } from '../store/index.ts'
import type {
  PostTriggersResponse,
  RpcRequest,
  TriggerInput,
} from './protocol.ts'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'

export const BUS_ORIGIN_HEADER_NAME = 'x-famlr-origin'
const RUNTIME_DIR_NAME = 'runtime'
const BUS_TOKEN_FILE_NAME = 'bus.token'

export type BusClientOrigin = 'mcp' | 'cli' | 'web' | 'daemon'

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

export interface BusClientOptions {
  token?: string
  famlrHome?: string
  ignoreEnvToken?: boolean
  clientOrigin?: BusClientOrigin
}

function tryReadTrimmedToken(filePath: string): string | undefined {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim()
    return raw === '' ? undefined : raw
  }
  catch {
    return undefined
  }
}

function readBusTokenFile(socketPath: string, famlrHome?: string): string | undefined {
  const candidates = [
    ...(famlrHome !== undefined && famlrHome !== ''
      ? [path.join(path.resolve(famlrHome), RUNTIME_DIR_NAME, BUS_TOKEN_FILE_NAME)]
      : []),
    path.join(path.dirname(socketPath), RUNTIME_DIR_NAME, BUS_TOKEN_FILE_NAME),
    `${socketPath}.token`,
  ]
  for (const candidate of candidates) {
    const found = tryReadTrimmedToken(candidate)
    if (found !== undefined) {
      return found
    }
  }
  return undefined
}

/**
 * Typed client SDK communicating with BusServer over a local Unix domain socket.
 */
export class BusClient {
  private readonly socketPath: string
  private readonly explicitToken?: string
  private readonly famlrHome?: string
  private readonly ignoreEnvToken: boolean
  private readonly explicitOrigin?: BusClientOrigin

  constructor(socketPath: string, options?: BusClientOptions | string) {
    this.socketPath = socketPath
    const rawToken = typeof options === 'string' ? options : options?.token
    this.explicitToken = rawToken !== undefined && rawToken !== '' ? rawToken : undefined
    this.famlrHome = typeof options === 'object' ? options.famlrHome : undefined
    this.ignoreEnvToken = typeof options === 'object' ? options.ignoreEnvToken === true : false
    this.explicitOrigin = typeof options === 'object' ? options.clientOrigin : undefined
  }

  private resolveOrigin(): BusClientOrigin | undefined {
    if (this.explicitOrigin !== undefined) {
      return this.explicitOrigin
    }
    if (!this.ignoreEnvToken) {
      const role = process.env.FAMLR_ROLE?.trim()
      if (role === 'main' || role === 'executor') {
        return 'mcp'
      }
    }
    return undefined
  }

  private resolveToken(): string | undefined {
    if (this.explicitToken !== undefined) {
      return this.explicitToken
    }
    if (!this.ignoreEnvToken) {
      const environmentToken = process.env.FAMLR_BUS_TOKEN?.trim()
      if (environmentToken !== undefined && environmentToken !== '') {
        return environmentToken
      }
    }
    if (process.env.FAMLR_ROLE?.trim() === 'executor') {
      return undefined
    }
    return readBusTokenFile(this.socketPath, this.famlrHome)
  }

  private buildRequestHeaders(payload: string | undefined): Record<string, string | number> | undefined {
    const headers: Record<string, string | number> = {}
    const token = this.resolveToken()
    if (token !== undefined) {
      headers.authorization = `Bearer ${token}`
    }
    const origin = this.resolveOrigin()
    if (origin !== undefined) {
      headers[BUS_ORIGIN_HEADER_NAME] = origin
    }
    if (payload !== undefined) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = Buffer.byteLength(payload)
    }
    return Object.keys(headers).length > 0 ? headers : undefined
  }

  private async request<T>(method: string, urlPath: string, body?: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body)
      const headers = this.buildRequestHeaders(payload)
      const request = http.request(
        {
          socketPath: this.socketPath,
          path: urlPath,
          method,
          agent: false,
          headers,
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
