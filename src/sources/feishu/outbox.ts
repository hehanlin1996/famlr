import type { BusClient } from '../../bus/client.ts'
import type { Ticket, Trigger } from '../../core/index.ts'
import type { OutboxRow } from '../../store/index.ts'
import type { FeishuNotice, LarkCommandResult, LarkRunner, ParsedLarkError } from './types.ts'
import { key, logStderr } from '../../core/index.ts'
import { DecisionKindValue } from '../../shared/constants.ts'
import { asString } from '../../shared/json.ts'
import { checkWithdrawnReplyError, parseLarkErrorEnvelope } from './lark-cli.ts'

const LARK_MESSAGES_REPLY_CMD = '+messages-reply'
const LARK_MESSAGE_ID_FLAG = '--message-id'
const LARK_REPLY_IN_THREAD_FLAG = '--reply-in-thread'
const LARK_IDEMPOTENCY_KEY_FLAG = '--idempotency-key'
const FEISHU_LOG_SOURCE = 'feishu'
const REACTION_FAILED_EVENT = 'reaction.failed'
const OUTBOX_GONE_EVENT = 'outbox.gone'
const OUTBOX_RETRY_EVENT = 'outbox.retry'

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

function buildReplyCommandArguments(row: OutboxRow, messageId: string): string[] {
  const idempotencyKey = row.id.length > 50 ? key('feishu-idem', row.id) : row.id
  const cardJson = asString(row.message.channel.meta?.cardJson)
  if (cardJson === undefined) {
    return [
      'im',
      LARK_MESSAGES_REPLY_CMD,
      '--as',
      'bot',
      LARK_MESSAGE_ID_FLAG,
      messageId,
      '--markdown',
      row.message.text,
      LARK_REPLY_IN_THREAD_FLAG,
      LARK_IDEMPOTENCY_KEY_FLAG,
      idempotencyKey,
    ]
  }
  return [
    'im',
    LARK_MESSAGES_REPLY_CMD,
    '--as',
    'bot',
    LARK_MESSAGE_ID_FLAG,
    messageId,
    '--msg-type',
    'interactive',
    '--content',
    cardJson,
    LARK_REPLY_IN_THREAD_FLAG,
    LARK_IDEMPOTENCY_KEY_FLAG,
    idempotencyKey,
  ]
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

  private async deliverOutboxRow(row: OutboxRow): Promise<void> {
    const messageId = extractReplyTarget(row)
    if (messageId === undefined) {
      logStderr(FEISHU_LOG_SOURCE, OUTBOX_GONE_EVENT, { outboxId: row.id, kind: row.kind, ticketId: row.ticketId, reason: 'missing_reply_to' })
      await this.dependencies.client.settleOutbox(row.id, { status: 'gone', reason: 'Missing Feishu replyTo message_id' })
      return
    }

    try {
      const result = await this.dependencies.runner.exec(buildReplyCommandArguments(row, messageId))
      if (result.exitCode === 0) {
        logStderr(FEISHU_LOG_SOURCE, 'outbox.sent', { outboxId: row.id, kind: row.kind, ticketId: row.ticketId, messageId })
        await this.dependencies.client.settleOutbox(row.id, { status: 'sent' })
        await this.maybeReactCompletion(row)
        return
      }

      const { withdrawn, message } = checkWithdrawnReplyError(result)
      if (withdrawn) {
        logStderr(FEISHU_LOG_SOURCE, OUTBOX_GONE_EVENT, { outboxId: row.id, kind: row.kind, ticketId: row.ticketId, messageId, reason: message })
        await this.dependencies.client.settleOutbox(row.id, { status: 'gone', reason: message })
        return
      }

      logStderr(FEISHU_LOG_SOURCE, OUTBOX_RETRY_EVENT, { outboxId: row.id, kind: row.kind, ticketId: row.ticketId, messageId, error: message })
      await this.dependencies.client.settleOutbox(row.id, { status: 'retry', error: message })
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
      const items = await this.dependencies.client.claimOutbox('feishu', 10)
      for (const row of items) {
        if (this.dependencies.isStopped()) {
          break
        }
        await this.deliverOutboxRow(row)
      }
    }
    catch (error) {
      if (!this.dependencies.isStopped()) {
        logStderr('feishu', 'outbox.poll_failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    finally {
      this.outboxInFlight = false
    }
  }
}
