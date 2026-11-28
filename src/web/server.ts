import type { AddressInfo } from 'node:net'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { BusClient } from '../bus/client.ts'
import { resolveSocketPath } from '../shared/runtime.ts'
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
  listHerdrPanes,
  sendHerdrPaneInput,
  subscribeHerdrPaneStream,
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

function subscribeSseEvents(
  sseState: { client: BusClient, sseClients: Set<http.ServerResponse> },
  request: http.IncomingMessage,
  response: http.ServerResponse,
): void {
  const { client, sseClients } = sseState
  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'connection': 'keep-alive',
  })
  response.write(': connected\n\n')
  sseClients.add(response)

  const pushOverview = async (): Promise<void> => {
    if (response.writableEnded) {
      return
    }
    try {
      const snapshot = await buildOverview(client)
      if (!response.writableEnded) {
        response.write(`event: overview\ndata: ${JSON.stringify(snapshot)}\n\n`)
      }
    }
    catch (error) {
      if (!response.writableEnded) {
        const message = error instanceof Error ? error.message : String(error)
        response.write(`event: error\ndata: ${JSON.stringify({ message })}\n\n`)
      }
    }
  }

  void pushOverview()
  const timer = setInterval(() => {
    void pushOverview()
  }, 2500)

  const cleanup = (): void => {
    clearInterval(timer)
    sseClients.delete(response)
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
  if (method === 'POST' && pathname === '/api/chat') {
    return sendChat(context.client, await readJsonBody(request))
  }
  throw new ApiError(404, 'notFound', `Unknown endpoint: ${method} ${pathname}`)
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

async function handleHerdrRoute(
  context: RouteContext,
  pathname: string,
  request: http.IncomingMessage,
): Promise<unknown> {
  const method = request.method ?? 'GET'
  if (method === 'GET' && pathname === '/api/herdr/panes') {
    return listHerdrPanes(context.famlrHome, context.herdrSession)
  }
  const inputMatch = /^\/api\/herdr\/panes\/([^/]+)\/input$/.exec(pathname)
  if (inputMatch && method === 'POST') {
    return sendHerdrPaneInput({
      famlrHome: context.famlrHome,
      herdrSession: context.herdrSession,
      paneId: decodeURIComponent(inputMatch[1]),
      body: await readJsonBody(request),
    })
  }
  throw new ApiError(404, 'notFound', `Unknown herdr endpoint: ${method} ${pathname}`)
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
  if (pathname.startsWith('/api/herdr/')) {
    return handleHerdrRoute(context, pathname, request)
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
  sseClients: Set<http.ServerResponse>
  herdrSession?: string
  pathname: string
  method: string
  request: http.IncomingMessage
  response: http.ServerResponse
}): boolean {
  const { context, sseClients, herdrSession, pathname, method, request, response } = options
  if (method !== 'GET') {
    return false
  }
  if (pathname === '/api/events') {
    subscribeSseEvents({ client: context.client, sseClients }, request, response)
    return true
  }
  const streamMatch = /^\/api\/herdr\/panes\/([^/]+)\/stream$/.exec(pathname)
  if (streamMatch) {
    subscribeHerdrPaneStream({
      paneId: decodeURIComponent(streamMatch[1]),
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
  sseClients: Set<http.ServerResponse>
  herdrSession?: string
  request: http.IncomingMessage
  response: http.ServerResponse
}): void {
  const { context, webDirectory, sseClients, herdrSession, request, response } = options
  const method = request.method ?? 'GET'
  const requestUrl = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
  if (method === 'GET' && isStaticAssetServed(webDirectory, requestUrl.pathname, response)) {
    return
  }
  if (isSseRouteHandled({ context, sseClients, herdrSession, pathname: requestUrl.pathname, method, request, response })) {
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
  const client = new BusClient(resolveSocketPath(options.famlrHome))
  const sseClients = new Set<http.ServerResponse>()
  const context: RouteContext = {
    client,
    famlrHome: options.famlrHome,
    herdrSession: options.herdrSession,
  }

  const server = http.createServer((request, response) => {
    handleHttpRequest({
      context,
      webDirectory,
      sseClients,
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
    for (const sseResponse of sseClients) {
      if (!sseResponse.writableEnded) {
        sseResponse.end()
      }
    }
    sseClients.clear()
    await new Promise<void>((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve()))
    })
  }

  return { server, host, port: address.port, url, close }
}
