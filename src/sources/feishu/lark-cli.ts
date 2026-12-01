import type { Trigger, TriggerAttachment } from '../../core/index.ts'
import type { ActiveConsumer, DownloadMessageResourceOptions, LarkCommandResult, LarkConsumeHandle, LarkExecOptions, LarkExecRunner, LarkRunner, ParsedLarkError } from './types.ts'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'
import { PassThrough } from 'node:stream'
import { logStderr } from '../../core/index.ts'
import { asRecord, asString, parseJsonRecord } from '../../shared/json.ts'
import {
  buildFeishuAttachment,
  buildFeishuDownloadHint,
  extractFeishuAttachmentMeta,
  extractFeishuAttachmentMetaFromRecord,
  sanitizeAttachmentFileName,
} from './attachment-meta.ts'
import { extractMessageAttachments } from './normalizer-content.ts'
import { FEISHU_MEDIA_PRE_DOWNLOAD_LIMIT_BYTES } from './types.ts'

export {
  buildFeishuAttachment,
  buildFeishuDownloadHint,
  extractFeishuAttachmentMeta,
  extractFeishuAttachmentMetaFromRecord,
  sanitizeAttachmentFileName,
} from './attachment-meta.ts'

export function pickFirstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const string_ = asString(value)
    if (string_ !== undefined) {
      return string_
    }
  }
  return undefined
}

function resolveCommandPath(command: string): string {
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    return command
  }
  const pathEnvironment = process.env.PATH ?? ''
  for (const directory of pathEnvironment.split(path.delimiter)) {
    if (directory === '') {
      continue
    }
    const candidate = path.join(directory, command)
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return command
}

/**
 * Creates the default `LarkRunner` backed by `node:child_process.spawn`.
 */
export function createDefaultLarkRunner(larkCliBin = 'lark-cli', larkCliProfile?: string): LarkRunner {
  const resolvedBin = resolveCommandPath(larkCliBin)
  const hasProfile = larkCliProfile !== undefined && larkCliProfile !== ''
  const profilePrefix = hasProfile ? ['--profile', larkCliProfile] : []
  return {
    ...(hasProfile && { larkCliProfile }),
    async exec(arguments_: string[], options?: LarkExecOptions): Promise<LarkCommandResult> {
      return new Promise((resolve, reject) => {
        const child = spawn(resolvedBin, [...profilePrefix, ...arguments_], {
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
        child.once('error', reject)
        child.once('exit', (code) => {
          resolve({
            exitCode: code ?? 1,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
          })
        })
      })
    },
    spawnConsume(eventKey: string, arguments_: string[]): LarkConsumeHandle {
      return spawn(resolvedBin, [...profilePrefix, 'event', 'consume', eventKey, ...arguments_], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    },
  }
}

function parseNestedLarkError(errorObject: Record<string, unknown>, fallback: string): ParsedLarkError {
  const missingScopes = Array.isArray(errorObject.missing_scopes)
    ? errorObject.missing_scopes.filter((s): s is string => typeof s === 'string')
    : undefined
  return {
    subtype: pickFirstString(errorObject.subtype, errorObject.type),
    message: asString(errorObject.message) ?? fallback,
    missingScopes,
  }
}

function parseErrorLine(line: string, fallback: string): ParsedLarkError | undefined {
  const parsed = parseJsonRecord(line)
  if (!parsed) {
    return undefined
  }
  const errorObject = asRecord(parsed.error)
  if (errorObject) {
    return parseNestedLarkError(errorObject, fallback)
  }
  const code = typeof parsed.code === 'number' ? parsed.code : undefined
  const message = pickFirstString(parsed.msg, parsed.message)
  if (code !== undefined || message !== undefined) {
    return { code, message: message ?? fallback }
  }
  return undefined
}

export function parseLarkErrorEnvelope(result: LarkCommandResult): ParsedLarkError {
  const combined = `${result.stderr}\n${result.stdout}`.trim()
  for (const line of combined.split(/\r?\n/)) {
    const parsed = parseErrorLine(line, combined)
    if (parsed !== undefined) {
      return parsed
    }
  }
  return { message: combined || `lark-cli exited with code ${result.exitCode}` }
}

export function checkWithdrawnReplyError(result: LarkCommandResult): { withdrawn: boolean, message: string } {
  const parsed = parseLarkErrorEnvelope(result)
  const combined = `${result.stderr}\n${result.stdout}\n${parsed.message}`
  const isWithdrawn
    = parsed.code === 230_011
      || /\b230011\b/.test(combined)
      || /withdrawn/i.test(combined)
  return { withdrawn: isWithdrawn, message: parsed.message }
}

// pure attachment metadata helpers moved to ./attachment-meta.ts

function resolveAttachmentDateDirectory(atIso: string): string {
  if (/^\d{4}-\d{2}-\d{2}/.test(atIso)) {
    return atIso.slice(0, 10)
  }
  return new Date().toISOString().slice(0, 10)
}

function resolveUniqueAttachmentFileName(
  attachment: TriggerAttachment,
  meta: { fileKey: string, resourceType: 'image' | 'file' },
  usedFileNames?: Set<string>,
): string {
  const fallbackName = meta.resourceType === 'image' ? `${meta.fileKey}.png` : meta.fileKey
  const baseName = sanitizeAttachmentFileName(attachment.fileName, fallbackName)
  if (!usedFileNames) {
    return baseName
  }
  if (!usedFileNames.has(baseName)) {
    usedFileNames.add(baseName)
    return baseName
  }
  const uniqueName = `${sanitizeAttachmentFileName(meta.fileKey, 'attachment')}_${baseName}`
  usedFileNames.add(uniqueName)
  return uniqueName
}

async function execFeishuResourceDownload(options: {
  runner: LarkExecRunner
  meta: { messageId: string, fileKey: string, resourceType: 'image' | 'file' }
  targetDirectory: string
  safeFileName: string
}): Promise<{ ok: true } | { ok: false, error: string }> {
  const { runner, meta, targetDirectory, safeFileName } = options
  try {
    mkdirSync(targetDirectory, { recursive: true })
    const result = await runner.exec([
      'im',
      '+messages-resources-download',
      '--as',
      'bot',
      '--message-id',
      meta.messageId,
      '--file-key',
      meta.fileKey,
      '--type',
      meta.resourceType,
      '--output',
      safeFileName,
    ], { cwd: targetDirectory })
    if (result.exitCode === 0) {
      return { ok: true }
    }
    return { ok: false, error: result.stderr.trim() || result.stdout.trim() || `exit_code_${result.exitCode}` }
  }
  catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function resolveAttachmentDownloadHint(
  attachment: TriggerAttachment,
  meta: { messageId: string, fileKey: string, resourceType: 'image' | 'file' },
  effectiveProfile?: string,
): string {
  if (effectiveProfile !== undefined && effectiveProfile !== '') {
    return buildFeishuDownloadHint({ ...meta, fileName: attachment.fileName, larkCliProfile: effectiveProfile })
  }
  return attachment.downloadHint ?? buildFeishuDownloadHint({ ...meta, fileName: attachment.fileName })
}

/**
 * Downloads a Feishu message attachment (`< 20MB` or unknown size) into
 * `<famlrHome>/attachments/YYYY-MM-DD/<messageId>/` with `cwd` set to the target directory.
 * Attachments `>= 20MB` or failed downloads are returned with `pendingDownload: true`.
 */
export async function downloadMessageResource(
  options: DownloadMessageResourceOptions,
): Promise<TriggerAttachment> {
  const { runner, attachment, famlrHome, at, usedFileNames, larkCliProfile } = options
  const meta = extractFeishuAttachmentMeta(attachment)
  if (!meta) {
    return { ...attachment, pendingDownload: true, downloadError: 'missing_feishu_attachment_metadata' }
  }
  const downloadHint = resolveAttachmentDownloadHint(attachment, meta, larkCliProfile ?? runner.larkCliProfile)
  const sourceMeta = attachment.sourceMeta ?? meta
  if (attachment.sizeBytes !== undefined && attachment.sizeBytes >= FEISHU_MEDIA_PRE_DOWNLOAD_LIMIT_BYTES) {
    return { ...attachment, pendingDownload: true, downloadHint, sourceMeta }
  }

  const targetDirectory = path.join(
    famlrHome,
    'attachments',
    resolveAttachmentDateDirectory(at ?? ''),
    sanitizeAttachmentFileName(meta.messageId, 'unknown-message'),
  )
  const safeFileName = resolveUniqueAttachmentFileName(attachment, meta, usedFileNames)
  const outcome = await execFeishuResourceDownload({ runner, meta, targetDirectory, safeFileName })
  if (outcome.ok) {
    return {
      kind: attachment.kind ?? meta.resourceType,
      fileName: safeFileName,
      ...(attachment.sizeBytes !== undefined && { sizeBytes: attachment.sizeBytes }),
      localPath: path.join(targetDirectory, safeFileName),
      sourceMeta,
    }
  }
  logStderr('feishu', 'attachment.download_failed', { ...meta, error: outcome.error })
  return { ...attachment, pendingDownload: true, downloadHint, downloadError: outcome.error, sourceMeta }
}

function parseTriggerAttachmentItem(item: unknown, larkCliProfile?: string): TriggerAttachment | undefined {
  const rec = asRecord(item)
  const meta = rec ? extractFeishuAttachmentMetaFromRecord(rec) : undefined
  if (!rec || !meta) {
    return undefined
  }
  return buildFeishuAttachment({
    ...meta,
    fileName: asString(rec.fileName),
    sizeBytes: typeof rec.sizeBytes === 'number' ? rec.sizeBytes : undefined,
    larkCliProfile,
  })
}

const RAW_FETCH_FAILED_EVENT = 'attachment.raw_fetch_failed'

function extractRawMessageRecord(stdout: string): Record<string, unknown> | undefined {
  const parsed = parseJsonRecord(stdout)
  const dataRecord = asRecord(parsed?.data)
  const items = Array.isArray(dataRecord?.items) ? dataRecord.items : parsed?.items
  if (!Array.isArray(items) || items.length === 0) {
    return undefined
  }
  return asRecord(items[0])
}

async function fetchRawMessageAttachments(runner: LarkExecRunner, messageId: string): Promise<TriggerAttachment[]> {
  try {
    const result = await runner.exec([
      'api',
      'GET',
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
      '--as',
      'bot',
    ])
    if (result.exitCode !== 0) {
      logStderr('feishu', RAW_FETCH_FAILED_EVENT, {
        messageId,
        error: result.stderr.trim() || result.stdout.trim() || `exit_code_${result.exitCode}`,
      })
      return []
    }
    const rawMessage = extractRawMessageRecord(result.stdout)
    if (!rawMessage) {
      logStderr('feishu', RAW_FETCH_FAILED_EVENT, { messageId, error: 'empty_message_items' })
      return []
    }
    const messageType = pickFirstString(rawMessage.msg_type, rawMessage.message_type)
    return extractMessageAttachments(rawMessage, messageId, {
      messageType,
      larkCliProfile: runner.larkCliProfile,
    })
  }
  catch (error) {
    logStderr('feishu', RAW_FETCH_FAILED_EVENT, {
      messageId,
      error: error instanceof Error ? error.message : String(error),
    })
    return []
  }
}

async function downloadAttachmentList(options: {
  runner: LarkExecRunner
  famlrHome: string
  at?: string
  attachments: TriggerAttachment[]
}): Promise<TriggerAttachment[]> {
  const usedFileNames = new Set<string>()
  const resolved: TriggerAttachment[] = []
  for (const attachment of options.attachments) {
    resolved.push(await downloadMessageResource({
      runner: options.runner,
      attachment,
      famlrHome: options.famlrHome,
      at: options.at,
      usedFileNames,
      larkCliProfile: options.runner.larkCliProfile,
    }))
  }
  return resolved
}

export async function enrichTriggerAttachments(
  runner: LarkExecRunner,
  famlrHome: string,
  trigger: Trigger,
): Promise<Trigger> {
  const { _rawAttachmentLookup: rawLookupFlag, ...cleanMeta } = trigger.meta
  const rawAttachments = cleanMeta.attachments
  if (Array.isArray(rawAttachments) && rawAttachments.length > 0) {
    const parsed = rawAttachments
      .map(item => parseTriggerAttachmentItem(item, runner.larkCliProfile))
      .filter((item): item is TriggerAttachment => item !== undefined)
    const resolved = await downloadAttachmentList({ runner, famlrHome, at: trigger.at, attachments: parsed })
    return { ...trigger, meta: { ...cleanMeta, attachments: resolved } }
  }
  const messageId = asString(cleanMeta.messageId)
  if (rawLookupFlag !== true || messageId === undefined) {
    return trigger
  }
  const fetched = await fetchRawMessageAttachments(runner, messageId)
  if (fetched.length === 0) {
    return { ...trigger, meta: cleanMeta }
  }
  const resolved = await downloadAttachmentList({ runner, famlrHome, at: trigger.at, attachments: fetched })
  return { ...trigger, meta: { ...cleanMeta, attachments: resolved } }
}

export async function enrichTriggersAttachments(
  runner: LarkExecRunner,
  famlrHome: string,
  triggers: Trigger[],
): Promise<Trigger[]> {
  const enriched: Trigger[] = []
  for (const trigger of triggers) {
    enriched.push(await enrichTriggerAttachments(runner, famlrHome, trigger))
  }
  return enriched
}

function attachStdoutHandler(
  handle: LarkConsumeHandle,
  eventKey: string,
  onEvent: (payload: unknown) => Promise<void>,
): void {
  const stdoutRl = readline.createInterface({ input: handle.stdout, crlfDelay: Infinity })
  stdoutRl.on('line', (line) => {
    const trimmed = line.trim()
    if (trimmed === '') {
      return
    }
    try {
      const payload = JSON.parse(trimmed) as unknown
      void onEvent(payload).catch((error) => {
        logStderr('feishu', 'consumer.handle_error', {
          eventKey,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }
    catch {
      // ignore non-JSON stdout line
    }
  })
}

async function createConsumerExitPromise(handle: LarkConsumeHandle): Promise<void> {
  return new Promise<void>((resolve) => {
    let isSettled = false
    const done = (): void => {
      if (isSettled) {
        return
      }
      isSettled = true
      resolve()
    }
    handle.once('exit', done)
    handle.once('error', done)
  })
}

function attachConsumerStderr(
  consumer: ActiveConsumer,
  options: {
    stderrLines: string[]
    isSettled: () => boolean
    onReady: () => void
  },
): void {
  const { eventKey, handle } = consumer
  const stderrRl = readline.createInterface({ input: handle.stderr, crlfDelay: Infinity })
  stderrRl.on('line', (line) => {
    logStderr('feishu', 'consumer.stderr', { eventKey, line })
    if (!options.isSettled()) {
      if (options.stderrLines.length < 50) {
        options.stderrLines.push(line)
      }
      if (line.includes('[event] ready')) {
        logStderr('feishu', 'consumer.ready', { eventKey })
        options.onReady()
      }
    }
  })
}

async function awaitConsumerReady(options: {
  consumer: ActiveConsumer
  readyTimeoutMs: number
  isStopped: () => boolean
  onUnexpectedExit: (fatal: Error) => void
}): Promise<ActiveConsumer> {
  const { consumer, readyTimeoutMs, isStopped, onUnexpectedExit } = options
  const { eventKey, handle, stdinKeepAlive } = consumer
  return new Promise<ActiveConsumer>((resolve, reject) => {
    let isSettled = false
    const stderrLines: string[] = []

    const timer = setTimeout(() => {
      if (isSettled) {
        return
      }
      isSettled = true
      logStderr('feishu', 'consumer.timeout', { eventKey, timeoutMs: readyTimeoutMs })
      stdinKeepAlive.end()
      handle.kill('SIGTERM')
      reject(new Error(`Timed out waiting for [event] ready on ${eventKey}`))
    }, readyTimeoutMs)

    const failBeforeReady = (reason: string): void => {
      if (isSettled) {
        return
      }
      isSettled = true
      clearTimeout(timer)
      reject(new Error(`lark-cli event consume ${eventKey} failed before ready: ${reason}`))
    }

    attachConsumerStderr(consumer, {
      stderrLines,
      isSettled: () => isSettled,
      onReady: () => {
        isSettled = true
        clearTimeout(timer)
        resolve(consumer)
      },
    })

    handle.once('error', (error) => {
      logStderr('feishu', 'consumer.error', { eventKey, error: error.message, settled: isSettled })
      if (!isSettled) {
        failBeforeReady(error.message)
        return
      }
      if (!isStopped()) {
        onUnexpectedExit(new Error(`lark-cli event consume ${eventKey} errored: ${error.message}`))
      }
    })
    handle.once('exit', (code) => {
      logStderr('feishu', 'consumer.exit', { eventKey, code: code ?? 'null', settled: isSettled })
      if (!isSettled) {
        failBeforeReady(`exit=${code ?? 'null'} ${stderrLines.join(' | ')}`)
        return
      }
      if (!isStopped()) {
        onUnexpectedExit(new Error(`lark-cli event consume ${eventKey} exited unexpectedly with code ${code ?? 'null'}`))
      }
    })
  })
}

export async function spawnLarkConsumer(options: {
  runner: LarkRunner
  eventKey: string
  readyTimeoutMs: number
  isStopped: () => boolean
  onEvent: (payload: unknown) => Promise<void>
  onUnexpectedExit: (fatal: Error) => void
}): Promise<ActiveConsumer> {
  const { runner, eventKey, readyTimeoutMs, isStopped, onEvent, onUnexpectedExit } = options
  logStderr('feishu', 'consumer.spawn', { eventKey })
  const handle = runner.spawnConsume(eventKey, ['--as', 'bot'])
  const stdinKeepAlive = new PassThrough()
  if (handle.stdin) {
    stdinKeepAlive.pipe(handle.stdin)
  }

  const exited = createConsumerExitPromise(handle)
  attachStdoutHandler(handle, eventKey, onEvent)
  return awaitConsumerReady({
    consumer: { eventKey, handle, stdinKeepAlive, exited },
    readyTimeoutMs,
    isStopped,
    onUnexpectedExit,
  })
}
