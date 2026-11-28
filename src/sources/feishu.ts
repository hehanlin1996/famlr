import type { Writable } from 'node:stream'
import type { ActorReference, AddressedKind, Thread, Ticket, Trigger, TriggerAttachment } from '../core/index.ts'
import type { OutboxRow, PolicyConfig, SourceRecord } from '../store/index.ts'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { BusClient } from '../bus/client.ts'
import { isoTime, key, logStderr } from '../core/index.ts'

export const FeishuChatRuleSchema = z.object({
  mode: z.enum(['mention_only', 'all_messages']).default('mention_only'),
  name: z.string().optional(),
})

export type FeishuChatRule = z.infer<typeof FeishuChatRuleSchema>

export const FeishuSourceConfigSchema = z.object({
  larkCliBin: z.string().min(1).default('lark-cli'),
  larkCliProfile: z.string().min(1).optional(),
  botOpenId: z.string().optional(),
  botAppId: z.string().optional(),
  ownerOpenId: z.string().default(''),
  directMessages: z.boolean().default(true),
  chats: z.record(z.string(), FeishuChatRuleSchema).default({}),
  otherChats: z.enum(['off', 'mention_only']).default('mention_only'),
  allowedChats: z.array(z.string()).default([]),
  backfillWindowHours: z.number().positive().default(24),
  topicPollIntervalMs: z.number().int().nonnegative().default(15_000),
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

export const FEISHU_MEDIA_PRE_DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024

export interface LarkExecOptions {
  cwd?: string
}

export interface LarkRunner {
  exec: (arguments_: string[], options?: LarkExecOptions) => Promise<LarkCommandResult>
  spawnConsume: (eventKey: string, arguments_: string[]) => LarkConsumeHandle
}

export type NormalizedFeishuCardAction
  = | { kind: 'stop_ticket', ticketId: string, actor: ActorReference }
    | { kind: 'retry_ticket', ticketId: string, actor: ActorReference }
    | { kind: 'trigger', trigger: Trigger }

interface FeishuNotice {
  at: string
  phase: 'backfill' | 'stream' | 'reaction'
  subtype: string
  message: string
  missingScopes?: string[]
}

interface FeishuCursor {
  lastBackfillAt?: string
  notices?: FeishuNotice[]
  botOpenId?: string
  botAppId?: string
  seenTopicMessages?: Record<string, string[]>
  topicPollWatermarks?: Record<string, string>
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
  famlrHome?: string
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

function extractPostElementText(element: unknown): string {
  const rec = asRecord(element)
  const text = asString(rec?.text)
  if (text !== undefined) {
    return text
  }
  if (rec?.tag !== 'at') {
    return ''
  }
  const username = asString(rec.user_name)
  if (username === undefined || username === '') {
    return ''
  }
  return username.startsWith('@') ? username : `@${username}`
}

function extractPostLineText(line: unknown): string {
  if (!Array.isArray(line)) {
    return ''
  }
  return line.map(element => extractPostElementText(element)).join('')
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

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value)
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Number(value.trim())
  }
  return undefined
}

function parseMessageContentRecord(message: Record<string, unknown>): Record<string, unknown> | undefined {
  const body = asRecord(message.body)
  const rawContent = body?.content ?? message.content
  if (typeof rawContent === 'string') {
    return parseJsonRecord(rawContent)
  }
  return asRecord(rawContent)
}

function buildFeishuDownloadHint(options: {
  messageId: string
  fileKey: string
  resourceType: 'image' | 'file'
  fileName?: string
}): string {
  const fallbackName = options.resourceType === 'image' ? `${options.fileKey}.png` : options.fileKey
  const outputName = sanitizeAttachmentFileName(options.fileName, fallbackName)
  return `lark-cli im +messages-resources-download --as bot --message-id ${options.messageId} --file-key ${options.fileKey} --type ${options.resourceType} --output ${outputName}`
}

function buildFeishuAttachment(options: {
  messageId: string
  fileKey: string
  resourceType: 'image' | 'file'
  fileName?: string
  sizeBytes?: number
}): TriggerAttachment {
  return {
    kind: options.resourceType,
    ...(options.fileName !== undefined && { fileName: options.fileName }),
    ...(options.sizeBytes !== undefined && { sizeBytes: options.sizeBytes }),
    downloadHint: buildFeishuDownloadHint(options),
    sourceMeta: {
      messageId: options.messageId,
      fileKey: options.fileKey,
      resourceType: options.resourceType,
    },
  }
}

function pickFeishuResourceType(rawType: unknown): 'image' | 'file' | undefined {
  return rawType === 'image' || rawType === 'file' ? rawType : undefined
}

function extractFeishuAttachmentMetaFromRecord(rec: Record<string, unknown>): {
  messageId: string
  fileKey: string
  resourceType: 'image' | 'file'
} | undefined {
  const sourceMeta = asRecord(rec.sourceMeta) ?? {}
  const messageId = pickFirstString(sourceMeta.messageId, rec.messageId)
  const fileKey = pickFirstString(sourceMeta.fileKey, rec.fileKey)
  const resourceType = pickFeishuResourceType(sourceMeta.resourceType ?? rec.resourceType ?? rec.kind)
  if (messageId === undefined || fileKey === undefined || resourceType === undefined) {
    return undefined
  }
  return { messageId, fileKey, resourceType }
}

function extractFeishuAttachmentMeta(attachment: TriggerAttachment): {
  messageId: string
  fileKey: string
  resourceType: 'image' | 'file'
} | undefined {
  return extractFeishuAttachmentMetaFromRecord(attachment as unknown as Record<string, unknown>)
}

function parsePostImageElement(element: unknown, messageId: string): TriggerAttachment | undefined {
  const rec = asRecord(element)
  const imageKey = rec?.tag === 'img' ? asString(rec.image_key) : undefined
  if (imageKey === undefined) {
    return undefined
  }
  const sizeBytes = parsePositiveInt(rec?.file_size ?? rec?.size)
  return buildFeishuAttachment({
    messageId,
    fileKey: imageKey,
    resourceType: 'image',
    fileName: asString(rec?.file_name) ?? `${imageKey}.png`,
    sizeBytes,
  })
}

function collectPostLineAttachments(options: {
  line: unknown
  messageId: string
  seen: Set<string>
  attachments: TriggerAttachment[]
}): void {
  if (!Array.isArray(options.line)) {
    return
  }
  for (const element of options.line) {
    const attachment = parsePostImageElement(element, options.messageId)
    if (!attachment) {
      continue
    }
    const meta = extractFeishuAttachmentMeta(attachment)
    const dedupeKey = `image:${meta?.fileKey ?? attachment.fileName ?? ''}`
    if (options.seen.has(dedupeKey)) {
      continue
    }
    options.seen.add(dedupeKey)
    options.attachments.push(attachment)
  }
}

function extractPostAttachments(postObject: Record<string, unknown>, messageId: string): TriggerAttachment[] {
  const localeObject
    = asRecord(postObject.zh_cn) ?? asRecord(postObject.en_us) ?? asRecord(postObject.ja_jp) ?? postObject
  const content = localeObject.content
  if (!Array.isArray(content)) {
    return []
  }
  const attachments: TriggerAttachment[] = []
  const seen = new Set<string>()
  for (const line of content) {
    collectPostLineAttachments({ line, messageId, seen, attachments })
  }
  return attachments
}

function isPostRecord(record: Record<string, unknown>, messageType?: string): boolean {
  return messageType === 'post'
    || record.zh_cn !== undefined
    || record.en_us !== undefined
    || record.content !== undefined
}

function extractSingleAttachment(
  contentRecord: Record<string, unknown>,
  messageId: string,
  messageType?: string,
): TriggerAttachment | undefined {
  const sizeBytes = parsePositiveInt(contentRecord.file_size ?? contentRecord.size)
  const imageKey = asString(contentRecord.image_key)
  if (imageKey !== undefined && messageType !== 'post') {
    return buildFeishuAttachment({
      messageId,
      fileKey: imageKey,
      resourceType: 'image',
      fileName: asString(contentRecord.file_name) ?? `${imageKey}.png`,
      sizeBytes,
    })
  }
  const fileKey = asString(contentRecord.file_key)
  if (fileKey === undefined) {
    return undefined
  }
  const fileName = asString(contentRecord.file_name)
  return buildFeishuAttachment({
    messageId,
    fileKey,
    resourceType: 'file',
    fileName,
    sizeBytes,
  })
}

function extractMessageAttachments(
  message: Record<string, unknown>,
  messageId: string,
  messageType?: string,
): TriggerAttachment[] {
  const contentRecord = parseMessageContentRecord(message)
  if (!contentRecord) {
    return []
  }
  const single = extractSingleAttachment(contentRecord, messageId, messageType)
  if (single) {
    return [single]
  }
  return isPostRecord(contentRecord, messageType) ? extractPostAttachments(contentRecord, messageId) : []
}

function extractMediaPlaceholderText(
  record: Record<string, unknown>,
  messageType?: string,
): string | undefined {
  const imageKey = asString(record.image_key)
  if (imageKey !== undefined && messageType !== 'post') {
    const fileName = asString(record.file_name)
    return fileName === undefined ? '[image]' : `[image: ${fileName}]`
  }
  const fileKey = asString(record.file_key)
  if (fileKey !== undefined) {
    const fileName = asString(record.file_name)
    return fileName === undefined ? '[file]' : `[file: ${fileName}]`
  }
  return undefined
}

function extractTextFromContentRecord(
  record: Record<string, unknown>,
  messageType?: string,
): string | undefined {
  const text = asString(record.text)
  if (text !== undefined) {
    return text
  }
  const mediaText = extractMediaPlaceholderText(record, messageType)
  if (mediaText !== undefined) {
    return mediaText
  }
  if (!isPostRecord(record, messageType)) {
    return undefined
  }
  const postText = extractPostText(record)
  if (postText !== '') {
    return postText
  }
  return extractPostAttachments(record, '').length > 0 ? '[image]' : undefined
}

function formatMessageTypeFallback(messageType?: string): string {
  return messageType !== undefined && messageType !== '' ? `[${messageType}]` : ''
}

function extractStringContentText(rawContent: string, messageType?: string): string {
  const parsed = parseJsonRecord(rawContent)
  if (parsed !== undefined) {
    return extractTextFromContentRecord(parsed, messageType) ?? formatMessageTypeFallback(messageType)
  }
  const trimmed = rawContent.trim()
  if (trimmed === '') {
    return ''
  }
  return trimmed.startsWith('{') ? formatMessageTypeFallback(messageType) : rawContent
}

function extractMessageText(message: Record<string, unknown>, messageType?: string): string {
  const directText = asString(message.text)
  if (directText !== undefined) {
    return directText
  }

  const body = asRecord(message.body)
  const rawContent = body?.content ?? message.content
  if (typeof rawContent === 'string') {
    return extractStringContentText(rawContent, messageType)
  }

  const contentRec = asRecord(rawContent)
  if (contentRec !== undefined) {
    return extractTextFromContentRecord(contentRec, messageType) ?? formatMessageTypeFallback(messageType)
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

interface ResolvedSender {
  senderId: string
  isHuman: boolean
}

function resolveSender(
  sender: Record<string, unknown> | undefined,
  root: Record<string, unknown>,
  config: FeishuSourceConfig,
): ResolvedSender | undefined {
  const senderRec = sender ?? {}
  const senderType = pickFirstString(senderRec.sender_type, root.sender_type)
  const isHuman = senderType !== 'bot' && senderType !== 'app'

  const senderIdObject = asRecord(senderRec.sender_id) ?? {}
  const senderId = pickFirstString(
    senderIdObject.open_id,
    senderRec.id,
    senderIdObject.app_id,
    senderIdObject.user_id,
    root.sender_id,
  )
  if (senderId === undefined) {
    return undefined
  }

  const senderAppId = asString(senderIdObject.app_id)
  if (isBotIdentity(senderId, senderAppId, config)) {
    return undefined
  }
  return { senderId, isHuman }
}

function resolveMentionOpenId(mentionRecord: Record<string, unknown>): string | undefined {
  const idRecord = asRecord(mentionRecord.id)
  if (idRecord) {
    return pickFirstString(idRecord.open_id, idRecord.user_id)
  }
  return asString(mentionRecord.id)
}

function normalizeMentions(
  message: Record<string, unknown>,
  rawText: string,
  config: FeishuSourceConfig,
): { text: string, isBotMentioned: boolean } {
  const mentions = Array.isArray(message.mentions) ? message.mentions : []
  let text = rawText
  let isBotMentioned = false

  for (const item of mentions) {
    const rec = asRecord(item)
    if (!rec) {
      continue
    }
    const mentionKey = asString(rec.key)
    if (mentionKey === '@_all') {
      continue
    }
    const mentionName = asString(rec.name)
    if (mentionKey !== undefined && mentionName !== undefined) {
      text = text.split(mentionKey).join(`@${mentionName}`)
    }
    const mentionOpenId = resolveMentionOpenId(rec)
    if (config.botOpenId !== undefined && config.botOpenId !== '' && mentionOpenId === config.botOpenId) {
      isBotMentioned = true
    }
  }

  return { text, isBotMentioned }
}

interface MessageTriggerParameters {
  messageId: string
  chatId: string
  senderId: string
  senderName?: string
  rootId?: string
  parentId?: string
  chatType?: string
  feishuThreadId?: string
  at: string
  text: string
  isOwner: boolean
  isHuman: boolean
  addressed?: AddressedKind
  scope: string
  isDirect: boolean
  attachments?: TriggerAttachment[]
}

function buildMessageTriggerMeta(parameters: MessageTriggerParameters): Record<string, unknown> {
  return {
    chatId: parameters.chatId,
    messageId: parameters.messageId,
    direct: parameters.isDirect,
    ...(parameters.chatType !== undefined && { chatType: parameters.chatType }),
    ...(parameters.rootId !== undefined && { rootId: parameters.rootId }),
    ...(parameters.parentId !== undefined && { parentId: parameters.parentId }),
    ...(parameters.feishuThreadId !== undefined && { feishuThreadId: parameters.feishuThreadId }),
    ...(parameters.attachments !== undefined && parameters.attachments.length > 0 && { attachments: parameters.attachments }),
  }
}

function buildMessageTrigger(parameters: MessageTriggerParameters): Trigger {
  const thread = {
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
    human: parameters.isHuman,
    strength: 'explicit',
    ...(parameters.addressed !== undefined && { addressed: parameters.addressed }),
    scope: parameters.scope,
    at: parameters.at,
    text: parameters.text,
    channel: {
      source: 'feishu',
      thread,
      replyTo: parameters.messageId,
      meta: {
        chatId: parameters.chatId,
        direct: parameters.isDirect,
        ...(parameters.rootId !== undefined && { rootId: parameters.rootId }),
        ...(parameters.chatType !== undefined && { chatType: parameters.chatType }),
      },
    },
    meta: buildMessageTriggerMeta(parameters),
  }
}

function resolveChatListeningScope(
  chatType: string | undefined,
  chatId: string,
  config: FeishuSourceConfig,
): { isDirect: boolean, scope: string } | undefined {
  if (chatType === 'p2p') {
    return config.directMessages ? { isDirect: true, scope: 'direct' } : undefined
  }
  if (Object.hasOwn(config.chats, chatId) || config.allowedChats.includes(chatId)) {
    return { isDirect: false, scope: chatId }
  }
  return config.otherChats === 'mention_only' ? { isDirect: false, scope: 'other_chats' } : undefined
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
function resolveMessageAddressed(isDirect: boolean, isBotMentioned: boolean): AddressedKind | undefined {
  if (isDirect) {
    return 'direct'
  }
  return isBotMentioned ? 'mention' : undefined
}

export function normalizeFeishuMessageEvent(
  raw: unknown,
  config: FeishuSourceConfig,
): Trigger | undefined {
  const unwrapped = unwrapMessagePayload(raw)
  if (!unwrapped) {
    return undefined
  }

  const { root, header, message, sender } = unwrapped
  const resolvedSender = resolveSender(sender, root, config)
  const messageId = asString(message.message_id)
  const chatId = asString(message.chat_id)
  if (!resolvedSender || messageId === undefined || chatId === undefined) {
    return undefined
  }

  const chatType = asString(message.chat_type)
  const chatScope = resolveChatListeningScope(chatType, chatId, config)
  if (!chatScope) {
    return undefined
  }

  const messageType = pickFirstString(message.message_type, message.msg_type)
  const rawText = extractMessageText(message, messageType)
  const attachments = extractMessageAttachments(message, messageId, messageType)
  const { text, isBotMentioned } = normalizeMentions(message, rawText, config)
  const isOwner = resolvedSender.isHuman
    && config.ownerOpenId !== ''
    && resolvedSender.senderId === config.ownerOpenId

  return buildMessageTrigger({
    messageId,
    chatId,
    senderId: resolvedSender.senderId,
    senderName: asString(sender?.name),
    rootId: asString(message.root_id),
    parentId: asString(message.parent_id),
    chatType,
    feishuThreadId: asString(message.thread_id),
    at: parseFeishuTimestamp(message.create_time ?? header.create_time),
    text,
    isOwner,
    isHuman: resolvedSender.isHuman,
    addressed: resolveMessageAddressed(chatScope.isDirect, isBotMentioned),
    scope: chatScope.scope,
    isDirect: chatScope.isDirect,
    attachments,
  })
}

interface CardActionTriggerParameters {
  eventId?: string
  operatorId: string
  isOwner: boolean
  chatId: string
  messageId: string
  rootId?: string
  at: string
  text: string
  value: Record<string, unknown>
}

function buildCardActionTrigger(parameters: CardActionTriggerParameters): Trigger {
  const thread = {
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
    isOwner: parameters.isOwner,
    human: true,
    addressed: 'direct',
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
  actor: ActorReference,
): NormalizedFeishuCardAction | undefined {
  if (ticketId === undefined) {
    return undefined
  }
  if (actionKind === 'stop_ticket' || actionKind === 'stopTicket') {
    return { kind: 'stop_ticket', ticketId, actor }
  }
  if (actionKind === 'retry_ticket' || actionKind === 'retryTicket') {
    return { kind: 'retry_ticket', ticketId, actor }
  }
  return undefined
}

interface NormalizedCardTriggerInput {
  event: Record<string, unknown>
  root: Record<string, unknown>
  operatorId: string
  isOwner: boolean
  action: Record<string, unknown>
  value: Record<string, unknown>
  actionKind: string | undefined
}

function buildNormalizedCardTrigger(input: NormalizedCardTriggerInput): NormalizedFeishuCardAction {
  const { event, root, operatorId, isOwner, action, value, actionKind } = input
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
      isOwner,
      chatId,
      messageId,
      rootId: pickFirstString(context.root_id, value.rootId),
      at: parseFeishuTimestamp(header.create_time ?? event.create_time),
      text,
      value,
    }),
  }
}

function unwrapCardAction(
  raw: unknown,
): { event: Record<string, unknown>, root: Record<string, unknown>, operatorId: string } | undefined {
  const root = asRecord(raw)
  if (!root) {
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
  if (operatorId === undefined) {
    return undefined
  }

  return { event, root, operatorId }
}

/**
 * Normalizes a Feishu `card.action.trigger` event with operator identity for Bus-side authorization.
 */
export function normalizeFeishuCardAction(
  raw: unknown,
  config: FeishuSourceConfig,
): NormalizedFeishuCardAction | undefined {
  const unwrapped = unwrapCardAction(raw)
  if (!unwrapped) {
    return undefined
  }

  const { event, root, operatorId } = unwrapped
  const action = asRecord(event.action) ?? asRecord(root.action) ?? {}
  const value = asRecord(action.value) ?? asRecord(root.value) ?? {}
  const actionKind = pickFirstString(value.kind, value.action, value.type)
  const ticketId = pickFirstString(value.ticketId, value.ticket_id)
  const actor: ActorReference = { source: 'feishu', id: operatorId }
  const ticketAction = matchCardTicketAction(actionKind, ticketId, actor)
  if (ticketAction) {
    return ticketAction
  }

  const isOwner = config.ownerOpenId !== '' && operatorId === config.ownerOpenId
  return buildNormalizedCardTrigger({ event, root, operatorId, isOwner, action, value, actionKind })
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

function sanitizeAttachmentFileName(fileName: string | undefined, fallback: string): string {
  const base = path.basename(fileName ?? '').replaceAll(/[^\w.-]/g, '_')
  if (['', '.', '..'].includes(base)) {
    return fallback
  }
  return base
}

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

export interface DownloadMessageResourceOptions {
  runner: LarkRunner
  attachment: TriggerAttachment
  famlrHome: string
  at?: string
  usedFileNames?: Set<string>
}

async function execFeishuResourceDownload(options: {
  runner: LarkRunner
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

/**
 * Downloads a Feishu message attachment (`< 20MB` or unknown size) into
 * `<famlrHome>/attachments/YYYY-MM-DD/<messageId>/` with `cwd` set to the target directory.
 * Attachments `>= 20MB` or failed downloads are returned with `pendingDownload: true`.
 */
export async function downloadMessageResource(
  options: DownloadMessageResourceOptions,
): Promise<TriggerAttachment> {
  const { runner, attachment, famlrHome, at, usedFileNames } = options
  const meta = extractFeishuAttachmentMeta(attachment)
  if (!meta) {
    return { ...attachment, pendingDownload: true, downloadError: 'missing_feishu_attachment_metadata' }
  }
  const downloadHint = attachment.downloadHint ?? buildFeishuDownloadHint({ ...meta, fileName: attachment.fileName })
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

/**
 * Long-lived Feishu source daemon managing `lark-cli event consume` streams,
 * startup backfill, owner-only card callbacks, and threaded outbox delivery.
 */
export class FeishuSourceDaemon {
  private readonly client: BusClient
  private readonly config: FeishuSourceConfig
  private readonly famlrHome: string
  private readonly runner: LarkRunner
  private readonly outboxPollMs: number
  private readonly readyTimeoutMs: number
  private readonly onFatalError?: (error: Error) => void

  private readonly consumers: ActiveConsumer[] = []
  private readonly pendingReactions = new Map<string, Promise<void>>()
  private outboxTimer?: NodeJS.Timeout
  private topicPollTimer?: NodeJS.Timeout
  private outboxInFlight = false
  private topicPollInFlight = false
  private stopped = false
  private reactionsDisabled = false
  private cursorChain: Promise<void> = Promise.resolve()
  private runtimeBotOpenId?: string
  private runtimeBotAppId?: string

  constructor(options: FeishuSourceDaemonOptions) {
    this.client = options.client
    this.config = options.config
    this.famlrHome = options.famlrHome ?? process.env.FAMLR_HOME ?? path.join(os.homedir(), '.famlr')
    this.runner = options.runner ?? createDefaultLarkRunner(options.config.larkCliBin, options.config.larkCliProfile)
    this.outboxPollMs = options.outboxPollMs ?? 500
    this.readyTimeoutMs = options.readyTimeoutMs ?? 15_000
    this.onFatalError = options.onFatalError
  }

  private effectiveConfig(): FeishuSourceConfig {
    return {
      ...this.config,
      ...(this.runtimeBotOpenId !== undefined && { botOpenId: this.runtimeBotOpenId }),
      ...(this.runtimeBotAppId !== undefined && { botAppId: this.runtimeBotAppId }),
    }
  }

  private parseBotIdentity(stdout: string): { botOpenId: string, botAppId?: string } | undefined {
    const parsed = parseJsonRecord(stdout)
    const dataRecord = asRecord(parsed?.data)
    const botRecord = asRecord(parsed?.bot) ?? asRecord(dataRecord?.bot) ?? parsed
    const botOpenId = asString(botRecord?.open_id)
    if (botOpenId === undefined) {
      return undefined
    }
    const botAppId = asString(botRecord?.app_id)
    return { botOpenId, ...(botAppId !== undefined && { botAppId }) }
  }

  private async updateCursorSerialized(
    updater: (existing: FeishuCursor) => FeishuCursor | undefined | Promise<FeishuCursor | undefined>,
  ): Promise<void> {
    const previous = this.cursorChain
    const { promise: nextChain, resolve: release } = Promise.withResolvers<void>()
    this.cursorChain = nextChain
    await previous
    try {
      const existing = ((await this.client.getCursor('feishu')) as FeishuCursor | null) ?? {}
      const next = await updater(existing)
      if (next !== undefined) {
        await this.client.setCursor('feishu', next)
      }
    }
    finally {
      release()
    }
  }

  private async fetchAndCacheBotIdentity(): Promise<void> {
    const result = await this.runner.exec(['api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot'])
    if (result.exitCode !== 0) {
      return
    }
    const identity = this.parseBotIdentity(result.stdout)
    if (!identity) {
      return
    }
    this.runtimeBotOpenId = identity.botOpenId
    this.runtimeBotAppId = identity.botAppId
    await this.updateCursorSerialized(existing => ({
      ...existing,
      ...identity,
    }))
  }

  private async detectBotIdentity(): Promise<void> {
    if (this.config.botOpenId !== undefined && this.config.botOpenId !== '') {
      return
    }
    try {
      const existing = ((await this.client.getCursor('feishu')) as FeishuCursor | null) ?? {}
      if (existing.botOpenId !== undefined && existing.botOpenId !== '') {
        this.runtimeBotOpenId = existing.botOpenId
        this.runtimeBotAppId = existing.botAppId
        return
      }
      await this.fetchAndCacheBotIdentity()
    }
    catch {
      // non-fatal bot identity probe failure
    }
  }

  private async discoverBackfillChats(): Promise<string[]> {
    const configured = new Set<string>([
      ...this.config.allowedChats,
      ...Object.keys(this.config.chats),
    ])
    if (configured.size > 0) {
      return [...configured]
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
    const effective = this.effectiveConfig()
    for (const item of extractBackfillItems(parsed)) {
      const itemRec = asRecord(item)
      const payload = itemRec && itemRec.chat_id === undefined ? { ...itemRec, chat_id: chatId } : item
      const normalized = normalizeFeishuMessageEvent(payload, effective)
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

      const triggers = await this.enrichTriggersAttachments(this.normalizeBackfillItems(result.stdout, chatId))
      if (triggers.length > 0) {
        const response = await this.client.submitTriggers(triggers)
        logStderr('feishu', 'trigger.backfill', { chatId, count: response.results.length })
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
      await this.updateCursorSerialized(existing => ({
        ...existing,
        lastBackfillAt: endIso,
        ...(notices.length > 0 && { notices: [...(existing.notices ?? []).slice(-9), ...notices] }),
      }))
    }
    catch {
      // non-fatal cursor update failure
    }
  }

  private resolveBackfillStartMs(nowMs: number, cursor: FeishuCursor): number {
    const windowStartMs = nowMs - this.config.backfillWindowHours * 3_600_000
    const lastBackfillAt = cursor.lastBackfillAt
    if (lastBackfillAt === undefined || lastBackfillAt === '') {
      return windowStartMs
    }
    const numericTimestamp = /^\d+$/.test(lastBackfillAt.trim())
      ? parseNumericTimestamp(Number(lastBackfillAt.trim()))
      : lastBackfillAt
    const parsedMs = Date.parse(numericTimestamp)
    if (!Number.isFinite(parsedMs) || parsedMs > nowMs) {
      return windowStartMs
    }
    return Math.max(windowStartMs, parsedMs)
  }

  private async runStartupBackfill(): Promise<void> {
    const chatIds = await this.discoverBackfillChats()
    if (chatIds.length === 0) {
      return
    }

    let cursor: FeishuCursor = {}
    try {
      cursor = ((await this.client.getCursor('feishu')) as FeishuCursor | null) ?? {}
    }
    catch {
      // non-fatal cursor read failure
    }

    const now = new Date()
    const start = new Date(this.resolveBackfillStartMs(now.getTime(), cursor))
    const startIso = start.toISOString()
    const endIso = now.toISOString()
    const notices: FeishuNotice[] = []

    for (const chatId of chatIds) {
      if (this.stopped) {
        return
      }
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

  private attachConsumerStderr(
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

  private async awaitReadyOrFailure(
    consumer: ActiveConsumer,
  ): Promise<ActiveConsumer> {
    const { eventKey, handle, stdinKeepAlive } = consumer
    return new Promise<ActiveConsumer>((resolve, reject) => {
      let isSettled = false
      const stderrLines: string[] = []

      const timer = setTimeout(() => {
        if (isSettled) {
          return
        }
        isSettled = true
        logStderr('feishu', 'consumer.timeout', { eventKey, timeoutMs: this.readyTimeoutMs })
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

      this.attachConsumerStderr(consumer, {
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
        if (!this.stopped) {
          const fatal = new Error(`lark-cli event consume ${eventKey} errored: ${error.message}`)
          void this.stop().finally(() => this.onFatalError?.(fatal))
        }
      })
      handle.once('exit', (code) => {
        logStderr('feishu', 'consumer.exit', { eventKey, code: code ?? 'null', settled: isSettled })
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
    logStderr('feishu', 'consumer.spawn', { eventKey })
    const handle = this.runner.spawnConsume(eventKey, ['--as', 'bot'])
    const stdinKeepAlive = new PassThrough()
    if (handle.stdin) {
      stdinKeepAlive.pipe(handle.stdin)
    }

    const exited = this.createConsumerExitPromise(handle)
    this.attachStdoutHandler(handle, eventKey, onEvent)
    return this.awaitReadyOrFailure({ eventKey, handle, stdinKeepAlive, exited })
  }

  private parseTriggerAttachmentItem(item: unknown): TriggerAttachment | undefined {
    const rec = asRecord(item)
    const meta = rec ? extractFeishuAttachmentMetaFromRecord(rec) : undefined
    if (!rec || !meta) {
      return undefined
    }
    return buildFeishuAttachment({
      ...meta,
      fileName: asString(rec.fileName),
      sizeBytes: typeof rec.sizeBytes === 'number' ? rec.sizeBytes : undefined,
    })
  }

  private async enrichTriggerAttachments(trigger: Trigger): Promise<Trigger> {
    const rawAttachments = trigger.meta.attachments
    if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) {
      return trigger
    }
    const usedFileNames = new Set<string>()
    const resolved: TriggerAttachment[] = []
    for (const item of rawAttachments) {
      const attachment = this.parseTriggerAttachmentItem(item)
      if (!attachment) {
        continue
      }
      resolved.push(await downloadMessageResource({
        runner: this.runner,
        attachment,
        famlrHome: this.famlrHome,
        at: trigger.at,
        usedFileNames,
      }))
    }
    return {
      ...trigger,
      meta: {
        ...trigger.meta,
        attachments: resolved,
      },
    }
  }

  private async enrichTriggersAttachments(triggers: Trigger[]): Promise<Trigger[]> {
    const enriched: Trigger[] = []
    for (const trigger of triggers) {
      enriched.push(await this.enrichTriggerAttachments(trigger))
    }
    return enriched
  }

  private async handleMessageEvent(payload: unknown): Promise<void> {
    const normalized = normalizeFeishuMessageEvent(payload, this.effectiveConfig())
    if (!normalized) {
      logStderr('feishu', 'trigger.skipped', { kind: 'message', reason: 'ignored_or_unaddressed' })
      return
    }
    const trigger = await this.enrichTriggerAttachments(normalized)
    const result = await this.client.submitTrigger(trigger)
    logStderr('feishu', 'trigger.inbound', {
      kind: 'message',
      triggerId: result.id,
      status: result.status,
      messageId: asString(trigger.meta.messageId),
    })
    if (trigger.human !== false && trigger.meta.cardAction === undefined) {
      void this.maybeReactInbound(asString(trigger.meta.messageId), result.shouldReact)
    }
  }

  private async handleCardActionEvent(payload: unknown): Promise<void> {
    const action = normalizeFeishuCardAction(payload, this.effectiveConfig())
    if (!action) {
      logStderr('feishu', 'trigger.skipped', { kind: 'card_action', reason: 'ignored_or_invalid' })
      return
    }

    if (action.kind === 'stop_ticket') {
      await this.client.rpc({
        method: 'policyAction',
        action: 'stopTicket',
        ticketId: action.ticketId,
        actor: action.actor,
        reason: 'Stopped via Feishu card action',
      })
      return
    }

    if (action.kind === 'retry_ticket') {
      await this.client.rpc({
        method: 'policyAction',
        action: 'retryTicket',
        ticketId: action.ticketId,
        actor: action.actor,
      })
      return
    }

    const result = await this.client.submitTrigger(action.trigger)
    logStderr('feishu', 'trigger.inbound', {
      kind: 'card_action',
      triggerId: result.id,
      status: result.status,
    })
  }

  private scheduleTopicPoll(): void {
    if (this.stopped || this.config.topicPollIntervalMs <= 0) {
      return
    }
    this.topicPollTimer = setTimeout(() => {
      void this.pollSubscribedTopicsOnce().finally(() => {
        this.scheduleTopicPoll()
      })
    }, this.config.topicPollIntervalMs)
  }

  private parseTopicThreadRef(thread: Thread): { chatId: string, rootId: string } | undefined {
    if (thread.ref.source !== 'feishu') {
      return undefined
    }
    const colonIndex = thread.ref.id.indexOf(':')
    if (colonIndex <= 0 || colonIndex + 1 >= thread.ref.id.length) {
      return undefined
    }
    const chatId = thread.ref.id.slice(0, colonIndex)
    const rootId = thread.ref.id.slice(colonIndex + 1)
    if (chatId === 'card' || rootId === '') {
      return undefined
    }
    return { chatId, rootId }
  }

  private isTicketEligibleForTopicPoll(ticket: Ticket, nowMs: number): boolean {
    if (ticket.ended === undefined) {
      return true
    }
    if (ticket.ended.reason === 'stopped' || ticket.ended.byOwner === true) {
      return false
    }
    const endedMs = Date.parse(ticket.ended.at)
    return Number.isFinite(endedMs) && nowMs - endedMs <= 86_400_000
  }

  private collectNewTopicTriggers(options: {
    items: unknown[]
    parsedReference: { chatId: string, rootId: string }
    seen: Set<string>
  }): { triggers: Trigger[], hasNewMessages: boolean } {
    const { items, parsedReference, seen } = options
    const effective = this.effectiveConfig()
    const triggers: Trigger[] = []
    let hasNewMessages = false

    for (const item of items) {
      const rec = asRecord(item)
      const messageId = asString(rec?.message_id)
      if (!rec || messageId === undefined || asString(rec.root_id) !== parsedReference.rootId) {
        continue
      }
      if (seen.has(messageId)) {
        continue
      }
      seen.add(messageId)
      hasNewMessages = true
      const payload = rec.chat_id === undefined ? { ...rec, chat_id: parsedReference.chatId } : rec
      const normalized = normalizeFeishuMessageEvent(payload, effective)
      if (normalized) {
        triggers.push(normalized)
      }
    }
    return { triggers, hasNewMessages }
  }

  private reactToEligibleTriggers(
    triggers: Trigger[],
    results: Array<{ shouldReact?: boolean }>,
  ): void {
    for (const [index, trigger] of triggers.entries()) {
      if (trigger.human !== false && trigger.meta.cardAction === undefined) {
        void this.maybeReactInbound(asString(trigger.meta.messageId), results[index]?.shouldReact)
      }
    }
  }

  private resolveTopicPollStartIso(thread: Thread, watermarks: Record<string, string | undefined>, nowMs: number): string {
    const existing = watermarks[thread.key]
    if (existing !== undefined && existing !== '') {
      return existing
    }
    const windowStartMs = nowMs - this.config.backfillWindowHours * 3_600_000
    const createdMs = Date.parse(thread.createdAt)
    if (Number.isFinite(createdMs) && createdMs <= nowMs) {
      return new Date(Math.max(windowStartMs, createdMs)).toISOString()
    }
    return new Date(windowStartMs).toISOString()
  }

  private parseTopicPollPayload(
    stdout: string,
    thread: Thread,
    parsedReference: { chatId: string, rootId: string },
  ): Record<string, unknown> | undefined {
    try {
      return JSON.parse(stdout || '{}') as Record<string, unknown>
    }
    catch (error) {
      logStderr('feishu', 'topic.poll_parse_failed', {
        threadKey: thread.key,
        chatId: parsedReference.chatId,
        rootId: parsedReference.rootId,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  private async submitTopicPollTriggers(triggers: Trigger[]): Promise<void> {
    if (triggers.length === 0) {
      return
    }
    const response = await this.client.submitTriggers(triggers)
    for (const [index, resultItem] of response.results.entries()) {
      logStderr('feishu', 'trigger.inbound', {
        kind: 'topic_poll',
        triggerId: resultItem.id,
        status: resultItem.status,
        messageId: asString(triggers[index]?.meta.messageId),
      })
    }
    this.reactToEligibleTriggers(triggers, response.results)
  }

  private async pollSingleTopic(options: {
    thread: Thread
    parsedReference: { chatId: string, rootId: string }
    seenMap: Record<string, string[]>
    watermarks: Record<string, string>
  }): Promise<boolean> {
    const { thread, parsedReference, seenMap, watermarks } = options
    const pollNowMs = Date.now()
    const startIso = this.resolveTopicPollStartIso(thread, watermarks, pollNowMs)
    const result = await this.runner.exec([
      'im',
      '+chat-messages-list',
      '--as',
      'bot',
      '--chat-id',
      parsedReference.chatId,
      '--start',
      startIso,
      '--order',
      'asc',
      '--page-all',
      '--format',
      'json',
    ])
    if (result.exitCode !== 0) {
      return false
    }

    const parsed = this.parseTopicPollPayload(result.stdout, thread, parsedReference)
    if (!parsed) {
      return false
    }

    const existingSeen = seenMap[thread.key] ?? [parsedReference.rootId]
    const seen = new Set<string>(existingSeen)
    const { triggers: normalizedTriggers, hasNewMessages } = this.collectNewTopicTriggers({
      items: extractBackfillItems(parsed),
      parsedReference,
      seen,
    })
    const triggers = await this.enrichTriggersAttachments(normalizedTriggers)
    await this.submitTopicPollTriggers(triggers)

    const nextWatermark = new Date(pollNowMs - 5000).toISOString()
    const isChanged = !Object.hasOwn(seenMap, thread.key)
      || watermarks[thread.key] !== nextWatermark
      || hasNewMessages
    if (isChanged) {
      seenMap[thread.key] = [...seen].slice(-200)
      watermarks[thread.key] = nextWatermark
    }
    return isChanged
  }

  private findPollableTopicTarget(
    thread: Thread,
    eligibleIds: Set<string>,
  ): { chatId: string, rootId: string } | undefined {
    const contextSet = new Set(thread.context)
    const hasOwnEligible = thread.subscriptions.some(id => !contextSet.has(id) && eligibleIds.has(id))
    return hasOwnEligible ? this.parseTopicThreadRef(thread) : undefined
  }

  private async pollTopicTargets(options: {
    threads: Thread[]
    eligibleIds: Set<string>
    seenMap: Record<string, string[]>
    watermarks: Record<string, string>
  }): Promise<boolean> {
    const { threads, eligibleIds, seenMap, watermarks } = options
    let isCursorChanged = false
    for (const thread of threads) {
      if (this.stopped) {
        break
      }
      const parsedReference = this.findPollableTopicTarget(thread, eligibleIds)
      if (parsedReference && await this.pollSingleTopic({ thread, parsedReference, seenMap, watermarks })) {
        isCursorChanged = true
      }
    }
    return isCursorChanged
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

  private isReactionPermissionError(result: LarkCommandResult, errorInfo: ParsedLarkError): boolean {
    const combined = `${result.stderr}\n${result.stdout}\n${errorInfo.message}`
    return errorInfo.subtype === 'missing_scope'
      || /missing_scope|permission denied|99991672|99991663/i.test(combined)
  }

  private async appendReactionNotice(errorInfo: ParsedLarkError): Promise<void> {
    const isMissingScope = errorInfo.subtype === 'missing_scope' || /missing_scope/i.test(errorInfo.message)
    const notice: FeishuNotice = {
      at: new Date().toISOString(),
      phase: 'reaction',
      subtype: isMissingScope ? 'missing_scope' : 'permission_denied',
      message: errorInfo.message,
      ...(errorInfo.missingScopes && { missingScopes: errorInfo.missingScopes }),
    }
    try {
      await this.updateCursorSerialized(existing => ({
        ...existing,
        notices: [...(existing.notices ?? []).slice(-9), notice],
      }))
    }
    catch {
      // non-fatal notice write failure
    }
  }

  private async addReactionSafe(messageId: string, emojiType: 'OnIt' | 'DONE'): Promise<void> {
    if (messageId === '' || this.reactionsDisabled) {
      return
    }
    try {
      const result = await this.runner.exec([
        'im',
        'reactions',
        'create',
        '--as',
        'bot',
        '--params',
        JSON.stringify({ message_id: messageId }),
        '--data',
        JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
        '--format',
        'json',
      ])
      if (result.exitCode === 0) {
        return
      }
      const errorInfo = parseLarkErrorEnvelope(result)
      logStderr('feishu', 'reaction.failed', {
        messageId,
        emojiType,
        exitCode: result.exitCode,
        subtype: errorInfo.subtype,
        error: errorInfo.message,
      })
      if (!this.reactionsDisabled && this.isReactionPermissionError(result, errorInfo)) {
        this.reactionsDisabled = true
        await this.appendReactionNotice(errorInfo)
      }
    }
    catch (error) {
      logStderr('feishu', 'reaction.failed', {
        messageId,
        emojiType,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async maybeReactInbound(messageId: string | undefined, shouldReact?: boolean): Promise<void> {
    if (shouldReact !== true || messageId === undefined || messageId === '' || this.reactionsDisabled) {
      return
    }
    const reactionPromise = this.addReactionSafe(messageId, 'OnIt')
    this.pendingReactions.set(messageId, reactionPromise)
    try {
      await reactionPromise
    }
    finally {
      if (this.pendingReactions.get(messageId) === reactionPromise) {
        this.pendingReactions.delete(messageId)
      }
    }
  }

  private async lookupTicketReactTarget(ticketId: string): Promise<string | undefined> {
    try {
      const ticket = await this.client.rpc<Ticket>({
        method: 'query',
        target: 'ticket',
        id: ticketId,
      })
      const matching = ticket.channels?.find(c => c.source === 'feishu')
      const ticketTarget = asString(matching?.meta?.reactToMessageId) ?? matching?.replyTo
      return ticketTarget !== undefined && ticketTarget !== '' ? ticketTarget : undefined
    }
    catch {
      return undefined
    }
  }

  private async resolveReactTargetMessageId(row: OutboxRow): Promise<string | undefined> {
    const fromMeta = asString(row.message.channel.meta?.reactToMessageId)
    if (fromMeta !== undefined && fromMeta !== '') {
      return fromMeta
    }
    if (row.ticketId !== undefined && row.ticketId !== '') {
      const fromTicket = await this.lookupTicketReactTarget(row.ticketId)
      if (fromTicket !== undefined) {
        return fromTicket
      }
    }
    return extractReplyTarget(row)
  }

  private async maybeReactCompletion(row: OutboxRow): Promise<void> {
    if (this.reactionsDisabled || (row.kind !== 'direct_reply' && row.kind !== 'result')) {
      return
    }
    const messageId = await this.resolveReactTargetMessageId(row)
    if (messageId === undefined || messageId === '') {
      return
    }
    const pending = this.pendingReactions.get(messageId)
    if (pending) {
      await pending
    }
    await this.addReactionSafe(messageId, 'DONE')
  }

  private buildReplyCommandArguments(row: OutboxRow, messageId: string): string[] {
    const idempotencyKey = row.id.length > 50 ? key('feishu-idem', row.id) : row.id
    const cardJson = asString(row.message.channel.meta?.cardJson)
    if (cardJson === undefined) {
      return [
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
    }
    return [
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
  }

  private async deliverOutboxRow(row: OutboxRow): Promise<void> {
    const messageId = extractReplyTarget(row)
    if (messageId === undefined) {
      logStderr('feishu', 'outbox.gone', { outboxId: row.id, kind: row.kind, ticketId: row.ticketId, reason: 'missing_reply_to' })
      await this.client.settleOutbox(row.id, { status: 'gone', reason: 'Missing Feishu replyTo message_id' })
      return
    }

    try {
      const result = await this.runner.exec(this.buildReplyCommandArguments(row, messageId))
      if (result.exitCode === 0) {
        logStderr('feishu', 'outbox.sent', { outboxId: row.id, kind: row.kind, ticketId: row.ticketId, messageId })
        await this.client.settleOutbox(row.id, { status: 'sent' })
        await this.maybeReactCompletion(row)
        return
      }

      const { withdrawn, message } = checkWithdrawnReplyError(result)
      if (withdrawn) {
        logStderr('feishu', 'outbox.gone', { outboxId: row.id, kind: row.kind, ticketId: row.ticketId, messageId, reason: message })
        await this.client.settleOutbox(row.id, { status: 'gone', reason: message })
        return
      }

      logStderr('feishu', 'outbox.retry', { outboxId: row.id, kind: row.kind, ticketId: row.ticketId, messageId, error: message })
      await this.client.settleOutbox(row.id, { status: 'retry', error: message })
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logStderr('feishu', 'outbox.retry', { outboxId: row.id, kind: row.kind, ticketId: row.ticketId, messageId, error: message })
      await this.client.settleOutbox(row.id, { status: 'retry', error: message })
    }
  }

  async start(): Promise<void> {
    this.stopped = false
    logStderr('feishu', 'daemon.start', {
      outboxPollMs: this.outboxPollMs,
      topicPollIntervalMs: this.config.topicPollIntervalMs,
    })
    await this.detectBotIdentity()

    try {
      const messageConsumer = await this.spawnAndAwaitReady('im.message.receive_v1', async payload =>
        this.handleMessageEvent(payload))
      this.consumers.push(messageConsumer)

      const cardConsumer = await this.spawnAndAwaitReady('card.action.trigger', async payload =>
        this.handleCardActionEvent(payload))
      this.consumers.push(cardConsumer)
      logStderr('feishu', 'ws.ready', {
        consumers: this.consumers.map(c => c.eventKey).join(','),
      })
    }
    catch (error) {
      await this.stop()
      throw error
    }

    this.scheduleOutboxPoll()
    this.scheduleTopicPoll()
    logStderr('feishu', 'pollers.started', {
      outboxPollMs: this.outboxPollMs,
      topicPollIntervalMs: this.config.topicPollIntervalMs,
    })

    void this.runStartupBackfill().catch((error) => {
      logStderr('feishu', 'backfill.failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  async stop(): Promise<void> {
    this.stopped = true
    logStderr('feishu', 'daemon.stop')
    if (this.outboxTimer) {
      clearTimeout(this.outboxTimer)
      this.outboxTimer = undefined
    }
    if (this.topicPollTimer) {
      clearTimeout(this.topicPollTimer)
      this.topicPollTimer = undefined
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
        logStderr('feishu', 'outbox.poll_failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    finally {
      this.outboxInFlight = false
    }
  }

  async pollSubscribedTopicsOnce(): Promise<void> {
    if (this.stopped || this.topicPollInFlight) {
      return
    }
    this.topicPollInFlight = true
    try {
      const [threadsResult, ticketsResult] = await Promise.all([
        this.client.rpc<{ items: Thread[] }>({ method: 'query', target: 'threads', limit: 200 }),
        this.client.rpc<{ items: Ticket[] }>({ method: 'query', target: 'tickets', limit: 200 }),
      ])
      const nowMs = Date.now()
      const eligibleIds = new Set(
        ticketsResult.items.filter(t => this.isTicketEligibleForTopicPoll(t, nowMs)).map(t => t.id),
      )
      const cursor = ((await this.client.getCursor('feishu')) as FeishuCursor | null) ?? {}
      const seenMap = { ...cursor.seenTopicMessages }
      const watermarks = { ...cursor.topicPollWatermarks }
      const isCursorChanged = await this.pollTopicTargets({
        threads: threadsResult.items,
        eligibleIds,
        seenMap,
        watermarks,
      })
      if (isCursorChanged) {
        await this.updateCursorSerialized(existing => ({
          ...existing,
          seenTopicMessages: seenMap,
          topicPollWatermarks: watermarks,
        }))
      }
    }
    catch (error) {
      if (!this.stopped) {
        logStderr('feishu', 'topic.poll_failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    finally {
      this.topicPollInFlight = false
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

  const famlrHome = process.env.FAMLR_HOME ?? path.dirname(socketPath)
  const daemon = new FeishuSourceDaemon({
    client,
    config,
    famlrHome,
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
    && (path.basename(process.argv[1]) === 'feishu.ts' || path.basename(process.argv[1]) === 'feishu.js')
    && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

async function runDirectFeishuCli(): Promise<void> {
  try {
    await runFeishuSourceCli()
  }
  catch (error) {
    logStderr('feishu', 'cli.error', {
      error: error instanceof Error ? error.message : String(error),
    })
    process.exitCode = 1
  }
}

if (isDirectExecution) {
  void runDirectFeishuCli()
}
