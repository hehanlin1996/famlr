import type http from 'node:http'
import type { HostBackendKind, HostCapabilitiesDto, HostSessionDto } from '../shared/web-contract.ts'
import type { HerdrBridge } from './herdr-socket.ts'
import type { HostSessionBridge } from './host-bridge.ts'
import { loadFamlrConfig } from '../config/index.ts'
import { defaultHerdrBridge } from './herdr-socket.ts'
import { createHerdrHostBridge, resolveHostBridge } from './host-bridge.ts'
import { ApiError } from './http-utilities.ts'
import { buildPaneDelta, isPaneDeltaEfficient } from './pane-delta.ts'

export interface HostSessionsResponse {
  available: boolean
  backend: HostBackendKind
  capabilities: HostCapabilitiesDto
  allowTerminalInput: boolean
  sessions: HostSessionDto[]
  panes: HostSessionDto[]
}

export async function listHostSessions(
  famlrHome: string,
  session?: string,
  hostBridge?: HostSessionBridge,
): Promise<HostSessionsResponse> {
  const config = loadFamlrConfig(famlrHome)
  const resolvedBridge = hostBridge ?? resolveHostBridge(famlrHome)
  const listed = await resolvedBridge.listSessions(session)
  return {
    available: listed.available,
    backend: resolvedBridge.backend,
    capabilities: resolvedBridge.capabilities,
    allowTerminalInput: config.web.allowTerminalInput,
    sessions: listed.sessions,
    panes: listed.sessions,
  }
}

export async function listHerdrPanes(
  famlrHome: string,
  herdrSession?: string,
  bridge: HerdrBridge = defaultHerdrBridge,
): Promise<HostSessionsResponse> {
  return listHostSessions(famlrHome, herdrSession, createHerdrHostBridge(bridge))
}

function parsePaneInputBody(body: Record<string, unknown>): { text: string, keys: string[] } {
  const text = typeof body.text === 'string' ? body.text : ''
  const keys = Array.isArray(body.keys)
    ? body.keys.filter((item): item is string => typeof item === 'string' && item !== '')
    : []
  if (text === '' && keys.length === 0) {
    throw new ApiError(400, 'badRequest', 'text or keys is required')
  }
  return { text, keys }
}

export async function sendHostSessionInput(options: {
  famlrHome: string
  herdrSession?: string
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
    : await resolvedBridge.sendInput(options.sessionId, text, options.herdrSession)
  const isKeysDelivered = isTextDelivered && keys.length > 0
    ? await resolvedBridge.sendKeys(options.sessionId, keys, options.herdrSession)
    : isTextDelivered

  if (!isKeysDelivered) {
    throw new ApiError(502, 'hostError', `Failed to send input to session ${options.sessionId}`)
  }
  return { ok: true }
}

export async function sendHerdrPaneInput(options: {
  famlrHome: string
  herdrSession?: string
  paneId: string
  body: Record<string, unknown>
  bridge?: HerdrBridge
}): Promise<{ ok: true }> {
  return sendHostSessionInput({
    famlrHome: options.famlrHome,
    herdrSession: options.herdrSession,
    sessionId: options.paneId,
    body: options.body,
    hostBridge: options.bridge ? createHerdrHostBridge(options.bridge) : undefined,
  })
}

function writeSseEvent(response: http.ServerResponse, eventName: string, payload: unknown): void {
  response.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`)
}

export function subscribeHostSessionStream(options: {
  famlrHome?: string
  sessionId: string
  herdrSession?: string
  request: http.IncomingMessage
  response: http.ServerResponse
  hostBridge?: HostSessionBridge
  pollIntervalMs?: number
}): void {
  const { sessionId, herdrSession, request, response } = options
  const resolvedBridge = options.hostBridge
    ?? (options.famlrHome !== undefined && options.famlrHome !== ''
      ? resolveHostBridge(options.famlrHome)
      : createHerdrHostBridge())
  const pollIntervalMs = options.pollIntervalMs ?? 500

  response.writeHead(200, {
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
    const content = await resolvedBridge.captureSession(sessionId, herdrSession)
    if (isClosed || content === null || content === previousSnapshot) {
      return
    }
    if (previousSnapshot === undefined) {
      previousSnapshot = content
      writeSseEvent(response, 'snapshot', { paneId: sessionId, sessionId, text: content })
      return
    }
    const delta = buildPaneDelta(previousSnapshot, content)
    previousSnapshot = content
    if (isPaneDeltaEfficient(delta, content)) {
      writeSseEvent(response, 'delta', { paneId: sessionId, sessionId, segments: delta })
    }
    else {
      writeSseEvent(response, 'snapshot', { paneId: sessionId, sessionId, text: content })
    }
  }

  void pollOnce()
  const timer = setInterval(() => {
    void pollOnce()
  }, pollIntervalMs)

  request.on('close', () => {
    isClosed = true
    clearInterval(timer)
  })
}

export function subscribeHerdrPaneStream(options: {
  paneId: string
  herdrSession?: string
  request: http.IncomingMessage
  response: http.ServerResponse
  bridge?: HerdrBridge
  pollIntervalMs?: number
}): void {
  subscribeHostSessionStream({
    sessionId: options.paneId,
    herdrSession: options.herdrSession,
    request: options.request,
    response: options.response,
    hostBridge: options.bridge ? createHerdrHostBridge(options.bridge) : undefined,
    pollIntervalMs: options.pollIntervalMs,
  })
}
