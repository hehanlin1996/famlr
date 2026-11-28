import type http from 'node:http'
import type { HerdrPaneSummaryDto } from '../shared/web-contract.ts'
import type { HerdrBridge } from './herdr-socket.ts'
import { loadFamlrConfig } from '../config/index.ts'
import { defaultHerdrBridge } from './herdr-socket.ts'
import { ApiError } from './http-utilities.ts'
import { buildPaneDelta, isPaneDeltaEfficient } from './pane-delta.ts'

export async function listHerdrPanes(
  famlrHome: string,
  herdrSession?: string,
  bridge: HerdrBridge = defaultHerdrBridge,
): Promise<{ available: boolean, allowTerminalInput: boolean, panes: HerdrPaneSummaryDto[] }> {
  const config = loadFamlrConfig(famlrHome)
  const listed = await bridge.listPanes(herdrSession)
  return {
    available: listed.available,
    allowTerminalInput: config.web.allowTerminalInput,
    panes: listed.panes,
  }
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

export async function sendHerdrPaneInput(options: {
  famlrHome: string
  herdrSession?: string
  paneId: string
  body: Record<string, unknown>
  bridge?: HerdrBridge
}): Promise<{ ok: true }> {
  const config = loadFamlrConfig(options.famlrHome)
  if (!config.web.allowTerminalInput) {
    throw new ApiError(403, 'forbidden', 'Terminal input is disabled by web.allowTerminalInput=false')
  }
  const bridge = options.bridge ?? defaultHerdrBridge
  const { text, keys } = parsePaneInputBody(options.body)

  const isTextDelivered = text === ''
    ? true
    : await bridge.sendInput(options.paneId, text, options.herdrSession)
  const isKeysDelivered = isTextDelivered && keys.length > 0
    ? await bridge.sendKeys(options.paneId, keys, options.herdrSession)
    : isTextDelivered

  if (!isKeysDelivered) {
    throw new ApiError(502, 'herdrError', `Failed to send input to pane ${options.paneId}`)
  }
  return { ok: true }
}

function writeSseEvent(response: http.ServerResponse, eventName: string, payload: unknown): void {
  response.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`)
}

export function subscribeHerdrPaneStream(options: {
  paneId: string
  herdrSession?: string
  request: http.IncomingMessage
  response: http.ServerResponse
  bridge?: HerdrBridge
  pollIntervalMs?: number
}): void {
  const { paneId, herdrSession, request, response } = options
  const bridge = options.bridge ?? defaultHerdrBridge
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
    const content = await bridge.readPaneAnsi(paneId, herdrSession)
    if (isClosed || content === null || content === previousSnapshot) {
      return
    }
    if (previousSnapshot === undefined) {
      previousSnapshot = content
      writeSseEvent(response, 'snapshot', { paneId, text: content })
      return
    }
    const delta = buildPaneDelta(previousSnapshot, content)
    previousSnapshot = content
    if (isPaneDeltaEfficient(delta, content)) {
      writeSseEvent(response, 'delta', { paneId, segments: delta })
    }
    else {
      writeSseEvent(response, 'snapshot', { paneId, text: content })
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
