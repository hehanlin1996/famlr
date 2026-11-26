import type { Writable } from 'node:stream'
import type { Thread, ThreadReference, Trigger } from '../core/index.ts'
import type { OutboxRow, PolicyConfig, SourceRecord } from '../store/index.ts'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { BusClient } from '../bus/client.ts'
import { isoTime, key } from '../core/index.ts'

export const FeishuSourceConfigSchema = z.object({
  larkCliBin: z.string().min(1).default('lark-cli'),
  larkCliProfile: z.string().min(1).optional(),
  botOpenId: z.string().optional(),
  botAppId: z.string().optional(),
  ownerOpenId: z.string().default(''),
  allowedChats: z.array(z.string()).default([]),
  backfillWindowHours: z.number().positive().default(24),
})

export type FeishuSourceConfig = z.infer<typeof FeishuSourceConfigSchema>

export interface LarkCommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface LarkConsumeHandle {
  stdout: NodeJS.ReadableStream
  stderr: NodeJS.ReadableStream
  stdin?: Writable | null
  readonly pid?: number
  kill: (signal?: NodeJS.Signals) => boolean
  once: ((event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void) => this)
    & ((event: 'error', listener: (error: Error) => void) => this)
}

export interface LarkRunner {
  exec: (arguments_: string[]) => Promise<LarkCommandResult>
  spawnConsume: (eventKey: string, arguments_: string[]) => LarkConsumeHandle
}

export type NormalizedFeishuCardAction
  = | { kind: 'stop_ticket', ticketId: string }
    | { kind: 'retry_ticket', ticketId: string }
    | { kind: 'trigger', trigger: Trigger }

interface FeishuNotice {
  at: string
  phase: 'backfill' | 'stream'
  subtype: string
  message: string
  missingScopes?: string[]
}

interface FeishuCursor {
  lastBackfillAt?: string
  notices?: FeishuNotice[]
}

interface ActiveConsumer {
  eventKey: string
  handle: LarkConsumeHandle
  stdinKeepAlive: PassThrough
  exited: Promise<void>
}

export interface FeishuSourceDaemonOptions {
  client: BusClient
  config: FeishuSourceConfig
  runner?: LarkRunner
  outboxPollMs?: number
  readyTimeoutMs?: number
  onFatalError?: (error: Error) => void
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
 * Returns a default `SourceRecord` for the built-in `feishu` daemon source.
 */
export function createDefaultFeishuSourceRecord(): SourceRecord {
  return {
    id: 'feishu',
    title: 'Built-in Feishu',
    kind: 'daemon',
    command: 'famlr internal source-feishu',
    mode: 'auto',
    config: {},
    enabled: false,
  }
}

/**
 * Creates the default `LarkRunner` backed by `node:child_process.spawn`.
 */
export function createDefaultLarkRunner(larkCliBin = 'lark-cli', larkCliProfile?: string): LarkRunner {
  const resolvedBin = resolveCommandPath(larkCliBin)
  const profilePrefix = larkCliProfile !== undefined && larkCliProfile !== ''
    ? ['--profile', larkCliProfile]
    : []
  return {
    async exec(arguments_: string[]): Promise<LarkCommandResult> {
      return new Promise((resolve, reject) => {
        const child = spawn(resolvedBin, [...profilePrefix, ...arguments_], {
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function parseNumericTimestamp(rawNumber: number): string {
  const ms = rawNumber < 1e12 ? rawNumber * 1000 : rawNumber
  return new Date(ms).toISOString()
}

function parseFeishuTimestamp(rawTime: unknown): string {
  if (typeof rawTime === 'number' && Number.isFinite(rawTime)) {
    return parseNumericTimestamp(rawTime)
  }
  if (typeof rawTime !== 'string' || rawTime.trim() === '') {
    return new Date().toISOString()
  }
  const trimmed = rawTime.trim()
  if (/^\d+$/.test(trimmed)) {
    return parseNumericTimestamp(Number(trimmed))
  }
  try {
    return isoTime(trimmed)
  }
  catch {
    return new Date().toISOString()
  }
}

function extractPostLineText(line: unknown): string {
  if (!Array.isArray(line)) {
    return ''
  }
  const lineParts: string[] = []
  for (const element of line) {
    const rec = asRecord(element)
    const text = asString(rec?.text)
    if (text !== undefined) {
      lineParts.push(text)
    }
  }
  return lineParts.join('')
}

function extractPostText(postObject: Record<string, unknown>): string {
  const localeObject
    = asRecord(postObject.zh_cn) ?? asRecord(postObject.en_us) ?? asRecord(postObject.ja_jp) ?? postObject
  const parts: string[] = []
  const title = asString(localeObject.title)
  if (title !== undefined) {
    parts.push(title)
  }

  const content = localeObject.content
  if (Array.isArray(content)) {
    for (const line of content) {
      const lineText = extractPostLineText(line)
      if (lineText !== '') {
        parts.push(lineText)
      }
    }
  }
  return parts.join('\n').trim()
}

function parseJsonRecord(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) {
    return undefined
  }
  try {
    return asRecord(JSON.parse(trimmed) as unknown)
  }
  catch {
    return undefined
  }
}

function extractTextFromContentRecord(
  record: Record<string, unknown>,
  messageType?: string,
): string | undefined {
  const text = asString(record.text)
  if (text !== undefined) {
    return text
  }
  const hasPostFields
    = messageType === 'post'
      || record.zh_cn !== undefined
      || record.en_us !== undefined
      || record.content !== undefined
  if (!hasPostFields) {
    return undefined
  }
  const postText = extractPostText(record)
  return postText === '' ? undefined : postText
}

function extractMessageText(message: Record<string, unknown>, messageType?: string): string {
  const directText = asString(message.text)
  if (directText !== undefined) {
    return directText
  }

  const body = asRecord(message.body)
  const rawContent = body?.content ?? message.content
  if (typeof rawContent === 'string') {
    const parsed = parseJsonRecord(rawContent)
    if (parsed !== undefined) {
      const extracted = extractTextFromContentRecord(parsed, messageType)
      if (extracted !== undefined) {
        return extracted
      }
    }
    return rawContent
  }

  const contentRec = asRecord(rawContent)
  if (contentRec !== undefined) {
    return asString(contentRec.text) ?? extractPostText(contentRec)
  }

  return ''
}

function pickFirstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const string_ = asString(value)
    if (string_ !== undefined) {
      return string_
    }
  }
  return undefined
}

function isBotIdentity(
  senderId: string,
  senderAppId: string | undefined,
  config: FeishuSourceConfig,
): boolean {
  if (config.botOpenId !== undefined && config.botOpenId !== '' && senderId === config.botOpenId) {
    return true
  }
  if (config.botAppId === undefined || config.botAppId === '') {
    return false
  }
  return senderId === config.botAppId || senderAppId === config.botAppId
}

function resolveValidSenderId(
  sender: Record<string, unknown> | undefined,
  root: Record<string, unknown>,
  config: FeishuSourceConfig,
): string | undefined {
  const senderRec = sender ?? {}
  const senderType = pickFirstString(senderRec.sender_type, root.sender_type)
  if (senderType === 'bot' || senderType === 'app') {
    return undefined
  }

  const senderIdObject = asRecord(senderRec.sender_id) ?? {}
  const senderId = pickFirstString(
    senderIdObject.open_id,
    senderRec.id,
    senderIdObject.user_id,
    root.sender_id,
  )
  if (senderId === undefined) {
    return undefined
  }

  const senderAppId = asString(senderIdObject.app_id)
  return isBotIdentity(senderId, senderAppId, config) ? undefined : senderId
}

interface MessageTriggerParameters {
  messageId: string
  chatId: string
  senderId: string
  senderName?: string
  rootId?: string
  chatType?: string
  feishuThreadId?: string
  at: string
  text: string
  isOwner: boolean
}

function buildMessageTrigger(parameters: MessageTriggerParameters): Trigger {
  const thread: ThreadReference = {
    source: 'feishu',
    id: `${parameters.chatId}:${parameters.rootId ?? parameters.messageId}`,
  }
  return {
    id: key('feishu', parameters.messageId),
    source: 'feishu',
    externalId: parameters.messageId,
    threads: [thread],
    actor: {
      source: 'feishu',
      id: parameters.senderId,
      ...(parameters.senderName !== undefined && { name: parameters.senderName }),
    },
    isOwner: parameters.isOwner,
    strength: 'explicit',
    at: parameters.at,
    text: parameters.text,
    channel: {
      source: 'feishu',
      thread,
      replyTo: parameters.messageId,
      meta: {
        chatId: parameters.chatId,
        ...(parameters.rootId !== undefined && { rootId: parameters.rootId }),
        ...(parameters.chatType !== undefined && { chatType: parameters.chatType }),
      },
    },
    meta: {
      chatId: parameters.chatId,
      messageId: parameters.messageId,
      ...(parameters.rootId !== undefined && { rootId: parameters.rootId }),
      ...(parameters.feishuThreadId !== undefined && { feishuThreadId: parameters.feishuThreadId }),
    },
  }
}

function isAllowedFeishuChat(chatId: string, config: FeishuSourceConfig): boolean {
  return config.allowedChats.length === 0 || config.allowedChats.includes(chatId)
}

function unwrapMessagePayload(raw: unknown): {
  root: Record<string, unknown>
  header: Record<string, unknown>
  message: Record<string, unknown>
  sender: Record<string, unknown> | undefined
} | undefined {
  const root = asRecord(raw)
  if (!root) {
    return undefined
  }
  const header = asRecord(root.header) ?? {}
  const event = asRecord(root.event) ?? root
  const message = asRecord(event.message) ?? event
  const sender = asRecord(event.sender) ?? asRecord(message.sender)
  return { root, header, message, sender }
}

/**
 * Normalizes a Feishu `im.message.receive_v1` event or `im +chat-messages-list` item
 * into a `Trigger`, dropping bot self-echoes and enforcing owner & allowed-chat rules.
 */
export function normalizeFeishuMessageEvent(
  raw: unknown,
  config: FeishuSourceConfig,
): Trigger | undefined {
  const unwrapped = unwrapMessagePayload(raw)
  if (!unwrapped) {
    return undefined
  }

  const { root, header, message, sender } = unwrapped
  const senderId = resolveValidSenderId(sender, root, config)
  const messageId = asString(message.message_id)
  const chatId = asString(message.chat_id)
  if (senderId === undefined || messageId === undefined || chatId === undefined) {
    return undefined
  }
  if (!isAllowedFeishuChat(chatId, config)) {
    return undefined
  }

  const messageType = pickFirstString(message.message_type, message.msg_type)
  const senderRec = sender ?? {}
  return buildMessageTrigger({
    messageId,
    chatId,
    senderId,
    senderName: asString(senderRec.name),
    rootId: asString(message.root_id),
    chatType: asString(message.chat_type),
    feishuThreadId: asString(message.thread_id),
    at: parseFeishuTimestamp(message.create_time ?? header.create_time),
    text: extractMessageText(message, messageType),
    isOwner: config.ownerOpenId !== '' && senderId === config.ownerOpenId,
  })
}

interface CardActionTriggerParameters {
  eventId?: string
  operatorId: string
  chatId: string
  messageId: string
  rootId?: string
  at: string
  text: string
  value: Record<string, unknown>
}

function buildCardActionTrigger(parameters: CardActionTriggerParameters): Trigger {
  const thread: ThreadReference = {
    source: 'feishu',
    id: `${parameters.chatId}:${parameters.rootId ?? parameters.messageId}`,
  }
  return {
    id: key('feishu-card', parameters.eventId ?? `${parameters.chatId}:${parameters.messageId}:${parameters.at}`),
    source: 'feishu',
    ...(parameters.eventId !== undefined && { externalId: parameters.eventId }),
    threads: [thread],
    actor: {
      source: 'feishu',
      id: parameters.operatorId,
    },
    isOwner: true,
    strength: 'explicit',
    at: parameters.at,
    text: parameters.text,
    channel: {
      source: 'feishu',
      thread,
      replyTo: parameters.messageId,
      meta: {
        chatId: parameters.chatId,
        ...(parameters.rootId !== undefined && { rootId: parameters.rootId }),
      },
    },
    meta: {
      cardAction: parameters.value,
      chatId: parameters.chatId,
      messageId: parameters.messageId,
    },
  }
}

function matchCardTicketAction(
  actionKind: string | undefined,
  ticketId: string | undefined,
): NormalizedFeishuCardAction | undefined {
  if (ticketId === undefined) {
    return undefined
  }
  if (actionKind === 'stop_ticket' || actionKind === 'stopTicket') {
    return { kind: 'stop_ticket', ticketId }
  }
  if (actionKind === 'retry_ticket' || actionKind === 'retryTicket') {
    return { kind: 'retry_ticket', ticketId }
  }
  return undefined
}

interface NormalizedCardTriggerInput {
  event: Record<string, unknown>
  root: Record<string, unknown>
  operatorId: string
  action: Record<string, unknown>
  value: Record<string, unknown>
  actionKind: string | undefined
}

function buildNormalizedCardTrigger(input: NormalizedCardTriggerInput): NormalizedFeishuCardAction {
  const { event, root, operatorId, action, value, actionKind } = input
  const header = asRecord(root.header) ?? {}
  const context = asRecord(event.context) ?? asRecord(root.context) ?? {}
  const chatId = pickFirstString(context.open_chat_id, context.chat_id, value.chatId) ?? 'card'
  const messageId
    = pickFirstString(context.open_message_id, context.message_id, value.messageId) ?? 'card'
  const text = pickFirstString(value.text, value.prompt, action.input_value, actionKind) ?? ''

  return {
    kind: 'trigger',
    trigger: buildCardActionTrigger({
      eventId: pickFirstString(header.event_id, root.event_id),
      operatorId,
      chatId,
      messageId,
      rootId: pickFirstString(context.root_id, value.rootId),
      at: parseFeishuTimestamp(header.create_time ?? event.create_time),
      text,
      value,
    }),
  }
}

function unwrapOwnerCardAction(
  raw: unknown,
  config: FeishuSourceConfig,
): { event: Record<string, unknown>, root: Record<string, unknown>, operatorId: string } | undefined {
  const root = asRecord(raw)
  if (!root || config.ownerOpenId === '') {
    return undefined
  }

  const event = asRecord(root.event) ?? root
  const operator = asRecord(event.operator) ?? {}
  const operatorId = pickFirstString(
    operator.open_id,
    operator.user_id,
    event.operator_id,
    root.operator_id,
  )
  if (operatorId !== config.ownerOpenId) {
    return undefined
  }

  return { event, root, operatorId }
}

/**
 * Normalizes a Feishu `card.action.trigger` event, rejecting any click where
 * `operator_id !== config.ownerOpenId`.
 */
export function normalizeFeishuCardAction(
  raw: unknown,
  config: FeishuSourceConfig,
): NormalizedFeishuCardAction | undefined {
  const unwrapped = unwrapOwnerCardAction(raw, config)
  if (!unwrapped) {
    return undefined
  }

  const { event, root, operatorId } = unwrapped
  const action = asRecord(event.action) ?? asRecord(root.action) ?? {}
  const value = asRecord(action.value) ?? asRecord(root.value) ?? {}
  const actionKind = pickFirstString(value.kind, value.action, value.type)
  const ticketId = pickFirstString(value.ticketId, value.ticket_id)
  const ticketAction = matchCardTicketAction(actionKind, ticketId)
  if (ticketAction) {
    return ticketAction
  }

  return buildNormalizedCardTrigger({ event, root, operatorId, action, value, actionKind })
}

interface ParsedLarkError {
  subtype?: string
  code?: number
  message: string
  missingScopes?: string[]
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

function parseLarkErrorEnvelope(result: LarkCommandResult): ParsedLarkError {
  const combined = `${result.stderr}\n${result.stdout}`.trim()
  for (const line of combined.split(/\r?\n/)) {
    const parsed = parseErrorLine(line, combined)
    if (parsed !== undefined) {
      return parsed
    }
  }
  return { message: combined || `lark-cli exited with code ${result.exitCode}` }
}

function checkWithdrawnReplyError(result: LarkCommandResult): { withdrawn: boolean, message: string } {
  const parsed = parseLarkErrorEnvelope(result)
  const combined = `${result.stderr}\n${result.stdout}\n${parsed.message}`
  const isWithdrawn
    = parsed.code === 230_011
      || /\b230011\b/.test(combined)
      || /withdrawn/i.test(combined)
  return { withdrawn: isWithdrawn, message: parsed.message }
}

function extractReplyTarget(row: OutboxRow): string | undefined {
  const replyTo = row.message.channel.replyTo
  if (replyTo !== undefined && replyTo !== '') {
    return replyTo
  }
  const threadId = row.message.channel.thread.id
  const colonIndex = threadId.indexOf(':')
  if (colonIndex !== -1 && colonIndex + 1 < threadId.length) {
    return threadId.slice(colonIndex + 1)
  }
  return undefined
}

function extractBackfillItems(parsed: Record<string, unknown>): unknown[] {
  if (Array.isArray(parsed.messages)) {
    return parsed.messages
  }
  if (Array.isArray(parsed.items)) {
    return parsed.items
  }
  const dataRecord = asRecord(parsed.data)
  if (dataRecord && Array.isArray(dataRecord.items)) {
    return dataRecord.items
  }
  return []
}

/**
 * Long-lived Feishu source daemon managing `lark-cli event consume` streams,
 * startup backfill, owner-only card callbacks, and threaded outbox delivery.
 */
export class FeishuSourceDaemon {
  private readonly client: BusClient
  private readonly config: FeishuSourceConfig
  private readonly runner: LarkRunner
  private readonly outboxPollMs: number
  private readonly readyTimeoutMs: number
  private readonly onFatalError?: (error: Error) => void

  private readonly consumers: ActiveConsumer[] = []
  private outboxTimer?: NodeJS.Timeout
  private outboxInFlight = false
  private stopped = false

  constructor(options: FeishuSourceDaemonOptions) {
    this.client = options.client
    this.config = options.config
    this.runner = options.runner ?? createDefaultLarkRunner(options.config.larkCliBin, options.config.larkCliProfile)
    this.outboxPollMs = options.outboxPollMs ?? 500
    this.readyTimeoutMs = options.readyTimeoutMs ?? 15_000
    this.onFatalError = options.onFatalError
  }

  private async discoverBackfillChats(): Promise<string[]> {
    if (this.config.allowedChats.length > 0) {
      return [...this.config.allowedChats]
    }
    try {
      const result = await this.client.rpc<{ items: Thread[] }>({
        method: 'query',
        target: 'threads',
        limit: 200,
      })
      const discovered = new Set<string>()
      for (const thread of result.items) {
        if (thread.ref.source !== 'feishu') {
          continue
        }
        const colonIndex = thread.ref.id.indexOf(':')
        const chatId = colonIndex > 0 ? thread.ref.id.slice(0, colonIndex) : thread.ref.id
        if (chatId !== '' && chatId !== 'card') {
          discovered.add(chatId)
        }
      }
      return [...discovered]
    }
    catch {
      return []
    }
  }

  private buildBackfillErrorNotice(result: LarkCommandResult, endIso: string): FeishuNotice {
    const errorInfo = parseLarkErrorEnvelope(result)
    const isMissingScope
      = errorInfo.subtype === 'missing_scope' || /missing_scope/i.test(errorInfo.message)
    return {
      at: endIso,
      phase: 'backfill',
      subtype: isMissingScope ? 'missing_scope' : (errorInfo.subtype ?? 'backfill_error'),
      message: errorInfo.message,
      ...(isMissingScope && { missingScopes: errorInfo.missingScopes }),
    }
  }

  private normalizeBackfillItems(stdout: string, chatId: string): Trigger[] {
    const parsed = JSON.parse(stdout || '{}') as Record<string, unknown>
    const triggers: Trigger[] = []
    for (const item of extractBackfillItems(parsed)) {
      const itemRec = asRecord(item)
      const payload = itemRec && itemRec.chat_id === undefined ? { ...itemRec, chat_id: chatId } : item
      const normalized = normalizeFeishuMessageEvent(payload, this.config)
      if (normalized) {
        triggers.push(normalized)
      }
    }
    return triggers
  }

  private async backfillChat(
    chatId: string,
    startIso: string,
    endIso: string,
  ): Promise<FeishuNotice | undefined> {
    try {
      const result = await this.runner.exec([
        'im',
        '+chat-messages-list',
        '--as',
        'bot',
        '--chat-id',
        chatId,
        '--start',
        startIso,
        '--end',
        endIso,
        '--order',
        'asc',
        '--page-all',
        '--format',
        'json',
      ])

      if (result.exitCode !== 0) {
        return this.buildBackfillErrorNotice(result, endIso)
      }

      const triggers = this.normalizeBackfillItems(result.stdout, chatId)
      if (triggers.length > 0) {
        await this.client.submitTriggers(triggers)
      }
      return undefined
    }
    catch (error) {
      return {
        at: endIso,
        phase: 'backfill',
        subtype: 'backfill_exception',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private async updateBackfillCursor(endIso: string, notices: FeishuNotice[]): Promise<void> {
    try {
      const existing = ((await this.client.getCursor('feishu')) as FeishuCursor | null) ?? {}
      const nextCursor: FeishuCursor = {
        ...existing,
        lastBackfillAt: endIso,
        ...(notices.length > 0 && { notices: [...(existing.notices ?? []).slice(-9), ...notices] }),
      }
      await this.client.setCursor('feishu', nextCursor)
    }
    catch {
      // non-fatal cursor update failure
    }
  }

  private async runStartupBackfill(): Promise<void> {
    const chatIds = await this.discoverBackfillChats()
    if (chatIds.length === 0) {
      return
    }

    const now = new Date()
    const start = new Date(now.getTime() - this.config.backfillWindowHours * 3_600_000)
    const startIso = start.toISOString()
    const endIso = now.toISOString()
    const notices: FeishuNotice[] = []

    for (const chatId of chatIds) {
      const notice = await this.backfillChat(chatId, startIso, endIso)
      if (notice) {
        notices.push(notice)
      }
    }

    await this.updateBackfillCursor(endIso, notices)
  }

  private attachStdoutHandler(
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
          console.error(`[feishu] failed to handle ${eventKey}:`, error)
        })
      }
      catch {
        // ignore non-JSON stdout line
      }
    })
  }

  private async createConsumerExitPromise(handle: LarkConsumeHandle): Promise<void> {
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

  private async awaitReadyOrFailure(
    consumer: ActiveConsumer,
  ): Promise<ActiveConsumer> {
    const { eventKey, handle, stdinKeepAlive } = consumer
    return new Promise<ActiveConsumer>((resolve, reject) => {
      let isSettled = false
      const stderrLines: string[] = []
      const stderrRl = readline.createInterface({ input: handle.stderr, crlfDelay: Infinity })

      const timer = setTimeout(() => {
        if (isSettled) {
          return
        }
        isSettled = true
        stdinKeepAlive.end()
        handle.kill('SIGTERM')
        reject(new Error(`Timed out waiting for [event] ready on ${eventKey}`))
      }, this.readyTimeoutMs)

      const failBeforeReady = (reason: string): void => {
        if (isSettled) {
          return
        }
        isSettled = true
        clearTimeout(timer)
        reject(new Error(`lark-cli event consume ${eventKey} failed before ready: ${reason}`))
      }

      stderrRl.on('line', (line) => {
        stderrLines.push(line)
        if (!isSettled && line.includes('[event] ready')) {
          isSettled = true
          clearTimeout(timer)
          resolve(consumer)
        }
      })

      handle.once('error', (error) => {
        if (!isSettled) {
          failBeforeReady(error.message)
          return
        }
        if (!this.stopped) {
          const fatal = new Error(`lark-cli event consume ${eventKey} errored: ${error.message}`)
          void this.stop().finally(() => this.onFatalError?.(fatal))
        }
      })
      handle.once('exit', (code) => {
        if (!isSettled) {
          failBeforeReady(`exit=${code ?? 'null'} ${stderrLines.join(' | ')}`)
          return
        }
        if (!this.stopped) {
          const fatal = new Error(`lark-cli event consume ${eventKey} exited unexpectedly with code ${code ?? 'null'}`)
          void this.stop().finally(() => this.onFatalError?.(fatal))
        }
      })
    })
  }

  private async spawnAndAwaitReady(
    eventKey: string,
    onEvent: (payload: unknown) => Promise<void>,
  ): Promise<ActiveConsumer> {
    const handle = this.runner.spawnConsume(eventKey, ['--as', 'bot'])
    const stdinKeepAlive = new PassThrough()
    if (handle.stdin) {
      stdinKeepAlive.pipe(handle.stdin)
    }

    const exited = this.createConsumerExitPromise(handle)
    this.attachStdoutHandler(handle, eventKey, onEvent)
    return this.awaitReadyOrFailure({ eventKey, handle, stdinKeepAlive, exited })
  }

  private async handleMessageEvent(payload: unknown): Promise<void> {
    const trigger = normalizeFeishuMessageEvent(payload, this.config)
    if (!trigger) {
      return
    }
    await this.client.submitTrigger(trigger)
  }

  private async handleCardActionEvent(payload: unknown): Promise<void> {
    const action = normalizeFeishuCardAction(payload, this.config)
    if (!action) {
      return
    }

    if (action.kind === 'stop_ticket') {
      await this.client.rpc({
        method: 'policyAction',
        action: 'stopTicket',
        ticketId: action.ticketId,
        reason: 'Stopped via Feishu card action',
      })
      return
    }

    if (action.kind === 'retry_ticket') {
      await this.client.rpc({
        method: 'policyAction',
        action: 'retryTicket',
        ticketId: action.ticketId,
      })
      return
    }

    await this.client.submitTrigger(action.trigger)
  }

  private scheduleOutboxPoll(): void {
    if (this.stopped) {
      return
    }
    this.outboxTimer = setTimeout(() => {
      void this.drainOutboxOnce().finally(() => {
        this.scheduleOutboxPoll()
      })
    }, this.outboxPollMs)
  }

  private async deliverOutboxRow(row: OutboxRow): Promise<void> {
    const messageId = extractReplyTarget(row)
    if (messageId === undefined) {
      await this.client.settleOutbox(row.id, {
        status: 'gone',
        reason: 'Missing Feishu replyTo message_id',
      })
      return
    }

    const idempotencyKey = row.id.length > 50 ? key('feishu-idem', row.id) : row.id
    const cardJson = asString(row.message.channel.meta?.cardJson)
    const arguments_ = cardJson === undefined
      ? [
          'im',
          '+messages-reply',
          '--as',
          'bot',
          '--message-id',
          messageId,
          '--markdown',
          row.message.text,
          '--reply-in-thread',
          '--idempotency-key',
          idempotencyKey,
        ]
      : [
          'im',
          '+messages-reply',
          '--as',
          'bot',
          '--message-id',
          messageId,
          '--msg-type',
          'interactive',
          '--content',
          cardJson,
          '--reply-in-thread',
          '--idempotency-key',
          idempotencyKey,
        ]

    try {
      const result = await this.runner.exec(arguments_)
      if (result.exitCode === 0) {
        await this.client.settleOutbox(row.id, { status: 'sent' })
        return
      }

      const { withdrawn, message } = checkWithdrawnReplyError(result)
      if (withdrawn) {
        await this.client.settleOutbox(row.id, { status: 'gone', reason: message })
        return
      }

      await this.client.settleOutbox(row.id, { status: 'retry', error: message })
    }
    catch (error) {
      await this.client.settleOutbox(row.id, {
        status: 'retry',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async start(): Promise<void> {
    this.stopped = false
    await this.runStartupBackfill()

    try {
      const messageConsumer = await this.spawnAndAwaitReady('im.message.receive_v1', async payload =>
        this.handleMessageEvent(payload))
      this.consumers.push(messageConsumer)

      const cardConsumer = await this.spawnAndAwaitReady('card.action.trigger', async payload =>
        this.handleCardActionEvent(payload))
      this.consumers.push(cardConsumer)
    }
    catch (error) {
      await this.stop()
      throw error
    }

    this.scheduleOutboxPoll()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.outboxTimer) {
      clearTimeout(this.outboxTimer)
      this.outboxTimer = undefined
    }

    const active = [...this.consumers]
    this.consumers.length = 0

    for (const consumer of active) {
      if (!consumer.stdinKeepAlive.writableEnded) {
        consumer.stdinKeepAlive.end()
      }
      const stdin = consumer.handle.stdin
      if (stdin && !stdin.destroyed && !stdin.writableEnded) {
        stdin.end()
      }
      consumer.handle.kill('SIGTERM')
    }

    await Promise.all(
      active.map(async (c) => {
        await c.exited
        const stdin = c.handle.stdin
        if (stdin && !stdin.destroyed && !stdin.writableFinished) {
          await new Promise<void>((resolve) => {
            let timer: NodeJS.Timeout | undefined
            const done = (): void => {
              clearTimeout(timer)
              resolve()
            }
            timer = setTimeout(done, 250)
            stdin.once('finish', done)
            stdin.once('close', done)
          })
        }
      }),
    )
  }

  async drainOutboxOnce(): Promise<void> {
    if (this.stopped || this.outboxInFlight) {
      return
    }
    this.outboxInFlight = true
    try {
      const items = await this.client.claimOutbox('feishu', 10)
      for (const row of items) {
        if (this.stopped) {
          break
        }
        await this.deliverOutboxRow(row)
      }
    }
    catch (error) {
      if (!this.stopped) {
        console.error('[feishu] outbox poll failed:', error)
      }
    }
    finally {
      this.outboxInFlight = false
    }
  }
}

async function loadFeishuDaemonConfig(client: BusClient): Promise<FeishuSourceConfig | undefined> {
  const sourcesResult = await client.rpc<{ items: SourceRecord[] }>({
    method: 'query',
    target: 'sources',
  })
  const feishuSource = sourcesResult.items.find(s => s.id === 'feishu')
  if (!feishuSource || !feishuSource.enabled) {
    return undefined
  }

  const policyEntry = await client.rpc<{ value: PolicyConfig } | null>({
    method: 'query',
    target: 'policy',
  })
  const parsedConfig = FeishuSourceConfigSchema.parse(feishuSource.config ?? {})
  const policyOwnerOpenId = policyEntry?.value.ownerOpenId ?? ''
  return {
    ...parsedConfig,
    ownerOpenId: parsedConfig.ownerOpenId === '' ? policyOwnerOpenId : parsedConfig.ownerOpenId,
  }
}

/**
 * CLI entrypoint for `famlr internal source-feishu` invoked by `SourceSupervisor`.
 */
export async function runFeishuSourceCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const socketIndex = argv.indexOf('--socket')
  const socketPath
    = (socketIndex === -1 ? undefined : argv[socketIndex + 1])
      ?? process.env.FAMLR_SOCKET
      ?? path.join(process.env.FAMLR_HOME ?? path.join(process.env.HOME ?? '.', '.famlr'), 'famlr.sock')

  const client = new BusClient(socketPath)
  const config = await loadFeishuDaemonConfig(client)
  if (!config) {
    return 0
  }

  let fatalError: Error | undefined
  const { promise: donePromise, resolve: resolveDone } = Promise.withResolvers<void>()

  const daemon = new FeishuSourceDaemon({
    client,
    config,
    onFatalError: (error) => {
      fatalError = error
      resolveDone()
    },
  })
  await daemon.start()

  let isStopping = false
  const shutdown = (): void => {
    if (isStopping) {
      return
    }
    isStopping = true
    void daemon.stop().finally(resolveDone)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)

  await donePromise
  process.off('SIGINT', shutdown)
  process.off('SIGTERM', shutdown)

  if (fatalError) {
    throw fatalError
  }

  return 0
}

const isDirectExecution
  = typeof process.argv[1] === 'string'
    && path.basename(process.argv[1]) === 'feishu.ts'
    && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

async function runDirectFeishuCli(): Promise<void> {
  try {
    await runFeishuSourceCli()
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (isDirectExecution) {
  void runDirectFeishuCli()
}
