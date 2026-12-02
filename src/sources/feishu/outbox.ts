import type { BusClient } from '../../bus/client.ts'
import type { OutboundMessage, Ticket, Trigger } from '../../core/index.ts'
import type { OutboxRow } from '../../store/index.ts'
import type { FeishuNotice, LarkCommandResult, LarkRunner, ParsedLarkError } from './types.ts'
import path from 'node:path'
import { key, logStderr } from '../../core/index.ts'
import { DecisionKindValue } from '../../shared/constants.ts'
import { asString } from '../../shared/json.ts'
import { checkWithdrawnReplyError, parseLarkErrorEnvelope } from './lark-cli.ts'

const LARK_IM_DOMAIN = 'im'
const LARK_MESSAGES_REPLY_CMD = '+messages-reply'
const LARK_AS_FLAG = '--as'
const LARK_BOT_ACTOR = 'bot'
const LARK_MESSAGE_ID_FLAG = '--message-id'
const LARK_REPLY_IN_THREAD_FLAG = '--reply-in-thread'
const LARK_IDEMPOTENCY_KEY_FLAG = '--idempotency-key'
const FEISHU_LOG_SOURCE = 'feishu'
const REACTION_FAILED_EVENT = 'reaction.failed'
const OUTBOX_GONE_EVENT = 'outbox.gone'
const OUTBOX_RETRY_EVENT = 'outbox.retry'
const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.tiff',
  '.tif',
  '.ico',
  '.heic',
])

interface RichOutboundAttachment {
  path: string
  kind?: 'image' | 'file'
  name?: string
}

interface RichOutboundMessageView {
  channel: OutboundMessage['channel']
  text: string
  card?: Record<string, unknown>
  attachments?: RichOutboundAttachment[]
}

export type FeishuOutboxClientPort = Pick<BusClient, 'claimOutbox' | 'settleOutbox' | 'rpc'>

export interface FeishuOutboxDependencies {
  client: FeishuOutboxClientPort
  runner: LarkRunner
  appendNotice: (notice: FeishuNotice) => Promise<void>
  isStopped: () => boolean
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

function isReactionPermissionError(result: LarkCommandResult, errorInfo: ParsedLarkError): boolean {
  const combined = `${result.stderr}\n${result.stdout}\n${errorInfo.message}`
  return errorInfo.subtype === 'missing_scope'
    || /missing_scope|permission denied|99991672|99991663/i.test(combined)
}

function isImageAttachment(attachment: RichOutboundAttachment): boolean {
  if (attachment.kind === 'image') {
    return true
  }
  if (attachment.kind === 'file') {
    return false
  }
  return IMAGE_EXTENSIONS.has(path.extname(attachment.path).toLowerCase())
}

function buildReplyBasePrefix(messageId: string): string[] {
  return [
    LARK_IM_DOMAIN,
    LARK_MESSAGES_REPLY_CMD,
    LARK_AS_FLAG,
    LARK_BOT_ACTOR,
    LARK_MESSAGE_ID_FLAG,
    messageId,
  ]
}

function buildReplyTailFlags(idempotencyKey: string): string[] {
  return [
    LARK_REPLY_IN_THREAD_FLAG,
    LARK_IDEMPOTENCY_KEY_FLAG,
    idempotencyKey,
  ]
}

function resolveCardJsonPayload(message: RichOutboundMessageView): string | undefined {
  if (message.card !== undefined) {
    return JSON.stringify(message.card)
  }
  return asString(message.channel.meta?.cardJson)
}

function resolveValidAttachments(message: RichOutboundMessageView): RichOutboundAttachment[] {
  if (!Array.isArray(message.attachments)) {
    return []
  }
  return message.attachments.filter(item => typeof item?.path === 'string' && item.path !== '')
}

function buildReplyCommandSequence(row: OutboxRow, messageId: string): string[][] {
  const message: RichOutboundMessageView = row.message
  const baseIdempotencyKey = row.id.length > 50 ? key('feishu-idem', row.id) : row.id
  const cardJson = resolveCardJsonPayload(message)
  const attachments = resolveValidAttachments(message)
  const commands: string[][] = []

  if (cardJson !== undefined) {
    commands.push([
      ...buildReplyBasePrefix(messageId),
      '--msg-type',
      'interactive',
      '--content',
      cardJson,
      ...buildReplyTailFlags(baseIdempotencyKey),
    ])
  }
  else if (attachments.length === 0 || message.text.trim() !== '') {
    commands.push([
      ...buildReplyBasePrefix(messageId),
      '--markdown',
      message.text,
      ...buildReplyTailFlags(baseIdempotencyKey),
    ])
  }

  for (const [index, attachment] of attachments.entries()) {
    const attachmentFlag = isImageAttachment(attachment) ? '--image' : '--file'
    const attachmentKey = key('feishu-att', row.id, String(index))
    commands.push([
      ...buildReplyBasePrefix(messageId),
      attachmentFlag,
      attachment.path,
      ...buildReplyTailFlags(attachmentKey),
    ])
  }

  return commands
}

export class FeishuOutbox {
  private readonly dependencies: FeishuOutboxDependencies
  private readonly pendingReactions = new Map<string, Promise<void>>()
  private reactionsDisabled = false
  private outboxInFlight = false

  constructor(dependencies: FeishuOutboxDependencies) {
    this.dependencies = dependencies
  }

  private async appendReactionNotice(errorInfo: ParsedLarkError): Promise<void> {
    const isMissingScope = errorInfo.subtype === 'missing_scope' || /missing_scope/i.test(errorInfo.message)
    await this.dependencies.appendNotice({
      at: new Date().toISOString(),
      phase: 'reaction',
      subtype: isMissingScope ? 'missing_scope' : 'permission_denied',
      message: errorInfo.message,
      ...(errorInfo.missingScopes && { missingScopes: errorInfo.missingScopes }),
    })
  }

  private async addReactionSafe(messageId: string, emojiType: 'OnIt' | 'DONE'): Promise<void> {
    if (messageId === '' || this.reactionsDisabled) {
      return
    }
    try {
      const result = await this.dependencies.runner.exec([
        LARK_IM_DOMAIN,
        'reactions',
        'create',
        LARK_AS_FLAG,
        LARK_BOT_ACTOR,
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
      logStderr(FEISHU_LOG_SOURCE, REACTION_FAILED_EVENT, {
        messageId,
        emojiType,
        exitCode: result.exitCode,
        subtype: errorInfo.subtype,
        error: errorInfo.message,
      })
      if (!this.reactionsDisabled && isReactionPermissionError(result, errorInfo)) {
        this.reactionsDisabled = true
        await this.appendReactionNotice(errorInfo)
      }
    }
    catch (error) {
      logStderr(FEISHU_LOG_SOURCE, REACTION_FAILED_EVENT, {
        messageId,
        emojiType,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async lookupTicketReactTarget(ticketId: string): Promise<string | undefined> {
    try {
      const ticket = await this.dependencies.client.rpc<Ticket>({
        method: 'query',
        target: 'ticket',
        id: ticketId,
      })
      const matching = ticket.channels?.find(c => c.source === FEISHU_LOG_SOURCE)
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
    if (this.reactionsDisabled || (row.kind !== DecisionKindValue.DirectReply && row.kind !== 'result')) {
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

  private async settleCommandFailure(
    row: OutboxRow,
    messageId: string,
    result: LarkCommandResult,
  ): Promise<void> {
    const { withdrawn, message } = checkWithdrawnReplyError(result)
    if (withdrawn) {
      logStderr(FEISHU_LOG_SOURCE, OUTBOX_GONE_EVENT, {
        outboxId: row.id,
        kind: row.kind,
        ticketId: row.ticketId,
        messageId,
        reason: message,
      })
      await this.dependencies.client.settleOutbox(row.id, { status: 'gone', reason: message })
      return
    }
    logStderr(FEISHU_LOG_SOURCE, OUTBOX_RETRY_EVENT, {
      outboxId: row.id,
      kind: row.kind,
      ticketId: row.ticketId,
      messageId,
      error: message,
    })
    await this.dependencies.client.settleOutbox(row.id, { status: 'retry', error: message })
  }

  private async deliverOutboxRow(row: OutboxRow): Promise<void> {
    const messageId = extractReplyTarget(row)
    if (messageId === undefined) {
      logStderr(FEISHU_LOG_SOURCE, OUTBOX_GONE_EVENT, { outboxId: row.id, kind: row.kind, ticketId: row.ticketId, reason: 'missing_reply_to' })
      await this.dependencies.client.settleOutbox(row.id, { status: 'gone', reason: 'Missing Feishu replyTo message_id' })
      return
    }

    try {
      const commandSequence = buildReplyCommandSequence(row, messageId)
      for (const commandArguments of commandSequence) {
        const result = await this.dependencies.runner.exec(commandArguments)
        if (result.exitCode !== 0) {
          await this.settleCommandFailure(row, messageId, result)
          return
        }
      }
      logStderr(FEISHU_LOG_SOURCE, 'outbox.sent', { outboxId: row.id, kind: row.kind, ticketId: row.ticketId, messageId })
      await this.dependencies.client.settleOutbox(row.id, { status: 'sent' })
      await this.maybeReactCompletion(row)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logStderr(FEISHU_LOG_SOURCE, OUTBOX_RETRY_EVENT, { outboxId: row.id, kind: row.kind, ticketId: row.ticketId, messageId, error: message })
      await this.dependencies.client.settleOutbox(row.id, { status: 'retry', error: message })
    }
  }

  async maybeReactInbound(messageId: string | undefined, shouldReact?: boolean): Promise<void> {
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

  reactToEligibleTriggers(
    triggers: Trigger[],
    results: Array<{ shouldReact?: boolean }>,
  ): void {
    for (const [index, trigger] of triggers.entries()) {
      if (trigger.human !== false && trigger.meta.cardAction === undefined) {
        void this.maybeReactInbound(asString(trigger.meta.messageId), results[index]?.shouldReact)
      }
    }
  }

  async drainOnce(): Promise<void> {
    if (this.dependencies.isStopped() || this.outboxInFlight) {
      return
    }
    this.outboxInFlight = true
    try {
      const items = await this.dependencies.client.claimOutbox(FEISHU_LOG_SOURCE, 10)
      for (const row of items) {
        if (this.dependencies.isStopped()) {
          break
        }
        await this.deliverOutboxRow(row)
      }
    }
    catch (error) {
      if (!this.dependencies.isStopped()) {
        logStderr(FEISHU_LOG_SOURCE, 'outbox.poll_failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    finally {
      this.outboxInFlight = false
    }
  }
}
