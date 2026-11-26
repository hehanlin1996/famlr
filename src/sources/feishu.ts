import { spawn } from 'node:child_process'
import path from 'node:path'
import readline from 'node:readline'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { BusClient } from '../bus/client.ts'
import { isoTime, key, type ThreadRef, type Trigger } from '../core/index.ts'
import type { OutboxRow, PolicyConfig, SourceRecord } from '../store/index.ts'
import type { Thread } from '../core/index.ts'

export const FeishuSourceConfigSchema = z.object({
  larkCliBin: z.string().min(1).default('lark-cli'),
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
  stdin?: NodeJS.WritableStream | null
  readonly pid?: number
  kill(signal?: NodeJS.Signals): boolean
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  once(event: 'error', listener: (err: Error) => void): this
}

export interface LarkRunner {
  exec(args: string[]): Promise<LarkCommandResult>
  spawnConsume(eventKey: string, args: string[]): LarkConsumeHandle
}

export type NormalizedFeishuCardAction =
  | { kind: 'stop_ticket'; ticketId: string }
  | { kind: 'retry_ticket'; ticketId: string }
  | { kind: 'trigger'; trigger: Trigger }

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
export function createDefaultLarkRunner(larkCliBin = 'lark-cli'): LarkRunner {
  return {
    exec(args: string[]): Promise<LarkCommandResult> {
      return new Promise((resolve, reject) => {
        const child = spawn(larkCliBin, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
        child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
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
    spawnConsume(eventKey: string, args: string[]): LarkConsumeHandle {
      return spawn(larkCliBin, ['event', 'consume', eventKey, ...args], {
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

function parseFeishuTimestamp(rawTime: unknown): string {
  if (typeof rawTime === 'number' && Number.isFinite(rawTime)) {
    const ms = rawTime < 1e12 ? rawTime * 1000 : rawTime
    return new Date(ms).toISOString()
  }
  if (typeof rawTime === 'string' && rawTime.trim() !== '') {
    const trimmed = rawTime.trim()
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed)
      const ms = num < 1e12 ? num * 1000 : num
      return new Date(ms).toISOString()
    }
    try {
      return isoTime(trimmed)
    } catch {
      return new Date().toISOString()
    }
  }
  return new Date().toISOString()
}

function extractPostText(postObj: Record<string, unknown>): string {
  const localeObj =
    asRecord(postObj.zh_cn) ?? asRecord(postObj.en_us) ?? asRecord(postObj.ja_jp) ?? postObj
  const parts: string[] = []
  const title = asString(localeObj.title)
  if (title) parts.push(title)

  const content = localeObj.content
  if (Array.isArray(content)) {
    for (const line of content) {
      if (!Array.isArray(line)) continue
      const lineParts: string[] = []
      for (const elem of line) {
        const rec = asRecord(elem)
        const text = asString(rec?.text)
        if (text) lineParts.push(text)
      }
      if (lineParts.length > 0) parts.push(lineParts.join(''))
    }
  }
  return parts.join('\n').trim()
}

function extractMessageText(message: Record<string, unknown>, messageType?: string): string {
  const directText = asString(message.text)
  if (directText !== undefined) {
    return directText
  }

  const body = asRecord(message.body)
  const rawContent = body?.content ?? message.content
  if (typeof rawContent === 'string') {
    const trimmed = rawContent.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        const rec = asRecord(parsed)
        if (rec) {
          const text = asString(rec.text)
          if (text !== undefined) return text
          if (messageType === 'post' || rec.zh_cn || rec.en_us || rec.content) {
            const postText = extractPostText(rec)
            if (postText) return postText
          }
        }
      } catch {
        // fall through to raw string
      }
    }
    return rawContent
  }

  const contentRec = asRecord(rawContent)
  if (contentRec) {
    const text = asString(contentRec.text)
    if (text !== undefined) return text
    return extractPostText(contentRec)
  }

  return ''
}

/**
 * Normalizes a Feishu `im.message.receive_v1` event or `im +chat-messages-list` item
 * into a `Trigger`, dropping bot self-echoes and enforcing owner & allowed-chat rules.
 */
export function normalizeFeishuMessageEvent(
  raw: unknown,
  config: FeishuSourceConfig,
): Trigger | undefined {
  const root = asRecord(raw)
  if (!root) return undefined

  const header = asRecord(root.header)
  const event = asRecord(root.event) ?? root
  const message = asRecord(event.message) ?? event
  const sender = asRecord(event.sender) ?? asRecord(message.sender)
  const senderIdObj = asRecord(sender?.sender_id)

  const senderType = asString(sender?.sender_type ?? root.sender_type)
  if (senderType === 'bot' || senderType === 'app') {
    return undefined
  }

  const senderId = asString(
    senderIdObj?.open_id ?? sender?.id ?? senderIdObj?.user_id ?? root.sender_id,
  )
  if (!senderId) {
    return undefined
  }
  if (config.botOpenId && senderId === config.botOpenId) {
    return undefined
  }
  const senderAppId = asString(senderIdObj?.app_id)
  if (config.botAppId && (senderId === config.botAppId || senderAppId === config.botAppId)) {
    return undefined
  }

  const messageId = asString(message.message_id)
  const chatId = asString(message.chat_id)
  if (!messageId || !chatId) {
    return undefined
  }

  if (config.allowedChats.length > 0 && !config.allowedChats.includes(chatId)) {
    return undefined
  }

  const rootId = asString(message.root_id)
  const chatType = asString(message.chat_type)
  const feishuThreadId = asString(message.thread_id)
  const messageType = asString(message.message_type ?? message.msg_type)
  const senderName = asString(sender?.name)
  const thread: ThreadRef = {
    source: 'feishu',
    id: `${chatId}:${rootId ?? messageId}`,
  }
  const isOwner = Boolean(config.ownerOpenId && senderId === config.ownerOpenId)
  const text = extractMessageText(message, messageType)
  const at = parseFeishuTimestamp(message.create_time ?? header?.create_time)

  return {
    id: key('feishu', messageId),
    source: 'feishu',
    externalId: messageId,
    threads: [thread],
    actor: {
      source: 'feishu',
      id: senderId,
      ...(senderName ? { name: senderName } : {}),
    },
    isOwner,
    strength: 'explicit',
    at,
    text,
    channel: {
      source: 'feishu',
      thread,
      replyTo: messageId,
      meta: {
        chatId,
        ...(rootId ? { rootId } : {}),
        ...(chatType ? { chatType } : {}),
      },
    },
    meta: {
      chatId,
      messageId,
      ...(rootId ? { rootId } : {}),
      ...(feishuThreadId ? { feishuThreadId } : {}),
    },
  }
}

/**
 * Normalizes a Feishu `card.action.trigger` event, rejecting any click where
 * `operator_id !== config.ownerOpenId`.
 */
export function normalizeFeishuCardAction(
  raw: unknown,
  config: FeishuSourceConfig,
): NormalizedFeishuCardAction | undefined {
  const root = asRecord(raw)
  if (!root) return undefined

  const header = asRecord(root.header)
  const event = asRecord(root.event) ?? root
  const operator = asRecord(event.operator)
  const operatorId = asString(
    operator?.open_id ?? operator?.user_id ?? event.operator_id ?? root.operator_id,
  )

  if (!config.ownerOpenId || operatorId !== config.ownerOpenId) {
    return undefined
  }

  const action = asRecord(event.action) ?? asRecord(root.action)
  const value = asRecord(action?.value) ?? asRecord(root.value) ?? {}
  const actionKind = asString(value.kind ?? value.action ?? value.type)
  const ticketId = asString(value.ticketId ?? value.ticket_id)

  if ((actionKind === 'stop_ticket' || actionKind === 'stopTicket') && ticketId) {
    return { kind: 'stop_ticket', ticketId }
  }
  if ((actionKind === 'retry_ticket' || actionKind === 'retryTicket') && ticketId) {
    return { kind: 'retry_ticket', ticketId }
  }

  const context = asRecord(event.context) ?? asRecord(root.context)
  const chatId = asString(context?.open_chat_id ?? context?.chat_id ?? value.chatId) ?? 'card'
  const messageId =
    asString(context?.open_message_id ?? context?.message_id ?? value.messageId) ?? 'card'
  const rootId = asString(context?.root_id ?? value.rootId)
  const eventId = asString(header?.event_id ?? root.event_id)
  const at = parseFeishuTimestamp(header?.create_time ?? event.create_time)
  const thread: ThreadRef = {
    source: 'feishu',
    id: `${chatId}:${rootId ?? messageId}`,
  }
  const text =
    asString(value.text) ??
    asString(value.prompt) ??
    asString(action?.input_value) ??
    actionKind ??
    ''

  return {
    kind: 'trigger',
    trigger: {
      id: key('feishu-card', eventId ?? `${chatId}:${messageId}:${at}`),
      source: 'feishu',
      ...(eventId ? { externalId: eventId } : {}),
      threads: [thread],
      actor: {
        source: 'feishu',
        id: operatorId,
      },
      isOwner: true,
      strength: 'explicit',
      at,
      text,
      channel: {
        source: 'feishu',
        thread,
        replyTo: messageId,
        meta: {
          chatId,
          ...(rootId ? { rootId } : {}),
        },
      },
      meta: {
        cardAction: value,
        chatId,
        messageId,
      },
    },
  }
}

function parseLarkErrorEnvelope(
  result: LarkCommandResult,
): { subtype?: string; code?: number; message: string; missingScopes?: string[] } {
  const combined = `${result.stderr}\n${result.stdout}`.trim()
  for (const line of combined.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      const errObj = asRecord(parsed.error)
      if (errObj) {
        const subtype = asString(errObj.subtype ?? errObj.type)
        const message = asString(errObj.message) ?? combined
        const missingScopes = Array.isArray(errObj.missing_scopes)
          ? errObj.missing_scopes.filter((s): s is string => typeof s === 'string')
          : undefined
        return { subtype, message, missingScopes }
      }
      const code = typeof parsed.code === 'number' ? parsed.code : undefined
      const msg = asString(parsed.msg ?? parsed.message)
      if (code !== undefined || msg) {
        return { code, message: msg ?? combined }
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return { message: combined || `lark-cli exited with code ${result.exitCode}` }
}

function isWithdrawnReplyError(result: LarkCommandResult): { withdrawn: boolean; message: string } {
  const parsed = parseLarkErrorEnvelope(result)
  const combined = `${result.stderr}\n${result.stdout}\n${parsed.message}`
  const withdrawn =
    parsed.code === 230011 ||
    /\b230011\b/.test(combined) ||
    /withdrawn/i.test(combined)
  return { withdrawn, message: parsed.message }
}

function extractReplyTarget(row: OutboxRow): string | undefined {
  if (row.message.channel.replyTo) {
    return row.message.channel.replyTo
  }
  const threadId = row.message.channel.thread.id
  const colonIdx = threadId.indexOf(':')
  if (colonIdx >= 0 && colonIdx + 1 < threadId.length) {
    return threadId.slice(colonIdx + 1)
  }
  return undefined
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
    this.runner = options.runner ?? createDefaultLarkRunner(options.config.larkCliBin)
    this.outboxPollMs = options.outboxPollMs ?? 500
    this.readyTimeoutMs = options.readyTimeoutMs ?? 15_000
    this.onFatalError = options.onFatalError
  }

  async start(): Promise<void> {
    this.stopped = false
    await this.runStartupBackfill()

    try {
      const messageConsumer = await this.spawnAndAwaitReady('im.message.receive_v1', (payload) =>
        this.handleMessageEvent(payload),
      )
      this.consumers.push(messageConsumer)

      const cardConsumer = await this.spawnAndAwaitReady('card.action.trigger', (payload) =>
        this.handleCardActionEvent(payload),
      )
      this.consumers.push(cardConsumer)
    } catch (err) {
      await this.stop()
      throw err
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
      const stdin = consumer.handle.stdin as
        | (NodeJS.WritableStream & {
            destroyed?: boolean
            writableEnded?: boolean
            writableFinished?: boolean
          })
        | null
        | undefined
      if (stdin && !stdin.destroyed && !stdin.writableEnded) {
        stdin.end()
      }
      consumer.handle.kill('SIGTERM')
    }

    await Promise.all(
      active.map(async (c) => {
        await c.exited
        const stdin = c.handle.stdin as
          | (NodeJS.WritableStream & { destroyed?: boolean; writableFinished?: boolean })
          | null
          | undefined
        if (stdin && !stdin.destroyed && !stdin.writableFinished) {
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer)
              resolve()
            }
            const timer = setTimeout(done, 250)
            stdin.once('finish', done)
            stdin.once('close', done)
          })
        }
      }),
    )
  }

  private async runStartupBackfill(): Promise<void> {
    let chatIds = [...this.config.allowedChats]
    if (chatIds.length === 0) {
      try {
        const res = await this.client.rpc<{ items: Thread[] }>({
          method: 'query',
          target: 'threads',
          limit: 200,
        })
        const discovered = new Set<string>()
        for (const thread of res.items) {
          if (thread.ref.source !== 'feishu') continue
          const colonIdx = thread.ref.id.indexOf(':')
          const chatId = colonIdx > 0 ? thread.ref.id.slice(0, colonIdx) : thread.ref.id
          if (chatId && chatId !== 'card') {
            discovered.add(chatId)
          }
        }
        chatIds = [...discovered]
      } catch {
        // skip gracefully if thread query fails
      }
    }
    if (chatIds.length === 0) {
      return
    }

    const now = new Date()
    const start = new Date(now.getTime() - this.config.backfillWindowHours * 3_600_000)
    const startIso = start.toISOString()
    const endIso = now.toISOString()
    const notices: FeishuNotice[] = []

    for (const chatId of chatIds) {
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
          const errInfo = parseLarkErrorEnvelope(result)
          if (errInfo.subtype === 'missing_scope' || /missing_scope/i.test(errInfo.message)) {
            notices.push({
              at: endIso,
              phase: 'backfill',
              subtype: 'missing_scope',
              message: errInfo.message,
              missingScopes: errInfo.missingScopes,
            })
            continue
          }
          notices.push({
            at: endIso,
            phase: 'backfill',
            subtype: errInfo.subtype ?? 'backfill_error',
            message: errInfo.message,
          })
          continue
        }

        const parsed = JSON.parse(result.stdout || '{}') as Record<string, unknown>
        const rawItems = Array.isArray(parsed.messages)
          ? parsed.messages
          : Array.isArray(parsed.items)
            ? parsed.items
            : Array.isArray(asRecord(parsed.data)?.items)
              ? (asRecord(parsed.data)!.items as unknown[])
              : []

        const triggers: Trigger[] = []
        for (const item of rawItems) {
          const itemRec = asRecord(item)
          const normalized = normalizeFeishuMessageEvent(
            itemRec && !itemRec.chat_id ? { ...itemRec, chat_id: chatId } : item,
            this.config,
          )
          if (normalized) {
            triggers.push(normalized)
          }
        }

        if (triggers.length > 0) {
          await this.client.submitTriggers(triggers)
        }
      } catch (err) {
        notices.push({
          at: endIso,
          phase: 'backfill',
          subtype: 'backfill_exception',
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }

    try {
      const existing = ((await this.client.getCursor('feishu')) as FeishuCursor | null) ?? {}
      const nextCursor: FeishuCursor = {
        ...existing,
        lastBackfillAt: endIso,
        ...(notices.length > 0
          ? { notices: [...(existing.notices ?? []).slice(-9), ...notices] }
          : {}),
      }
      await this.client.setCursor('feishu', nextCursor)
    } catch {
      // non-fatal cursor update failure
    }
  }

  private spawnAndAwaitReady(
    eventKey: string,
    onEvent: (payload: unknown) => Promise<void>,
  ): Promise<ActiveConsumer> {
    const handle = this.runner.spawnConsume(eventKey, ['--as', 'bot'])
    const stdinKeepAlive = new PassThrough()
    if (handle.stdin) {
      stdinKeepAlive.pipe(handle.stdin)
    }

    const exited = new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve()
      }
      handle.once('exit', done)
      handle.once('error', done)
    })

    const stdoutRl = readline.createInterface({ input: handle.stdout, crlfDelay: Infinity })
    stdoutRl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      try {
        const payload = JSON.parse(trimmed) as unknown
        void onEvent(payload).catch((err) => {
          console.error(`[feishu] failed to handle ${eventKey}:`, err)
        })
      } catch {
        // ignore non-JSON stdout line
      }
    })

    return new Promise<ActiveConsumer>((resolve, reject) => {
      let settled = false
      const stderrLines: string[] = []
      const stderrRl = readline.createInterface({ input: handle.stderr, crlfDelay: Infinity })

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        stdinKeepAlive.end()
        handle.kill('SIGTERM')
        reject(new Error(`Timed out waiting for [event] ready on ${eventKey}`))
      }, this.readyTimeoutMs)

      const failBeforeReady = (reason: string) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error(`lark-cli event consume ${eventKey} failed before ready: ${reason}`))
      }

      stderrRl.on('line', (line) => {
        stderrLines.push(line)
        if (!settled && line.includes('[event] ready')) {
          settled = true
          clearTimeout(timer)
          resolve({ eventKey, handle, stdinKeepAlive, exited })
        }
      })

      handle.once('error', (err) => {
        if (!settled) {
          failBeforeReady(err.message)
          return
        }
        if (!this.stopped) {
          const fatal = new Error(`lark-cli event consume ${eventKey} errored: ${err.message}`)
          void this.stop().finally(() => this.onFatalError?.(fatal))
        }
      })
      handle.once('exit', (code) => {
        if (!settled) {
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

  private async handleMessageEvent(payload: unknown): Promise<void> {
    const trigger = normalizeFeishuMessageEvent(payload, this.config)
    if (!trigger) return
    await this.client.submitTrigger(trigger)
  }

  private async handleCardActionEvent(payload: unknown): Promise<void> {
    const action = normalizeFeishuCardAction(payload, this.config)
    if (!action) return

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
    if (this.stopped) return
    this.outboxTimer = setTimeout(() => {
      void this.drainOutboxOnce().finally(() => {
        this.scheduleOutboxPoll()
      })
    }, this.outboxPollMs)
  }

  async drainOutboxOnce(): Promise<void> {
    if (this.stopped || this.outboxInFlight) return
    this.outboxInFlight = true
    try {
      const items = await this.client.claimOutbox('feishu', 10)
      for (const row of items) {
        if (this.stopped) break
        await this.deliverOutboxRow(row)
      }
    } catch (err) {
      if (!this.stopped) {
        console.error('[feishu] outbox poll failed:', err)
      }
    } finally {
      this.outboxInFlight = false
    }
  }

  private async deliverOutboxRow(row: OutboxRow): Promise<void> {
    const messageId = extractReplyTarget(row)
    if (!messageId) {
      await this.client.settleOutbox(row.id, {
        status: 'gone',
        reason: 'Missing Feishu replyTo message_id',
      })
      return
    }

    const idempotencyKey = row.id.length > 50 ? key('feishu-idem', row.id) : row.id
    const cardJson = asString(row.message.channel.meta?.cardJson)
    const args = cardJson
      ? [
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
      : [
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

    try {
      const result = await this.runner.exec(args)
      if (result.exitCode === 0) {
        await this.client.settleOutbox(row.id, { status: 'sent' })
        return
      }

      const { withdrawn, message } = isWithdrawnReplyError(result)
      if (withdrawn) {
        await this.client.settleOutbox(row.id, { status: 'gone', reason: message })
        return
      }

      await this.client.settleOutbox(row.id, { status: 'retry', error: message })
    } catch (err) {
      await this.client.settleOutbox(row.id, {
        status: 'retry',
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

/**
 * CLI entrypoint for `famlr internal source-feishu` invoked by `SourceSupervisor`.
 */
export async function runFeishuSourceCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const socketIdx = argv.indexOf('--socket')
  const socketPath =
    (socketIdx >= 0 ? argv[socketIdx + 1] : undefined) ??
    process.env.FAMLR_SOCKET ??
    path.join(process.env.FAMLR_HOME ?? path.join(process.env.HOME ?? '.', '.famlr'), 'famlr.sock')

  const client = new BusClient(socketPath)
  const sourcesRes = await client.rpc<{ items: SourceRecord[] }>({
    method: 'query',
    target: 'sources',
  })
  const feishuSource = sourcesRes.items.find((s) => s.id === 'feishu')
  if (!feishuSource || !feishuSource.enabled) {
    return 0
  }

  const policyEntry = await client.rpc<{ value: PolicyConfig } | null>({
    method: 'query',
    target: 'policy',
  })
  const parsedConfig = FeishuSourceConfigSchema.parse(feishuSource.config ?? {})
  const config: FeishuSourceConfig = {
    ...parsedConfig,
    ownerOpenId: parsedConfig.ownerOpenId || policyEntry?.value.ownerOpenId || '',
  }

  let fatalError: Error | undefined
  let resolveDone!: () => void
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve
  })

  const daemon = new FeishuSourceDaemon({
    client,
    config,
    onFatalError: (err) => {
      fatalError = err
      resolveDone()
    },
  })
  await daemon.start()

  let stopping = false
  const shutdown = () => {
    if (stopping) return
    stopping = true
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

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.basename(process.argv[1]) === 'feishu.ts' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isDirectExecution) {
  runFeishuSourceCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  })
}
