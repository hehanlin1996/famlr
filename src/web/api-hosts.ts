import type http from 'node:http'
import type { HostBackendKind, HostCapabilitiesDto, HostSessionDto } from '../shared/web-contract.ts'
import type { HostSessionBridge } from './host-bridge.ts'
import { loadFamlrConfig } from '../config/index.ts'
import {
  WebHostInputRequestSchema,
  WebTerminalDeltaEventSchema,
  WebTerminalSnapshotEventSchema,
} from '../shared/web-contract.ts'
import { createHerdrHostBridge, resolveHostBridge } from './host-bridge.ts'
import { ApiError, parseSchemaBody, WEB_SECURITY_HEADERS } from './http-utilities.ts'
import { buildPaneDelta, isPaneDeltaEfficient } from './pane-delta.ts'

export interface HostSessionsResponse {
  available: boolean
  backend: HostBackendKind
  capabilities: HostCapabilitiesDto
  allowTerminalInput: boolean
  sessions: HostSessionDto[]
}

export async function listHostSessions(
  famlrHome: string,
  hostSession?: string,
  hostBridge?: HostSessionBridge,
): Promise<HostSessionsResponse> {
  const config = loadFamlrConfig(famlrHome)
  const resolvedBridge = hostBridge ?? resolveHostBridge(famlrHome)
  const listed = await resolvedBridge.listSessions(hostSession)
  return {
    available: listed.available,
    backend: resolvedBridge.backend,
    capabilities: resolvedBridge.capabilities,
    allowTerminalInput: config.web.allowTerminalInput,
    sessions: listed.sessions,
  }
}

function parsePaneInputBody(body: Record<string, unknown>): { text: string, keys: string[] } {
  const parsed = parseSchemaBody(WebHostInputRequestSchema, body)
  const text = parsed.text ?? ''
  const keys = (parsed.keys ?? []).filter(item => item !== '')
  if (text === '' && keys.length === 0) {
    throw new ApiError(400, 'badRequest', 'text or keys is required')
  }
  return { text, keys }
}

export async function sendHostSessionInput(options: {
  famlrHome: string
  hostSession?: string
  sessionId: string
  body: Record<string, unknown>
  hostBridge?: HostSessionBridge
}): Promise<{ ok: true }> {
  const config = loadFamlrConfig(options.famlrHome)
  if (!config.web.allowTerminalInput) {
    throw new ApiError(403, 'forbidden', 'Terminal input is disabled by web.allowTerminalInput=false')
  }
  const resolvedBridge = options.hostBridge ?? resolveHostBridge(options.famlrHome)
  const { text, keys } = parsePaneInputBody(options.body)

  const isTextDelivered = text === ''
    ? true
    : await resolvedBridge.sendInput(options.sessionId, text, options.hostSession)
  const isKeysDelivered = isTextDelivered && keys.length > 0
    ? await resolvedBridge.sendKeys(options.sessionId, keys, options.hostSession)
    : isTextDelivered

  if (!isKeysDelivered) {
    throw new ApiError(502, 'hostError', `Failed to send input to session ${options.sessionId}`)
  }
  return { ok: true }
}

export interface SseStreamRequest {
  on: (event: 'close', listener: () => void) => unknown
}

export interface SseStreamResponse {
  writeHead: (statusCode: number, headers?: http.OutgoingHttpHeaders) => unknown
  write: (chunk: string) => unknown
  on?: (event: 'close', listener: () => void) => unknown
}

function writeSseEvent(response: Pick<SseStreamResponse, 'write'>, eventName: string, payload: unknown): void {
  response.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`)
}

export function subscribeHostSessionStream(options: {
  famlrHome?: string
  sessionId: string
  hostSession?: string
  request: SseStreamRequest
  response: SseStreamResponse
  hostBridge?: HostSessionBridge
  pollIntervalMs?: number
}): void {
  const { sessionId, hostSession, request, response } = options
  const resolvedBridge = options.hostBridge
    ?? (options.famlrHome !== undefined && options.famlrHome !== ''
      ? resolveHostBridge(options.famlrHome)
      : createHerdrHostBridge())
  const pollIntervalMs = options.pollIntervalMs ?? 500

  response.writeHead(200, {
    ...WEB_SECURITY_HEADERS,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'connection': 'keep-alive',
  })
  response.write(': connected\n\n')

  let previousSnapshot: string | undefined
  let isClosed = false

  const pollOnce = async (): Promise<void> => {
    if (isClosed) {
      return
    }
    const content = await resolvedBridge.captureSession(sessionId, hostSession)
    if (isClosed || content === null || content === previousSnapshot) {
      return
    }
    if (previousSnapshot === undefined) {
      previousSnapshot = content
      writeSseEvent(response, 'snapshot', WebTerminalSnapshotEventSchema.parse({ sessionId, text: content }))
      return
    }
    const delta = buildPaneDelta(previousSnapshot, content)
    previousSnapshot = content
    if (isPaneDeltaEfficient(delta, content)) {
      writeSseEvent(response, 'delta', WebTerminalDeltaEventSchema.parse({ sessionId, segments: delta }))
    }
    else {
      writeSseEvent(response, 'snapshot', WebTerminalSnapshotEventSchema.parse({ sessionId, text: content }))
    }
  }

  void pollOnce()
  const timer = setInterval(() => {
    void pollOnce()
  }, pollIntervalMs)

  const cleanup = (): void => {
    isClosed = true
    clearInterval(timer)
  }
  request.on('close', cleanup)
  response.on?.('close', cleanup)
}
