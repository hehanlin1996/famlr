import type http from 'node:http'
import type { z } from 'zod'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ZodError } from 'zod'
import { BusError } from '../bus/client.ts'
import { WEB_AUTH_COOKIE_NAME } from '../shared/permissions.ts'

const execFileAsync = promisify(execFile)
const VALIDATION_FAILED_MESSAGE = 'Validation failed'

export class ApiError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.name = 'ApiError'
    this.statusCode = statusCode
    this.code = code
  }
}

export function parseSchemaBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body)
  if (!result.success) {
    const firstMessage = result.error.issues[0]?.message ?? VALIDATION_FAILED_MESSAGE
    throw new ApiError(400, 'badRequest', firstMessage)
  }
  return result.data
}

export function attachWebAuthCookie(response: http.ServerResponse, token: string): void {
  const encoded = encodeURIComponent(token.trim())
  response.setHeader(
    'set-cookie',
    `${WEB_AUTH_COOKIE_NAME}=${encoded}; HttpOnly; Path=/; SameSite=Strict`,
  )
}

export const WEB_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': 'default-src \'self\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\' https:; img-src \'self\' data: https:; font-src \'self\' data: https:; connect-src \'self\'; object-src \'none\'; base-uri \'self\'; frame-ancestors \'none\'',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
}

export function sendJson(response: http.ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(statusCode, {
    ...WEB_SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  response.end(body)
}

export function sendForbidden(response: http.ServerResponse, message: string): void {
  sendJson(response, 403, {
    error: {
      code: 'forbidden',
      message,
    },
  })
}

export function sendUnauthorized(response: http.ServerResponse): void {
  response.setHeader('www-authenticate', 'Bearer realm="famlr-web"')
  sendJson(response, 401, {
    error: {
      code: 'unauthorized',
      message: 'Missing or invalid Web console authentication token',
    },
  })
}

export function sendError(response: http.ServerResponse, error: unknown): void {
  if (error instanceof ApiError) {
    sendJson(response, error.statusCode, { error: { code: error.code, message: error.message } })
    return
  }
  if (error instanceof ZodError) {
    const firstMessage = error.issues[0]?.message ?? VALIDATION_FAILED_MESSAGE
    sendJson(response, 400, {
      error: {
        code: 'badRequest',
        message: firstMessage,
        issues: error.issues,
      },
    })
    return
  }
  if (error instanceof BusError) {
    sendJson(response, error.statusCode, { error: { code: error.code, message: error.message } })
    return
  }
  sendJson(response, 500, { error: { code: 'internalError', message: 'Internal server error' } })
}

const FORM_CSRF_CONTENT_TYPES = ['application/x-www-form-urlencoded', 'multipart/form-data']

function assertJsonContentTypeAllowed(headers: http.IncomingHttpHeaders | undefined): void {
  if (!headers) {
    return
  }
  const rawContentType = typeof headers['content-type'] === 'string' ? headers['content-type'].toLowerCase() : ''
  if (rawContentType === '') {
    return
  }
  if (FORM_CSRF_CONTENT_TYPES.some(prefix => rawContentType.startsWith(prefix))) {
    throw new ApiError(415, 'unsupportedMediaType', 'Form-encoded bodies are rejected; send application/json')
  }
  const hasBrowserOrigin = typeof headers.origin === 'string' || typeof headers['sec-fetch-site'] === 'string'
  if (hasBrowserOrigin && !rawContentType.includes('application/json')) {
    throw new ApiError(415, 'unsupportedMediaType', 'Browser mutation requests must use Content-Type: application/json')
  }
}

export type ReadableJsonRequest = AsyncIterable<Buffer | string> & {
  headers?: http.IncomingHttpHeaders
}

export async function readJsonBody(
  request: ReadableJsonRequest,
  maxBytes = 1024 * 1024,
): Promise<Record<string, unknown>> {
  assertJsonContentTypeAllowed(request.headers)
  const chunks: Buffer[] = []
  let totalBytes = 0

  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    totalBytes += buffer.length
    if (totalBytes > maxBytes) {
      throw new ApiError(413, 'payloadTooLarge', 'Request body exceeds size limit')
    }
    chunks.push(buffer)
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') {
    return {}
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  }
  catch {
    throw new ApiError(400, 'invalidJson', 'Request body must be valid JSON')
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError(400, 'badRequest', 'Request body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

export async function execCommand(
  command: string,
  arguments_: string[],
  options?: { cwd?: string, timeoutMs?: number },
): Promise<{ stdout: string, stderr: string, exitCode: number }> {
  try {
    const result = await execFileAsync(command, arguments_, {
      cwd: options?.cwd,
      timeout: options?.timeoutMs ?? 5000,
      maxBuffer: 2 * 1024 * 1024,
    })
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: 0,
    }
  }
  catch (error) {
    const execError = error as { stdout?: string, stderr?: string, code?: number | string }
    return {
      stdout: typeof execError.stdout === 'string' ? execError.stdout : '',
      stderr: typeof execError.stderr === 'string' ? execError.stderr : '',
      exitCode: typeof execError.code === 'number' ? execError.code : 1,
    }
  }
}
