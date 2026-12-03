import type { SourceRecord, SqliteStore } from '../store/index.ts'
import type { FetchContextRequest } from './protocol.ts'
import type { BusRpcContext } from './rpc-handlers.ts'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { BuiltinSourceId } from '../shared/constants.ts'
import { asRecord, asString, parseJsonRecord } from '../shared/json.ts'
import { HttpError } from './rpc-handlers.ts'

export interface ContextCommandResult {
  exitCode: number
  stdout: string
  stderr: string
  missingBinary?: boolean
}

export type ContextCommandRunner = (
  bin: string,
  arguments_: string[],
  options?: { cwd?: string },
) => Promise<ContextCommandResult>

const UNTRUSTED_OPEN_TAG = '[Untrusted External Data]'
const UNTRUSTED_CLOSE_TAG = '[/Untrusted External Data]'
const DEFAULT_LARK_CLI_BIN = 'lark-cli'
const PAGE_SIZE_FLAG = '--page-size'
const MISSING_SCOPE_REGEX = /missing_scope|permission denied|99991672|99991663/i
const BOT_IDENTITY_ARGS = ['--as', 'bot'] as const
const READONLY_JSON_TAIL_ARGS = ['--no-reactions', '--as', 'bot', '--format', 'json'] as const

function wrapUntrustedPayload(text: string): string {
  return `${UNTRUSTED_OPEN_TAG}\n${text}\n${UNTRUSTED_CLOSE_TAG}`
}

function resolveExecutableOnPath(command: string): string | undefined {
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    return fs.existsSync(command) ? command : undefined
  }
  const pathEnvironment = process.env.PATH ?? ''
  for (const directory of pathEnvironment.split(path.delimiter)) {
    if (directory === '') {
      continue
    }
    const candidate = path.join(directory, command)
    if (fs.existsSync(candidate)) {
      return candidate
    }
  }
  return undefined
}

const defaultCommandRunner: ContextCommandRunner = async (bin, arguments_, options) => {
  const resolved = resolveExecutableOnPath(bin)
  if (resolved === undefined) {
    return { exitCode: 127, stdout: '', stderr: `${bin}: command not found`, missingBinary: true }
  }
  return new Promise<ContextCommandResult>((resolve) => {
    const child = spawn(resolved, arguments_, {
      cwd: options?.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk)
    })
    child.once('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code
      resolve({
        exitCode: code === 'ENOENT' ? 127 : 1,
        stdout: '',
        stderr: error.message,
        ...(code === 'ENOENT' && { missingBinary: true }),
      })
    })
    child.once('exit', (code) => {
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
  })
}

function findContextSourceRecord(store: SqliteStore, requestedSource: string | undefined): SourceRecord | undefined {
  if (requestedSource !== undefined && requestedSource !== '') {
    const matched = store.sources.get(requestedSource)
    if (matched) {
      return matched
    }
  }
  return store.sources.get(BuiltinSourceId.Feishu)
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  const text = asString(value)?.trim()
  return text !== undefined && text !== '' ? text : undefined
}

function resolveLarkCliInvocation(
  store: SqliteStore,
  requestedSource: string | undefined,
): { bin: string, profilePrefix: string[] } {
  const sourceRecord = findContextSourceRecord(store, requestedSource)
  const rawBin = nonEmptyTrimmed(sourceRecord?.config?.larkCliBin)
  const rawProfile = nonEmptyTrimmed(sourceRecord?.config?.larkCliProfile)
  return {
    bin: rawBin ?? DEFAULT_LARK_CLI_BIN,
    profilePrefix: rawProfile === undefined ? [] : ['--profile', rawProfile],
  }
}

function parseJsonErrorLine(
  line: string,
  fallbackMessage: string,
): { isMissingScope: boolean, message: string, missingScopes?: string[] } | undefined {
  const record = parseJsonRecord(line)
  const errorObject = record ? asRecord(record.error) : undefined
  if (!errorObject) {
    return undefined
  }
  const subtype = asString(errorObject.subtype) ?? asString(errorObject.type)
  const message = asString(errorObject.message) ?? fallbackMessage
  const missingScopes = Array.isArray(errorObject.missing_scopes)
    ? errorObject.missing_scopes.filter((item): item is string => typeof item === 'string')
    : undefined
  const isMissingScope = subtype === 'missing_scope' || MISSING_SCOPE_REGEX.test(`${subtype ?? ''} ${message}`)
  return { isMissingScope, message, ...(missingScopes && { missingScopes }) }
}

function parseLarkFailure(result: ContextCommandResult): {
  isMissingScope: boolean
  message: string
  missingScopes?: string[]
} {
  const combined = `${result.stderr}\n${result.stdout}`.trim()
  for (const line of combined.split(/\r?\n/)) {
    const parsedLine = parseJsonErrorLine(line, combined)
    if (parsedLine !== undefined) {
      return parsedLine
    }
  }
  return {
    isMissingScope: MISSING_SCOPE_REGEX.test(combined),
    message: combined || `lark-cli exited with code ${result.exitCode}`,
  }
}

function buildErrorPayload(kind: FetchContextRequest['kind'], result: ContextCommandResult): Record<string, unknown> {
  if (result.missingBinary === true) {
    return {
      ok: false,
      kind,
      errorCode: 'command_missing',
      message: 'lark-cli is not installed or not available on PATH; proceed with the available envelope text.',
    }
  }
  const parsed = parseLarkFailure(result)
  if (parsed.isMissingScope) {
    return {
      ok: false,
      kind,
      errorCode: 'missing_scope',
      ...(parsed.missingScopes && { missingScopes: parsed.missingScopes }),
      message: `Feishu permission/scope unavailable (${parsed.message}); proceed with the available envelope text without retrying.`,
    }
  }
  return {
    ok: false,
    kind,
    errorCode: 'upstream_error',
    exitCode: result.exitCode,
    message: parsed.message,
  }
}

function sanitizeSafeSegment(raw: string | undefined, fallback: string): string {
  const base = path.basename((raw ?? '').trim()).replaceAll(/[^\w.-]/g, '_')
  if (['', '.', '..'].includes(base)) {
    return fallback
  }
  return base
}

async function handleDownloadAttachment(
  context: BusRpcContext,
  request: Extract<FetchContextRequest, { kind: 'downloadAttachment' }>,
  runner: ContextCommandRunner,
): Promise<Record<string, unknown>> {
  const famlrHome = context.famlrHome?.trim()
  if (famlrHome === undefined || famlrHome === '') {
    throw new HttpError(500, 'famlrHomeNotConfigured', 'famlrHome is not configured on BusServer for downloadAttachment')
  }
  const { bin, profilePrefix } = resolveLarkCliInvocation(context.store, request.source)
  const resourceType = request.resourceType ?? 'file'
  const dateFolder = new Date().toISOString().slice(0, 10)
  const safeMessageId = sanitizeSafeSegment(request.messageId, 'unknown-message')
  const defaultName = resourceType === 'image' ? `${sanitizeSafeSegment(request.fileKey, 'image')}.png` : sanitizeSafeSegment(request.fileKey, 'attachment')
  const safeFileName = sanitizeSafeSegment(request.fileName, defaultName)
  const targetDirectory = path.resolve(famlrHome, 'attachments', dateFolder, safeMessageId)
  fs.mkdirSync(targetDirectory, { recursive: true })

  const result = await runner(
    bin,
    [
      ...profilePrefix,
      'im',
      '+messages-resources-download',
      ...BOT_IDENTITY_ARGS,
      '--message-id',
      request.messageId,
      '--file-key',
      request.fileKey,
      '--type',
      resourceType,
      '--output',
      safeFileName,
    ],
    { cwd: targetDirectory },
  )
  if (result.exitCode !== 0) {
    return buildErrorPayload(request.kind, result)
  }
  const localPath = path.join(targetDirectory, safeFileName)
  return {
    ok: true,
    kind: request.kind,
    localPath,
    fileName: safeFileName,
    resourceType,
    content: wrapUntrustedPayload(`Downloaded attachment to ${localPath}`),
  }
}

function buildReadonlyQueryArguments(
  profilePrefix: string[],
  request: Exclude<FetchContextRequest, { kind: 'downloadAttachment' }>,
): string[] {
  switch (request.kind) {
    case 'messages': {
      return [...profilePrefix, 'im', '+messages-mget', '--message-ids', request.messageIds.join(','), ...READONLY_JSON_TAIL_ARGS]
    }
    case 'thread': {
      const limitArguments = request.limit === undefined ? [] : [PAGE_SIZE_FLAG, String(request.limit)]
      return [...profilePrefix, 'im', '+threads-messages-list', '--thread', request.threadId, ...limitArguments, ...READONLY_JSON_TAIL_ARGS]
    }
    case 'chatHistory': {
      const limitArguments = request.limit === undefined ? [] : [PAGE_SIZE_FLAG, String(request.limit)]
      return [...profilePrefix, 'im', '+chat-messages-list', '--chat-id', request.chatId, ...limitArguments, ...READONLY_JSON_TAIL_ARGS]
    }
  }
}

/**
 * Executes strictly read-only external context fetches and wraps all returned content
 * inside `[Untrusted External Data]` boundary markers.
 */
export async function handleRpcFetchContext(
  context: BusRpcContext,
  request: FetchContextRequest,
): Promise<Record<string, unknown>> {
  const runner = context.execContextCommand ?? defaultCommandRunner
  if (request.kind === 'downloadAttachment') {
    return handleDownloadAttachment(context, request, runner)
  }
  const { bin, profilePrefix } = resolveLarkCliInvocation(context.store, request.source)
  const arguments_ = buildReadonlyQueryArguments(profilePrefix, request)
  const result = await runner(bin, arguments_)
  if (result.exitCode !== 0) {
    return buildErrorPayload(request.kind, result)
  }
  return {
    ok: true,
    kind: request.kind,
    content: wrapUntrustedPayload(result.stdout.trim()),
  }
}
