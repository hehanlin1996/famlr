import type { AddressInfo } from 'node:net'
import type { WebRouteAccess } from '../shared/permissions.ts'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { BusClient } from '../bus/client.ts'
import { loadFamlrConfig } from '../config/index.ts'
import {
  assertWebBindAllowed,
  verifyWebAccess,
  WEB_AUTH_ENV_VAR,
  WEB_AUTH_HEADER_NAME,
} from '../shared/permissions.ts'
import { resolveSocketPath } from '../shared/runtime.ts'
import {
  WebTicketFollowupRequestSchema,
  WebTicketStopRequestSchema,
} from '../shared/web-contract.ts'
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
} from './api-hosts.ts'
import {
  buildOverview,
  followupTicket,
  getTicketDetail,
  listTickets,
  retryTicket,
  stopTicket,
} from './api-tickets.ts'
import { listWikiFiles, readLogs, readWikiFile, writeWikiFile } from './api-wiki-logs.ts'
import {
  ApiError,
  attachWebAuthCookie,
  readJsonBody,
  sendError,
  sendJson,
  sendUnauthorized,
} from './http-utilities.ts'

export interface WebServerOptions {
  famlrHome: string
  host?: string
  port?: number
  authToken?: string
  hostSession?: string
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
  hostSession?: string
  sseHub: SseHub
}

interface WebRouteMatchContext {
  context: RouteContext
  request: http.IncomingMessage
  response: http.ServerResponse
  url: URL
  params: string[]
}

interface WebRouteDefinition {
  method: string
  pattern: RegExp
  access?: WebRouteAccess
  kind?: 'json' | 'sse'
  handler: (matchContext: WebRouteMatchContext) => Promise<unknown> | unknown
}

const INDEX_HTML_FILE = 'index.html'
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
  client: BusClient,
  target: { ticketId: string, action: string },
  request: http.IncomingMessage,
): Promise<unknown> {
  const body = await readJsonBody(request)
  if (target.action === 'stop') {
    const parsed = WebTicketStopRequestSchema.parse({
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    })
    return stopTicket(client, target.ticketId, parsed.reason)
  }
  if (target.action === 'retry') {
    return retryTicket(client, target.ticketId)
  }
  if (target.action === 'followup') {
    const parsed = WebTicketFollowupRequestSchema.parse({
      text: typeof body.text === 'string' ? body.text : '',
    })
    return followupTicket(client, target.ticketId, parsed.text)
  }
  throw new ApiError(404, 'notFound', `Unknown ticket action: ${target.action}`)
}

/**
 * Single declarative route table for the Web console.
 * Every API/SSE route defaults to `access: 'owner'` so newly added management endpoints
 * automatically inherit Web gateway authentication.
 */
const WEB_ROUTES: readonly WebRouteDefinition[] = [
  {
    method: 'GET',
    pattern: /^\/api\/events$/,
    kind: 'sse',
    handler: ({ context, request, response }) => {
      subscribeSseEvents({ client: context.client, sseHub: context.sseHub }, request, response)
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/hosts\/sessions\/([^/]+)\/stream$/,
    kind: 'sse',
    handler: ({ context, request, response, params }) => {
      subscribeHostSessionStream({
        famlrHome: context.famlrHome,
        sessionId: params[0],
        hostSession: context.hostSession,
        request,
        response,
      })
    },
  },
  { method: 'GET', pattern: /^\/api\/overview$/, handler: async ({ context }) => buildOverview(context.client) },
  { method: 'GET', pattern: /^\/api\/plugins\/panels$/, handler: async ({ context }) => getPluginPanels(context.client) },
  { method: 'GET', pattern: /^\/api\/hosts\/sessions$/, handler: async ({ context }) => listHostSessions(context.famlrHome, context.hostSession) },
  {
    method: 'POST',
    pattern: /^\/api\/hosts\/sessions\/([^/]+)\/input$/,
    handler: async ({ context, request, params }) => sendHostSessionInput({
      famlrHome: context.famlrHome,
      hostSession: context.hostSession,
      sessionId: params[0],
      body: await readJsonBody(request),
    }),
  },
  { method: 'GET', pattern: /^\/api\/tickets$/, handler: async ({ context }) => listTickets(context.client) },
  { method: 'GET', pattern: /^\/api\/tickets\/([^/]+)$/, handler: async ({ context, params }) => getTicketDetail(context, params[0]) },
  {
    method: 'POST',
    pattern: /^\/api\/tickets\/([^/]+)\/([^/]+)$/,
    handler: async ({ context, request, params }) =>
      handleTicketAction(context.client, { ticketId: params[0], action: params[1] }, request),
  },
  { method: 'GET', pattern: /^\/api\/goals$/, handler: async ({ context }) => listGoals(context.client) },
  { method: 'POST', pattern: /^\/api\/goals$/, handler: async ({ context, request }) => createGoal(context.client, await readJsonBody(request)) },
  {
    method: 'POST',
    pattern: /^\/api\/goals\/([^/]+)\/status$/,
    handler: async ({ context, request, params }) => updateGoalStatus(context.client, params[0], await readJsonBody(request)),
  },
  { method: 'GET', pattern: /^\/api\/policy$/, handler: async ({ context }) => getPolicy(context.client) },
  { method: 'POST', pattern: /^\/api\/policy$/, handler: async ({ context, request }) => updatePolicy(context.client, await readJsonBody(request)) },
  { method: 'POST', pattern: /^\/api\/policy\/rollback$/, handler: async ({ context, request }) => rollbackPolicy(context.client, await readJsonBody(request)) },
  { method: 'GET', pattern: /^\/api\/sources$/, handler: async ({ context }) => listSources(context.client) },
  {
    method: 'POST',
    pattern: /^\/api\/sources\/([^/]+)\/toggle$/,
    handler: async ({ context, request, params }) => toggleSource(context.client, params[0], await readJsonBody(request)),
  },
  { method: 'GET', pattern: /^\/api\/wiki$/, handler: ({ context }) => listWikiFiles(context.famlrHome) },
  { method: 'GET', pattern: /^\/api\/wiki\/file$/, handler: ({ context, url }) => readWikiFile(context.famlrHome, url.searchParams.get('path')) },
  { method: 'PUT', pattern: /^\/api\/wiki\/file$/, handler: async ({ context, request }) => writeWikiFile(context.famlrHome, await readJsonBody(request)) },
  {
    method: 'GET',
    pattern: /^\/api\/logs$/,
    handler: ({ context, url }) => readLogs(context.famlrHome, url.searchParams.get('target'), url.searchParams.get('lines')),
  },
  {
    method: 'GET',
    pattern: /^\/api\/chat\/messages$/,
    handler: async ({ context, url }) => listChatMessages(context.client, normalizeChatThread(url.searchParams.get('thread'))),
  },
  { method: 'POST', pattern: /^\/api\/chat$/, handler: async ({ context, request }) => sendChat(context.client, await readJsonBody(request)) },
]

function isRequestAuthorized(
  requiredAccess: WebRouteAccess,
  authContext: {
    configuredToken?: string
    request: http.IncomingMessage
    url: URL
    response: http.ServerResponse
  },
): boolean {
  const { configuredToken, request, url, response } = authContext
  const customHeader = request.headers[WEB_AUTH_HEADER_NAME]
  const check = verifyWebAccess({
    requiredAccess,
    configuredToken,
    authorizationHeader: typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined,
    customTokenHeader: typeof customHeader === 'string' ? customHeader : undefined,
    cookieHeader: typeof request.headers.cookie === 'string' ? request.headers.cookie : undefined,
    queryToken: url.searchParams.get('token'),
  })
  if (configuredToken !== undefined && check.shouldSetCookie) {
    attachWebAuthCookie(response, configuredToken)
  }
  return check.allowed
}

function findMatchingWebRoute(method: string, pathname: string): {
  route: WebRouteDefinition
  params: string[]
} | undefined {
  for (const route of WEB_ROUTES) {
    if (route.method !== method) {
      continue
    }
    const match = route.pattern.exec(pathname)
    if (match) {
      return {
        route,
        params: match.slice(1).map(segment => decodeURIComponent(segment)),
      }
    }
  }
  return undefined
}

async function dispatchMatchedJsonRoute(
  route: WebRouteDefinition,
  matchContext: WebRouteMatchContext,
): Promise<void> {
  try {
    const payload = await route.handler(matchContext)
    sendJson(matchContext.response, 200, payload)
  }
  catch (error) {
    sendError(matchContext.response, error)
  }
}

function buildRequestUrl(request: http.IncomingMessage): URL {
  return new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
}

function handleStaticAssetRequest(
  webDirectory: string,
  authContext: {
    configuredToken?: string
    request: http.IncomingMessage
    url: URL
    response: http.ServerResponse
  },
): void {
  isRequestAuthorized('public_asset', authContext)
  if (!isStaticAssetServed(webDirectory, authContext.url.pathname, authContext.response)) {
    sendJson(authContext.response, 404, { error: { code: 'notFound', message: 'Not found' } })
  }
}

function handleHttpRequest(options: {
  context: RouteContext
  webDirectory: string
  configuredToken?: string
  request: http.IncomingMessage
  response: http.ServerResponse
}): void {
  const { context, webDirectory, configuredToken, request, response } = options
  const method = request.method ?? 'GET'
  const url = buildRequestUrl(request)
  const authContext = { configuredToken, request, url, response }

  if (method === 'GET' && !url.pathname.startsWith('/api/')) {
    handleStaticAssetRequest(webDirectory, authContext)
    return
  }

  const matched = findMatchingWebRoute(method, url.pathname)
  if (!isRequestAuthorized(matched?.route.access ?? 'owner', authContext)) {
    sendUnauthorized(response)
    return
  }
  if (!matched) {
    sendJson(response, 404, { error: { code: 'notFound', message: `Unknown endpoint: ${method} ${url.pathname}` } })
    return
  }

  const matchContext: WebRouteMatchContext = { context, request, response, url, params: matched.params }
  if (matched.route.kind === 'sse') {
    void matched.route.handler(matchContext)
    return
  }
  void dispatchMatchedJsonRoute(matched.route, matchContext)
}

export function resolveConfiguredWebAuthToken(
  famlrHome: string,
  explicitToken?: string,
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (explicitToken !== undefined && explicitToken.trim() !== '') {
    return explicitToken.trim()
  }
  const environmentToken = environment[WEB_AUTH_ENV_VAR]
  if (typeof environmentToken === 'string' && environmentToken.trim() !== '') {
    return environmentToken.trim()
  }
  const config = loadFamlrConfig(famlrHome)
  return config.web.authToken?.trim()
}

export async function startWebServer(options: WebServerOptions): Promise<WebServerHandle> {
  const config = loadFamlrConfig(options.famlrHome)
  const host = options.host ?? config.web.host
  const configuredToken = resolveConfiguredWebAuthToken(options.famlrHome, options.authToken)
  assertWebBindAllowed(host, configuredToken)

  const webDirectory = options.webDir ?? findWebAssetDirectory()
  if (webDirectory === undefined) {
    throw new Error('Could not locate web assets directory')
  }

  const requestedPort = options.port ?? config.web.port
  const client = new BusClient(resolveSocketPath(options.famlrHome), { ignoreEnvToken: true })
  const sseHub = createSseHub(client)
  const hostSession = options.hostSession ?? options.herdrSession
  const context: RouteContext = { client, famlrHome: options.famlrHome, hostSession, sseHub }

  const server = http.createServer((request, response) => {
    handleHttpRequest({ context, webDirectory, configuredToken, request, response })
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
