import type http from 'node:http'
import type { z } from 'zod'
import type { BusClient } from '../bus/client.ts'
import type { WebRouteAccess } from '../shared/permissions.ts'
import {
  WebChatMessagesResponseSchema,
  WebChatSendResponseSchema,
  WebGoalCascadeResponseSchema,
  WebGoalDtoSchema,
  WebGoalsListResponseSchema,
  WebHostSessionsResponseSchema,
  WebLogsReadResponseSchema,
  WebOkResponseSchema,
  WebOverviewPayloadSchema,
  WebPluginPanelsResponseSchema,
  WebPolicyGetResponseSchema,
  WebPolicyVersionDtoSchema,
  WebSourcesListResponseSchema,
  WebSourceToggleResponseSchema,
  WebTicketActionResponseSchema,
  WebTicketDetailSchema,
  WebTicketFollowupRequestSchema,
  WebTicketsPageResponseSchema,
  WebTicketStopRequestSchema,
  WebWikiFileReadResponseSchema,
  WebWikiListResponseSchema,
  WebWikiWriteResponseSchema,
} from '../shared/web-contract.ts'
import { listChatMessages, normalizeChatThread } from './api-chat.ts'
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
import { ApiError, readJsonBody } from './http-utilities.ts'

export interface SseHubLike {
  clients: Set<http.ServerResponse>
  ensureChatPoller: () => void
  stopChatPoller: () => void
}

export interface WebRouteContext {
  client: BusClient
  famlrHome: string
  hostSession?: string
  sseHub: SseHubLike
  subscribeOverviewSse: (request: http.IncomingMessage, response: http.ServerResponse) => void
}

export interface WebRouteMatchContext {
  context: WebRouteContext
  request: http.IncomingMessage
  response: http.ServerResponse
  url: URL
  params: string[]
}

export type WebRouteDefinition
  = | {
    method: string
    pattern: RegExp
    access?: WebRouteAccess
    kind: 'sse'
    handler: (matchContext: WebRouteMatchContext) => Promise<unknown> | unknown
  }
  | {
    method: string
    pattern: RegExp
    access?: WebRouteAccess
    kind?: 'json'
    responseSchema: z.ZodType
    handler: (matchContext: WebRouteMatchContext) => Promise<unknown> | unknown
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
 * Every JSON route carries a mandatory `responseSchema` validated before HTTP 200 serialization,
 * and every route defaults to `access: 'owner'`.
 */
export const WEB_ROUTES: readonly WebRouteDefinition[] = [
  {
    method: 'GET',
    pattern: /^\/api\/events$/,
    kind: 'sse',
    handler: ({ context, request, response }) => {
      context.subscribeOverviewSse(request, response)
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
  { method: 'GET', pattern: /^\/api\/overview$/, responseSchema: WebOverviewPayloadSchema, handler: async ({ context }) => buildOverview(context.client) },
  { method: 'GET', pattern: /^\/api\/plugins\/panels$/, responseSchema: WebPluginPanelsResponseSchema, handler: async ({ context }) => getPluginPanels(context.client) },
  { method: 'GET', pattern: /^\/api\/hosts\/sessions$/, responseSchema: WebHostSessionsResponseSchema, handler: async ({ context }) => listHostSessions(context.famlrHome, context.hostSession) },
  {
    method: 'POST',
    pattern: /^\/api\/hosts\/sessions\/([^/]+)\/input$/,
    responseSchema: WebOkResponseSchema,
    handler: async ({ context, request, params }) => sendHostSessionInput({
      famlrHome: context.famlrHome,
      hostSession: context.hostSession,
      sessionId: params[0],
      body: await readJsonBody(request),
    }),
  },
  { method: 'GET', pattern: /^\/api\/tickets$/, responseSchema: WebTicketsPageResponseSchema, handler: async ({ context }) => listTickets(context.client) },
  { method: 'GET', pattern: /^\/api\/tickets\/([^/]+)$/, responseSchema: WebTicketDetailSchema, handler: async ({ context, params }) => getTicketDetail(context, params[0]) },
  {
    method: 'POST',
    pattern: /^\/api\/tickets\/([^/]+)\/([^/]+)$/,
    responseSchema: WebTicketActionResponseSchema,
    handler: async ({ context, request, params }) =>
      handleTicketAction(context.client, { ticketId: params[0], action: params[1] }, request),
  },
  { method: 'GET', pattern: /^\/api\/goals$/, responseSchema: WebGoalsListResponseSchema, handler: async ({ context }) => listGoals(context.client) },
  { method: 'POST', pattern: /^\/api\/goals$/, responseSchema: WebGoalDtoSchema, handler: async ({ context, request }) => createGoal(context.client, await readJsonBody(request)) },
  {
    method: 'POST',
    pattern: /^\/api\/goals\/([^/]+)\/status$/,
    responseSchema: WebGoalCascadeResponseSchema,
    handler: async ({ context, request, params }) => updateGoalStatus(context.client, params[0], await readJsonBody(request)),
  },
  { method: 'GET', pattern: /^\/api\/policy$/, responseSchema: WebPolicyGetResponseSchema, handler: async ({ context }) => getPolicy(context.client) },
  { method: 'POST', pattern: /^\/api\/policy$/, responseSchema: WebPolicyVersionDtoSchema, handler: async ({ context, request }) => updatePolicy(context.client, await readJsonBody(request)) },
  { method: 'POST', pattern: /^\/api\/policy\/rollback$/, responseSchema: WebPolicyVersionDtoSchema, handler: async ({ context, request }) => rollbackPolicy(context.client, await readJsonBody(request)) },
  { method: 'GET', pattern: /^\/api\/sources$/, responseSchema: WebSourcesListResponseSchema, handler: async ({ context }) => listSources(context.client) },
  {
    method: 'POST',
    pattern: /^\/api\/sources\/([^/]+)\/toggle$/,
    responseSchema: WebSourceToggleResponseSchema,
    handler: async ({ context, request, params }) => toggleSource(context.client, params[0], await readJsonBody(request)),
  },
  { method: 'GET', pattern: /^\/api\/wiki$/, responseSchema: WebWikiListResponseSchema, handler: ({ context }) => listWikiFiles(context.famlrHome) },
  { method: 'GET', pattern: /^\/api\/wiki\/file$/, responseSchema: WebWikiFileReadResponseSchema, handler: ({ context, url }) => readWikiFile(context.famlrHome, url.searchParams.get('path')) },
  { method: 'PUT', pattern: /^\/api\/wiki\/file$/, responseSchema: WebWikiWriteResponseSchema, handler: async ({ context, request }) => writeWikiFile(context.famlrHome, await readJsonBody(request)) },
  {
    method: 'GET',
    pattern: /^\/api\/logs$/,
    responseSchema: WebLogsReadResponseSchema,
    handler: ({ context, url }) => readLogs(context.famlrHome, url.searchParams.get('target'), url.searchParams.get('lines')),
  },
  {
    method: 'GET',
    pattern: /^\/api\/chat\/messages$/,
    responseSchema: WebChatMessagesResponseSchema,
    handler: async ({ context, url }) => listChatMessages(context.client, normalizeChatThread(url.searchParams.get('thread'))),
  },
  { method: 'POST', pattern: /^\/api\/chat$/, responseSchema: WebChatSendResponseSchema, handler: async ({ context, request }) => sendChat(context.client, await readJsonBody(request)) },
]

export function findMatchingWebRoute(method: string, pathname: string): {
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
