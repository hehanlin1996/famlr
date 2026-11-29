import type { AddressInfo } from 'node:net'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { BusClient } from '../bus/client.ts'
import { resolveSocketPath } from '../shared/runtime.ts'
import {
  drainLocalChatReplies,
  listChatMessages,
  normalizeChatThread,
} from './api-chat.ts'
import {
  createGoal,
  getPluginPanels,
  getPolicy,
  listGoals,
  listSources,
  rollbackPolicy,
  sendChat,
  toggleSource,
  updateGoalStatus,
  updatePolicy,
} from './api-control.ts'
import {
  listHostSessions,
  sendHostSessionInput,
  subscribeHostSessionStream,
} from './api-herdr.ts'
import {
  buildOverview,
  followupTicket,
  getTicketDetail,
  listTickets,
  retryTicket,
  stopTicket,
} from './api-tickets.ts'
import { listWikiFiles, readLogs, readWikiFile, writeWikiFile } from './api-wiki-logs.ts'
import { ApiError, readJsonBody, sendError, sendJson } from './http-utilities.ts'

export interface WebServerOptions {
  famlrHome: string
  host?: string
  port?: number
  herdrSession?: string
  webDir?: string
}

export interface WebServerHandle {
  server: http.Server
  host: string
  port: number
  url: string
  close: () => Promise<void>
}

interface RouteContext {
  client: BusClient
  famlrHome: string
  herdrSession?: string
}

const INDEX_HTML_FILE = 'index.html'
const API_TICKETS_PATH = '/api/tickets'
const API_TICKETS_PREFIX = `${API_TICKETS_PATH}/`
const API_GOALS_PATH = '/api/goals'
const API_POLICY_PATH = '/api/policy'
const API_SOURCES_PATH = '/api/sources'

const UTF8_CHARSET_SUFFIX = '; charset=utf-8'

const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': `text/html${UTF8_CHARSET_SUFFIX}`,
  '.css': `text/css${UTF8_CHARSET_SUFFIX}`,
  '.js': `application/javascript${UTF8_CHARSET_SUFFIX}`,
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

export function findWebAssetDirectory(): string | undefined {
  let directory = import.meta.dirname
  for (let index = 0; index < 5; index += 1) {
    const candidate = path.join(directory, 'dist', 'web')
    if (fs.existsSync(path.join(candidate, INDEX_HTML_FILE))) {
      return candidate
    }
    const parent = path.dirname(directory)
    if (parent === directory) {
      break
    }
    directory = parent
  }
  const cwdCandidate = path.resolve(process.cwd(), 'dist', 'web')
  return fs.existsSync(path.join(cwdCandidate, INDEX_HTML_FILE)) ? cwdCandidate : undefined
}

function isStaticAssetServed(
  webDirectory: string,
  pathname: string,
  response: http.ServerResponse,
): boolean {
  const relativePath = pathname === '/' ? INDEX_HTML_FILE : pathname.replace(/^\/+/, '')
  if (relativePath === '') {
    return false
  }
  const resolvedRoot = path.resolve(webDirectory)
  const filePath = path.resolve(resolvedRoot, relativePath)
  if (!filePath.startsWith(`${resolvedRoot}${path.sep}`)) {
    return false
  }
  const contentType = STATIC_MIME_TYPES[path.extname(filePath)]
  if (!contentType || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return false
  }
  const content = fs.readFileSync(filePath)
  response.writeHead(200, {
    'content-type': contentType,
    'content-length': content.length,
    'cache-control': 'no-cache',
  })
  response.end(content)
  return true
}

interface SseHub {
  clients: Set<http.ServerResponse>
  ensureChatPoller: () => void
  stopChatPoller: () => void
}

function writeSseEvent(response: http.ServerResponse, eventName: string, payload: unknown): void {
  if (response.writableEnded) {
    return
  }
  response.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`)
}

function createSseHub(client: BusClient): SseHub {
  const clients = new Set<http.ServerResponse>()
  let chatTimer: NodeJS.Timeout | undefined
  let isInFlight = false

  const pollChatReplies = async (): Promise<void> => {
    if (isInFlight || clients.size === 0) {
      return
    }
    isInFlight = true
    try {
      const claimed = await drainLocalChatReplies(client)
      if (claimed.length > 0 && clients.size > 0) {
        const snapshot = await listChatMessages(client)
        for (const response of clients) {
          writeSseEvent(response, 'chat', snapshot)
        }
      }
    }
    catch {
      // ignore transient bus poll errors while daemon is starting or stopping
    }
    finally {
      isInFlight = false
    }
  }

  const stopChatPoller = (): void => {
    if (chatTimer === undefined) {
      return
    }
    clearInterval(chatTimer)
    chatTimer = undefined
  }

  const ensureChatPoller = (): void => {
    if (chatTimer !== undefined) {
      return
    }
    chatTimer = setInterval(() => {
      void pollChatReplies()
    }, 500)
  }

  return { clients, ensureChatPoller, stopChatPoller }
}

function subscribeSseEvents(
  sseState: { client: BusClient, sseHub: SseHub },
  request: http.IncomingMessage,
  response: http.ServerResponse,
): void {
  const { client, sseHub } = sseState
  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'connection': 'keep-alive',
  })
  response.write(': connected\n\n')
  sseHub.clients.add(response)
  sseHub.ensureChatPoller()

  const pushInitialAndOverview = async (hasInitialChat: boolean): Promise<void> => {
    if (response.writableEnded) {
      return
    }
    try {
      const snapshot = await buildOverview(client)
      writeSseEvent(response, 'overview', snapshot)
      if (hasInitialChat) {
        const chatSnapshot = await listChatMessages(client)
        writeSseEvent(response, 'chat', chatSnapshot)
      }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      writeSseEvent(response, 'error', { message })
    }
  }

  void pushInitialAndOverview(true)
  const timer = setInterval(() => {
    void pushInitialAndOverview(false)
  }, 2500)

  const cleanup = (): void => {
    clearInterval(timer)
    sseHub.clients.delete(response)
    if (sseHub.clients.size === 0) {
      sseHub.stopChatPoller()
    }
  }
  request.on('close', cleanup)
  response.on('close', cleanup)
}

async function handleTicketAction(
  context: { client: BusClient, ticketId: string, action: string },
  request: http.IncomingMessage,
): Promise<unknown> {
  const { client, ticketId, action } = context
  const body = await readJsonBody(request)
  if (action === 'stop') {
    const rawReason = body.reason
    const reason = typeof rawReason === 'string' && rawReason.trim() !== '' ? rawReason.trim() : undefined
    return stopTicket(client, ticketId, reason)
  }
  if (action === 'retry') {
    return retryTicket(client, ticketId)
  }
  if (action === 'followup') {
    return followupTicket(client, ticketId, typeof body.text === 'string' ? body.text : '')
  }
  throw new ApiError(404, 'notFound', `Unknown ticket action: ${action}`)
}

async function handleTicketRoute(
  context: RouteContext,
  pathname: string,
  request: http.IncomingMessage,
): Promise<unknown> {
  const method = request.method ?? 'GET'
  if (method === 'GET' && pathname === API_TICKETS_PATH) {
    return listTickets(context.client)
  }
  const segments = pathname.slice(API_TICKETS_PREFIX.length).split('/').filter(Boolean)
  if (method === 'GET' && segments.length === 1) {
    return getTicketDetail(context, decodeURIComponent(segments[0]))
  }
  if (method === 'POST' && segments.length === 2) {
    return handleTicketAction({ client: context.client, ticketId: decodeURIComponent(segments[0]), action: segments[1] }, request)
  }
  throw new ApiError(404, 'notFound', `Unknown ticket endpoint: ${method} ${pathname}`)
}

async function handleGoalRoute(
  client: BusClient,
  pathname: string,
  request: http.IncomingMessage,
): Promise<unknown> {
  const method = request.method ?? 'GET'
  if (pathname === API_GOALS_PATH && method === 'GET') {
    return listGoals(client)
  }
  if (pathname === API_GOALS_PATH && method === 'POST') {
    return createGoal(client, await readJsonBody(request))
  }
  const match = /^\/api\/goals\/([^/]+)\/status$/.exec(pathname)
  if (match && method === 'POST') {
    return updateGoalStatus(client, decodeURIComponent(match[1]), await readJsonBody(request))
  }
  throw new ApiError(404, 'notFound', `Unknown goal endpoint: ${method} ${pathname}`)
}

async function handlePolicyRoute(
  client: BusClient,
  pathname: string,
  request: http.IncomingMessage,
): Promise<unknown> {
  const method = request.method ?? 'GET'
  if (pathname === API_POLICY_PATH && method === 'GET') {
    return getPolicy(client)
  }
  if (pathname === API_POLICY_PATH && method === 'POST') {
    return updatePolicy(client, await readJsonBody(request))
  }
  if (pathname === '/api/policy/rollback' && method === 'POST') {
    return rollbackPolicy(client, await readJsonBody(request))
  }
  throw new ApiError(404, 'notFound', `Unknown policy endpoint: ${method} ${pathname}`)
}

async function handleSourceRoute(
  client: BusClient,
  pathname: string,
  request: http.IncomingMessage,
): Promise<unknown> {
  const method = request.method ?? 'GET'
  if (pathname === API_SOURCES_PATH && method === 'GET') {
    return listSources(client)
  }
  const match = /^\/api\/sources\/([^/]+)\/toggle$/.exec(pathname)
  if (match && method === 'POST') {
    return toggleSource(client, decodeURIComponent(match[1]), await readJsonBody(request))
  }
  throw new ApiError(404, 'notFound', `Unknown source endpoint: ${method} ${pathname}`)
}

async function handleChatRoute(
  context: RouteContext,
  request: http.IncomingMessage,
  url: URL,
): Promise<unknown> {
  const method = request.method ?? 'GET'
  if (method === 'GET' && url.pathname === '/api/chat/messages') {
    return listChatMessages(context.client, normalizeChatThread(url.searchParams.get('thread')))
  }
  if (method === 'POST' && url.pathname === '/api/chat') {
    return sendChat(context.client, await readJsonBody(request))
  }
  throw new ApiError(404, 'notFound', `Unknown endpoint: ${method} ${url.pathname}`)
}

async function handleWikiOrLogsOrChat(
  context: RouteContext,
  request: http.IncomingMessage,
  url: URL,
): Promise<unknown> {
  const method = request.method ?? 'GET'
  const { pathname } = url
  if (method === 'GET' && pathname === '/api/wiki') {
    return listWikiFiles(context.famlrHome)
  }
  if (pathname === '/api/wiki/file') {
    return method === 'PUT'
      ? writeWikiFile(context.famlrHome, await readJsonBody(request))
      : readWikiFile(context.famlrHome, url.searchParams.get('path'))
  }
  if (method === 'GET' && pathname === '/api/logs') {
    return readLogs(context.famlrHome, url.searchParams.get('target'), url.searchParams.get('lines'))
  }
  return handleChatRoute(context, request, url)
}

async function handleOverviewOrPluginGet(
  context: RouteContext,
  pathname: string,
  method: string,
): Promise<unknown> {
  if (method !== 'GET') {
    return undefined
  }
  if (pathname === '/api/overview') {
    return buildOverview(context.client)
  }
  if (pathname === '/api/plugins/panels') {
    return getPluginPanels(context.client)
  }
  return undefined
}

async function handleHostRoute(
  context: RouteContext,
  pathname: string,
  request: http.IncomingMessage,
): Promise<unknown> {
  const method = request.method ?? 'GET'
  if (method === 'GET' && (pathname === '/api/hosts/sessions' || pathname === '/api/herdr/panes')) {
    return listHostSessions(context.famlrHome, context.herdrSession)
  }
  const inputMatch = /^\/api\/(?:hosts\/sessions|herdr\/panes)\/([^/]+)\/input$/.exec(pathname)
  if (inputMatch && method === 'POST') {
    return sendHostSessionInput({
      famlrHome: context.famlrHome,
      herdrSession: context.herdrSession,
      sessionId: decodeURIComponent(inputMatch[1]),
      body: await readJsonBody(request),
    })
  }
  throw new ApiError(404, 'notFound', `Unknown host endpoint: ${method} ${pathname}`)
}

async function handleApiRequest(
  context: RouteContext,
  request: http.IncomingMessage,
  url: URL,
): Promise<unknown> {
  const method = request.method ?? 'GET'
  const { pathname } = url

  const direct = await handleOverviewOrPluginGet(context, pathname, method)
  if (direct !== undefined) {
    return direct
  }
  if (pathname.startsWith('/api/hosts/') || pathname.startsWith('/api/herdr/')) {
    return handleHostRoute(context, pathname, request)
  }
  if (pathname === API_TICKETS_PATH || pathname.startsWith(API_TICKETS_PREFIX)) {
    return handleTicketRoute(context, pathname, request)
  }
  if (pathname.startsWith(API_GOALS_PATH)) {
    return handleGoalRoute(context.client, pathname, request)
  }
  if (pathname.startsWith(API_POLICY_PATH)) {
    return handlePolicyRoute(context.client, pathname, request)
  }
  if (pathname.startsWith(API_SOURCES_PATH)) {
    return handleSourceRoute(context.client, pathname, request)
  }
  return handleWikiOrLogsOrChat(context, request, url)
}

function isSseRouteHandled(options: {
  context: RouteContext
  sseHub: SseHub
  herdrSession?: string
  pathname: string
  method: string
  request: http.IncomingMessage
  response: http.ServerResponse
}): boolean {
  const { context, sseHub, herdrSession, pathname, method, request, response } = options
  if (method !== 'GET') {
    return false
  }
  if (pathname === '/api/events') {
    subscribeSseEvents({ client: context.client, sseHub }, request, response)
    return true
  }
  const streamMatch = /^\/api\/(?:hosts\/sessions|herdr\/panes)\/([^/]+)\/stream$/.exec(pathname)
  if (streamMatch) {
    subscribeHostSessionStream({
      famlrHome: context.famlrHome,
      sessionId: decodeURIComponent(streamMatch[1]),
      herdrSession,
      request,
      response,
    })
    return true
  }
  return false
}

function handleHttpRequest(options: {
  context: RouteContext
  webDirectory: string
  sseHub: SseHub
  herdrSession?: string
  request: http.IncomingMessage
  response: http.ServerResponse
}): void {
  const { context, webDirectory, sseHub, herdrSession, request, response } = options
  const method = request.method ?? 'GET'
  const requestUrl = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
  if (method === 'GET' && isStaticAssetServed(webDirectory, requestUrl.pathname, response)) {
    return
  }
  if (isSseRouteHandled({ context, sseHub, herdrSession, pathname: requestUrl.pathname, method, request, response })) {
    return
  }
  if (!requestUrl.pathname.startsWith('/api/')) {
    sendJson(response, 404, { error: { code: 'notFound', message: 'Not found' } })
    return
  }
  void handleApiRequest(context, request, requestUrl)
    .then(payload => sendJson(response, 200, payload))
    .catch((error: unknown) => sendError(response, error))
}

export async function startWebServer(options: WebServerOptions): Promise<WebServerHandle> {
  const webDirectory = options.webDir ?? findWebAssetDirectory()
  if (webDirectory === undefined) {
    throw new Error('Could not locate web assets directory')
  }

  const host = options.host ?? '127.0.0.1'
  const requestedPort = options.port ?? 4310
  const client = new BusClient(resolveSocketPath(options.famlrHome), { ignoreEnvToken: true })
  const sseHub = createSseHub(client)
  const context: RouteContext = {
    client,
    famlrHome: options.famlrHome,
    herdrSession: options.herdrSession,
  }

  const server = http.createServer((request, response) => {
    handleHttpRequest({
      context,
      webDirectory,
      sseHub,
      herdrSession: options.herdrSession,
      request,
      response,
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(requestedPort, host, () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address() as AddressInfo
  const url = `http://${host}:${address.port}`

  const close = async (): Promise<void> => {
    sseHub.stopChatPoller()
    for (const sseResponse of sseHub.clients) {
      if (!sseResponse.writableEnded) {
        sseResponse.end()
      }
    }
    sseHub.clients.clear()
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())))
  }

  return { server, host, port: address.port, url, close }
}
