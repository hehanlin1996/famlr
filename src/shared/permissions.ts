import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'

export type BusAuthRole = 'admin' | 'executor'
export type McpRole = 'main' | 'executor' | 'cli'
export type WebRouteAccess = 'public_asset' | 'owner'

export type BusRpcMethodName
  = | 'decideCandidate'
    | 'route'
    | 'reply'
    | 'ack'
    | 'report'
    | 'handback'
    | 'subscription'
    | 'query'
    | 'configure'
    | 'policyAction'
    | 'goals'
    | 'dispatch'
    | 'wikiSave'
    | 'fetchContext'
    | 'hookEvent'
    | 'daemonStatus'

export type McpToolName
  = | 'famlr_decide_candidate'
    | 'famlr_dispatch_ticket'
    | 'famlr_followup_ticket'
    | 'famlr_reply'
    | 'famlr_query'
    | 'famlr_configure'
    | 'famlr_goal'
    | 'famlr_complete'
    | 'famlr_progress'
    | 'famlr_handback'
    | 'famlr_context'
    | 'famlr_wiki_save'

export const WEB_AUTH_COOKIE_NAME = 'famlr_web_token'
export const WEB_AUTH_ENV_VAR = 'FAMLR_WEB_TOKEN'
export const WEB_AUTH_HEADER_NAME = 'x-famlr-token'

const IPV4_LOOPBACK_REGEX = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/
const IPV6_MAPPED_LOOPBACK_REGEX = /^::ffff:127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/i
const LOOPBACK_LITERALS = new Set(['localhost', '::1', '0:0:0:0:0:0:0:1'])

const ADMIN_ONLY_ROLES: readonly BusAuthRole[] = ['admin']
const ADMIN_AND_EXECUTOR_ROLES: readonly BusAuthRole[] = ['admin', 'executor']
const MAIN_AND_CLI_MCP_ROLES: readonly McpRole[] = ['main', 'cli']
const EXECUTOR_AND_CLI_MCP_ROLES: readonly McpRole[] = ['executor', 'cli']
const ALL_MCP_ROLES: readonly McpRole[] = ['main', 'executor', 'cli']

export interface RpcPermissionTarget {
  method: BusRpcMethodName
  action?: string
}

interface RpcAccessRule {
  roles: readonly BusAuthRole[]
  allowExecutorAction?: (action: string | undefined) => boolean
}

export const BUS_RPC_ACCESS_MATRIX: Readonly<Record<BusRpcMethodName, RpcAccessRule>> = {
  decideCandidate: { roles: ADMIN_ONLY_ROLES },
  route: { roles: ADMIN_ONLY_ROLES },
  reply: { roles: ADMIN_ONLY_ROLES },
  ack: { roles: ADMIN_AND_EXECUTOR_ROLES },
  report: { roles: ADMIN_AND_EXECUTOR_ROLES },
  handback: { roles: ADMIN_AND_EXECUTOR_ROLES },
  subscription: {
    roles: ADMIN_AND_EXECUTOR_ROLES,
    allowExecutorAction: action => action !== 'unsubscribe',
  },
  query: { roles: ADMIN_ONLY_ROLES },
  configure: { roles: ADMIN_ONLY_ROLES },
  policyAction: { roles: ADMIN_ONLY_ROLES },
  goals: { roles: ADMIN_ONLY_ROLES },
  dispatch: { roles: ADMIN_ONLY_ROLES },
  wikiSave: { roles: ADMIN_AND_EXECUTOR_ROLES },
  fetchContext: { roles: ADMIN_AND_EXECUTOR_ROLES },
  hookEvent: { roles: ADMIN_AND_EXECUTOR_ROLES },
  daemonStatus: { roles: ADMIN_ONLY_ROLES },
}

interface BusHttpRouteRule {
  method: string
  pattern: RegExp
  roles: readonly BusAuthRole[]
}

const BUS_HTTP_ROUTES: readonly BusHttpRouteRule[] = [
  { method: 'POST', pattern: /^\/v1\/rpc$/, roles: ADMIN_AND_EXECUTOR_ROLES },
  { method: 'POST', pattern: /^\/v1\/hooks$/, roles: ADMIN_AND_EXECUTOR_ROLES },
  { method: 'POST', pattern: /^\/v1\/triggers$/, roles: ADMIN_ONLY_ROLES },
  { method: 'POST', pattern: /^\/v1\/outbox\/claim$/, roles: ADMIN_ONLY_ROLES },
  { method: 'POST', pattern: /^\/v1\/outbox\/[^/]+\/settle$/, roles: ADMIN_ONLY_ROLES },
  { method: 'GET', pattern: /^\/v1\/sources\/[^/]+\/cursor$/, roles: ADMIN_ONLY_ROLES },
  { method: 'PUT', pattern: /^\/v1\/sources\/[^/]+\/cursor$/, roles: ADMIN_ONLY_ROLES },
]

export const MCP_TOOL_ACCESS_MATRIX: Readonly<Record<McpToolName, readonly McpRole[]>> = {
  famlr_decide_candidate: MAIN_AND_CLI_MCP_ROLES,
  famlr_dispatch_ticket: MAIN_AND_CLI_MCP_ROLES,
  famlr_followup_ticket: MAIN_AND_CLI_MCP_ROLES,
  famlr_reply: MAIN_AND_CLI_MCP_ROLES,
  famlr_query: MAIN_AND_CLI_MCP_ROLES,
  famlr_configure: MAIN_AND_CLI_MCP_ROLES,
  famlr_goal: MAIN_AND_CLI_MCP_ROLES,
  famlr_complete: EXECUTOR_AND_CLI_MCP_ROLES,
  famlr_progress: EXECUTOR_AND_CLI_MCP_ROLES,
  famlr_handback: EXECUTOR_AND_CLI_MCP_ROLES,
  famlr_context: ALL_MCP_ROLES,
  famlr_wiki_save: ALL_MCP_ROLES,
}

/**
 * Timing-safe UTF-8 token comparison shared across Bus and Web gateways.
 */
export function isConstantTimeTokenMatch(provided: string, expected: string): boolean {
  if (provided === '' || expected === '') {
    return false
  }
  const bufferA = Buffer.from(provided, 'utf8')
  const bufferB = Buffer.from(expected, 'utf8')
  if (bufferA.length !== bufferB.length) {
    return false
  }
  return timingSafeEqual(bufferA, bufferB)
}

/**
 * Returns true only when `host` resolves strictly to a local loopback interface.
 */
export function isLoopbackHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase()
  if (trimmed === '') {
    return false
  }
  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']')
    ? trimmed.slice(1, -1)
    : trimmed
  if (LOOPBACK_LITERALS.has(unwrapped)) {
    return true
  }
  return IPV4_LOOPBACK_REGEX.test(unwrapped) || IPV6_MAPPED_LOOPBACK_REGEX.test(unwrapped)
}

/**
 * Enforces that binding the Web console to any non-loopback address requires an explicit auth token.
 */
export function assertWebBindAllowed(host: string, authToken: string | undefined): void {
  if (isLoopbackHost(host)) {
    return
  }
  if (authToken !== undefined && authToken.trim() !== '') {
    return
  }
  throw new Error(
    `Refusing to bind Web console to non-loopback host "${host}" without authentication. `
    + `Configure web.authToken in famlr.config.json, pass --auth-token, or set ${WEB_AUTH_ENV_VAR}.`,
  )
}

/**
 * Checks whether a Bus HTTP `(method, pathname)` is authorized for `role` (deny-by-default for non-admin).
 */
export function isBusHttpRouteAllowed(role: BusAuthRole, method: string, pathname: string): boolean {
  if (role === 'admin') {
    return true
  }
  const matched = BUS_HTTP_ROUTES.find(rule => rule.method === method && rule.pattern.test(pathname))
  return matched ? matched.roles.includes(role) : false
}

/**
 * Checks whether a parsed Bus RPC request is authorized for `role` using the central capability matrix.
 */
export function isBusRpcAllowed(role: BusAuthRole, target: RpcPermissionTarget): boolean {
  const rule = BUS_RPC_ACCESS_MATRIX[target.method]
  if (!rule.roles.includes(role)) {
    return false
  }
  if (role === 'executor' && rule.allowExecutorAction) {
    return rule.allowExecutorAction(target.action)
  }
  return true
}

function normalizeMcpRole(role: string | undefined): McpRole {
  if (role === 'executor') {
    return 'executor'
  }
  if (role === 'main') {
    return 'main'
  }
  return 'cli'
}

/**
 * Checks whether an MCP tool should be exposed to `role` (`cli` by default when omitted).
 */
export function isMcpToolAllowed(toolName: McpToolName, role: string | undefined): boolean {
  return MCP_TOOL_ACCESS_MATRIX[toolName].includes(normalizeMcpRole(role))
}

function readCookieValue(cookieHeader: string | undefined, cookieName: string): string | undefined {
  if (cookieHeader === undefined || cookieHeader === '') {
    return undefined
  }
  for (const segment of cookieHeader.split(';')) {
    const separatorIndex = segment.indexOf('=')
    if (separatorIndex === -1) {
      continue
    }
    const name = segment.slice(0, separatorIndex).trim()
    if (name !== cookieName) {
      continue
    }
    const rawValue = segment.slice(separatorIndex + 1).trim()
    if (rawValue === '') {
      return undefined
    }
    try {
      return decodeURIComponent(rawValue)
    }
    catch {
      return rawValue
    }
  }
  return undefined
}

function extractBearerToken(authorizationHeader: string | undefined): string | undefined {
  if (authorizationHeader === undefined || authorizationHeader === '') {
    return undefined
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim())
  return match?.[1]
}

export interface WebAuthCheckInput {
  requiredAccess: WebRouteAccess
  configuredToken?: string
  authorizationHeader?: string
  customTokenHeader?: string
  cookieHeader?: string
  queryToken?: string | null
}

export interface WebAuthCheckResult {
  allowed: boolean
  shouldSetCookie: boolean
}

/**
 * Evaluates Web gateway authentication for a route (`owner` by default for all API/SSE routes).
 */
export function verifyWebAccess(input: WebAuthCheckInput): WebAuthCheckResult {
  const expected = input.configuredToken?.trim()
  if (expected === undefined || expected === '') {
    return { allowed: true, shouldSetCookie: false }
  }

  const queryCandidate = input.queryToken ?? undefined
  const isQueryMatch = queryCandidate !== undefined && isConstantTimeTokenMatch(queryCandidate, expected)
  if (input.requiredAccess === 'public_asset') {
    return { allowed: true, shouldSetCookie: isQueryMatch }
  }

  if (isQueryMatch) {
    return { allowed: true, shouldSetCookie: true }
  }

  const candidates = [
    extractBearerToken(input.authorizationHeader),
    input.customTokenHeader?.trim(),
    readCookieValue(input.cookieHeader, WEB_AUTH_COOKIE_NAME),
  ]
  const isHeaderOrCookieMatch = candidates.some(
    candidate => candidate !== undefined && isConstantTimeTokenMatch(candidate, expected),
  )
  return { allowed: isHeaderOrCookieMatch, shouldSetCookie: false }
}

const MUTATING_HTTP_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const ALLOWED_SEC_FETCH_SITES: ReadonlySet<string> = new Set(['same-origin', 'none'])

export interface WebOriginCheckInput {
  method: string
  isTokenConfigured: boolean
  hostHeader?: string
  originHeader?: string
  secFetchSiteHeader?: string
}

export interface WebOriginCheckResult {
  allowed: boolean
  reason?: string
}

function stripPortFromHostHeader(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase()
  if (trimmed.startsWith('[')) {
    const closeBracket = trimmed.indexOf(']')
    return closeBracket === -1 ? trimmed : trimmed.slice(0, closeBracket + 1)
  }
  const colonIndex = trimmed.lastIndexOf(':')
  return colonIndex === -1 ? trimmed : trimmed.slice(0, colonIndex)
}

function isOriginMatchingHost(originHeader: string, hostHeader: string | undefined): boolean {
  const normalizedHost = hostHeader?.trim().toLowerCase() ?? ''
  if (normalizedHost === '' || originHeader.trim().toLowerCase() === 'null') {
    return false
  }
  try {
    const parsedOrigin = new URL(originHeader)
    return parsedOrigin.host.toLowerCase() === normalizedHost
  }
  catch {
    return false
  }
}

function isUnauthenticatedHostAllowed(isTokenConfigured: boolean, hostHeader: string | undefined): boolean {
  if (isTokenConfigured || hostHeader === undefined || hostHeader.trim() === '') {
    return true
  }
  return isLoopbackHost(stripPortFromHostHeader(hostHeader))
}

function checkBrowserMutationHeaders(input: WebOriginCheckInput): WebOriginCheckResult {
  const secFetchSite = input.secFetchSiteHeader?.trim().toLowerCase() ?? ''
  if (secFetchSite !== '' && !ALLOWED_SEC_FETCH_SITES.has(secFetchSite)) {
    return { allowed: false, reason: `Cross-site browser mutation blocked (Sec-Fetch-Site: ${secFetchSite})` }
  }
  const origin = input.originHeader?.trim() ?? ''
  if (origin !== '' && !isOriginMatchingHost(origin, input.hostHeader)) {
    return { allowed: false, reason: 'Cross-origin browser mutation blocked (Origin mismatch)' }
  }
  return { allowed: true }
}

/**
 * Protects the Web gateway against DNS rebinding (on unauthenticated loopback) and
 * cross-site browser mutations (Localhost CSRF via `fetch(..., { mode: 'no-cors' })` or `<form>`).
 */
export function verifyWebMutationOriginAndHost(input: WebOriginCheckInput): WebOriginCheckResult {
  if (!isUnauthenticatedHostAllowed(input.isTokenConfigured, input.hostHeader)) {
    return { allowed: false, reason: 'Unauthenticated Web console rejects non-loopback Host headers (DNS rebinding guard)' }
  }
  if (!MUTATING_HTTP_METHODS.has(input.method.toUpperCase())) {
    return { allowed: true }
  }
  return checkBrowserMutationHeaders(input)
}
