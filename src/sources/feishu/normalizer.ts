import type { ActorReference, AddressedKind, Trigger, TriggerAttachment } from '../../core/index.ts'
import type { FeishuSourceConfig, NormalizedFeishuCardAction } from './types.ts'
import { isoTime, key } from '../../core/index.ts'
import { asRecord, asString } from '../../shared/json.ts'
import { pickFirstString } from './lark-cli.ts'
import { extractMessageAttachments, extractMessageText, shouldLookupRawAttachments } from './normalizer-content.ts'

export function parseNumericTimestamp(rawNumber: number): string {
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
  requiresRawAttachmentLookup?: boolean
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
    ...(parameters.requiresRawAttachmentLookup && { _rawAttachmentLookup: true }),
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

function resolveMessageAddressed(isDirect: boolean, isBotMentioned: boolean): AddressedKind | undefined {
  if (isDirect) {
    return 'direct'
  }
  return isBotMentioned ? 'mention' : undefined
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
  const attachments = extractMessageAttachments(message, messageId, {
    messageType,
    larkCliProfile: config.larkCliProfile,
  })
  const requiresRawAttachmentLookup = shouldLookupRawAttachments({ message, messageType, rawText, attachments })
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
    requiresRawAttachmentLookup,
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
