import type { AddressInfo } from 'node:net'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { BusClient } from '../bus/client.ts'
import { resolveSocketPath } from '../shared/runtime.ts'
import {
  createGoal,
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

const STATIC_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
}

export function findWebAssetDirectory(): string | undefined {
  let directory = import.meta.dirname
  for (let index = 0; index < 5; index += 1) {
    const candidate = path.join(directory, 'web')
    if (fs.existsSync(path.join(candidate, 'index.html'))) {
      return candidate
    }
    const parent = path.dirname(directory)
    if (parent === directory) {
      break
    }
    directory = parent
  }
  const cwdCandidate = path.resolve(process.cwd(), 'web')
  return fs.existsSync(path.join(cwdCandidate, 'index.html')) ? cwdCandidate : undefined
}

function resolveStaticAssetPath(webDirectory: string, pathname: string): { filePath: string, contentType: string } | undefined {
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(pathname)
  }
  catch {
    return undefined
  }
  const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '')
  if (relativePath === '' || relativePath.startsWith('api/')) {
    return undefined
  }
  const extension = path.extname(relativePath)
  const contentType = Object.hasOwn(STATIC_CONTENT_TYPES, extension) ? STATIC_CONTENT_TYPES[extension] : undefined
  if (contentType === undefined) {
    return undefined
  }
  const resolvedRoot = path.resolve(webDirectory)
  const resolvedFile = path.resolve(resolvedRoot, relativePath)
  if (!resolvedFile.startsWith(`${resolvedRoot}${path.sep}`)) {
    return undefined
  }
  if (!fs.existsSync(resolvedFile) || !fs.statSync(resolvedFile).isFile()) {
    return undefined
  }
  return { filePath: resolvedFile, contentType }
}

function isStaticAssetServed(
  webDirectory: string,
  pathname: string,
  response: http.ServerResponse,
): boolean {
  const asset = resolveStaticAssetPath(webDirectory, pathname)
  if (!asset) {
    return false
  }
  const content = fs.readFileSync(asset.filePath)
  response.writeHead(200, {
    'content-type': asset.contentType,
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
  if (method === 'GET' && pathname === '/api/tickets') {
    return listTickets(context.client)
  }
  const segments = pathname.slice('/api/tickets/'.length).split('/').filter(Boolean)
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
  if (pathname === '/api/goals' && method === 'GET') {
    return listGoals(client)
  }
  if (pathname === '/api/goals' && method === 'POST') {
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
  if (pathname === '/api/policy' && method === 'GET') {
    return getPolicy(client)
  }
  if (pathname === '/api/policy' && method === 'POST') {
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
  if (pathname === '/api/sources' && method === 'GET') {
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

async function handleApiRequest(
  context: RouteContext,
  request: http.IncomingMessage,
  url: URL,
): Promise<unknown> {
  const method = request.method ?? 'GET'
  const { pathname } = url

  if (method === 'GET' && pathname === '/api/overview') {
    return buildOverview(context.client)
  }
  if (pathname === '/api/tickets' || pathname.startsWith('/api/tickets/')) {
    return handleTicketRoute(context, pathname, request)
  }
  if (pathname.startsWith('/api/goals')) {
    return handleGoalRoute(context.client, pathname, request)
  }
  if (pathname.startsWith('/api/policy')) {
    return handlePolicyRoute(context.client, pathname, request)
  }
  if (pathname.startsWith('/api/sources')) {
    return handleSourceRoute(context.client, pathname, request)
  }
  return handleWikiOrLogsOrChat(context, request, url)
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
    const requestUrl = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
    if ((request.method ?? 'GET') === 'GET' && isStaticAssetServed(webDirectory, requestUrl.pathname, response)) {
      return
    }
    if ((request.method ?? 'GET') === 'GET' && requestUrl.pathname === '/api/events') {
      subscribeSseEvents({ client, sseClients }, request, response)
      return
    }
    if (!requestUrl.pathname.startsWith('/api/')) {
      sendJson(response, 404, { error: { code: 'notFound', message: 'Not found' } })
      return
    }
    void handleApiRequest(context, request, requestUrl)
      .then(payload => sendJson(response, 200, payload))
      .catch((error: unknown) => sendError(response, error))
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
