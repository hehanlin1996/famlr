import type http from 'node:http'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { BusError } from '../bus/client.ts'

const execFileAsync = promisify(execFile)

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

export function sendJson(response: http.ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  response.end(body)
}

export function sendError(response: http.ServerResponse, error: unknown): void {
  if (error instanceof ApiError) {
    sendJson(response, error.statusCode, { error: { code: error.code, message: error.message } })
    return
  }
  if (error instanceof BusError) {
    sendJson(response, error.statusCode, { error: { code: error.code, message: error.message } })
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  sendJson(response, 500, { error: { code: 'internalError', message } })
}

export async function readJsonBody(
  request: http.IncomingMessage,
  maxBytes = 1024 * 1024,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let totalBytes = 0

  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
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
