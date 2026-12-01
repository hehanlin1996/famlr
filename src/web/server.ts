import type { AddressInfo } from 'node:net'
import type { z } from 'zod'
import type { WebRouteAccess } from '../shared/permissions.ts'
import type { SseHubLike, WebRouteContext, WebRouteDefinition, WebRouteMatchContext } from './routes.ts'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { BusClient } from '../bus/client.ts'
import { loadFamlrConfig } from '../config/index.ts'
import {
  assertWebBindAllowed,
  verifyWebAccess,
  verifyWebMutationOriginAndHost,
  WEB_AUTH_ENV_VAR,
  WEB_AUTH_HEADER_NAME,
} from '../shared/permissions.ts'
import { resolveSocketPath } from '../shared/runtime.ts'
import { WebChatMessagesResponseSchema, WebOverviewPayloadSchema } from '../shared/web-contract.ts'
import { drainLocalChatReplies, listChatMessages } from './api-chat.ts'
import { buildOverview } from './api-tickets.ts'
import {
  attachWebAuthCookie,
  sendError,
  sendForbidden,
  sendJson,
  sendUnauthorized,
  WEB_SECURITY_HEADERS,
} from './http-utilities.ts'
import { findMatchingWebRoute } from './routes.ts'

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
    ...WEB_SECURITY_HEADERS,
    'content-type': contentType,
    'content-length': content.length,
    'cache-control': 'no-cache',
  })
  response.end(content)
  return true
}

function writeSseEvent(response: http.ServerResponse, eventName: string, payload: unknown): void {
  if (response.writableEnded) {
    return
  }
  response.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`)
}

function createSseHub(client: BusClient): SseHubLike {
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
        const snapshot = WebChatMessagesResponseSchema.parse(await listChatMessages(client))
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
  sseState: { client: BusClient, sseHub: SseHubLike },
  request: http.IncomingMessage,
  response: http.ServerResponse,
): void {
  const { client, sseHub } = sseState
  response.writeHead(200, {
    ...WEB_SECURITY_HEADERS,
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
      const snapshot = WebOverviewPayloadSchema.parse(await buildOverview(client))
      writeSseEvent(response, 'overview', snapshot)
      if (hasInitialChat) {
        const chatSnapshot = WebChatMessagesResponseSchema.parse(await listChatMessages(client))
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

function readOptionalHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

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
  const check = verifyWebAccess({
    requiredAccess,
    configuredToken,
    authorizationHeader: readOptionalHeader(request.headers.authorization),
    customTokenHeader: readOptionalHeader(request.headers[WEB_AUTH_HEADER_NAME]),
    cookieHeader: readOptionalHeader(request.headers.cookie),
    queryToken: url.searchParams.get('token'),
  })
  if (configuredToken !== undefined && check.shouldSetCookie) {
    attachWebAuthCookie(response, configuredToken)
  }
  return check.allowed
}

function evaluateOriginAndHost(
  method: string,
  configuredToken: string | undefined,
  request: http.IncomingMessage,
): { allowed: boolean, reason?: string } {
  return verifyWebMutationOriginAndHost({
    method,
    isTokenConfigured: configuredToken !== undefined && configuredToken !== '',
    hostHeader: readOptionalHeader(request.headers.host),
    originHeader: readOptionalHeader(request.headers.origin),
    secFetchSiteHeader: readOptionalHeader(request.headers['sec-fetch-site']),
  })
}

async function dispatchMatchedJsonRoute(
  route: Extract<WebRouteDefinition, { responseSchema: z.ZodType }>,
  matchContext: WebRouteMatchContext,
): Promise<void> {
  try {
    const payload = await route.handler(matchContext)
    const validated = route.responseSchema.parse(payload)
    sendJson(matchContext.response, 200, validated)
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

function handleApiRoute(
  method: string,
  authContext: {
    configuredToken?: string
    request: http.IncomingMessage
    url: URL
    response: http.ServerResponse
  },
  context: WebRouteContext,
): void {
  const { request, url, response } = authContext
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

function handleHttpRequest(options: {
  context: WebRouteContext
  webDirectory: string
  configuredToken?: string
  request: http.IncomingMessage
  response: http.ServerResponse
}): void {
  const { context, webDirectory, configuredToken, request, response } = options
  const method = request.method ?? 'GET'
  const originCheck = evaluateOriginAndHost(method, configuredToken, request)
  if (!originCheck.allowed) {
    sendForbidden(response, originCheck.reason ?? 'Cross-origin request blocked')
    return
  }
  const url = buildRequestUrl(request)
  const authContext = { configuredToken, request, url, response }
  if (method === 'GET' && !url.pathname.startsWith('/api/')) {
    handleStaticAssetRequest(webDirectory, authContext)
    return
  }
  handleApiRoute(method, authContext, context)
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
  const client = new BusClient(resolveSocketPath(options.famlrHome), {
    famlrHome: options.famlrHome,
    ignoreEnvToken: true,
  })
  const sseHub = createSseHub(client)
  const hostSession = options.hostSession ?? options.herdrSession
  const context: WebRouteContext = {
    client,
    famlrHome: options.famlrHome,
    hostSession,
    sseHub,
    subscribeOverviewSse: (request, response) => subscribeSseEvents({ client, sseHub }, request, response),
  }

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
