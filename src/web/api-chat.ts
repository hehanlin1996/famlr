import type { BusClient } from '../bus/client.ts'
import type { Trigger } from '../core/index.ts'
import type { OutboxRow, PageResult } from '../store/index.ts'
import { BuiltinSourceId, OutboxStatusValue } from '../shared/constants.ts'
import { threadKey } from '../shared/ids.ts'

export const DEFAULT_WEB_CHAT_THREAD = 'web-main'

export interface WebChatMessageDto {
  id: string
  role: 'user' | 'assistant'
  text: string
  at: string
  kind?: string
  ticketId?: string
}

export function normalizeChatThread(raw: unknown): string {
  return typeof raw === 'string' && raw.trim() !== ''
    ? raw.trim()
    : DEFAULT_WEB_CHAT_THREAD
}

/**
 * Claims pending `local` outbox replies for `threadId` and settles them as `sent`
 * so Web clients receive asynchronous replies even after HTTP request completion.
 */
export type ChatBusClientPort = Pick<BusClient, 'claimOutbox' | 'settleOutbox' | 'rpc'>

export async function drainLocalChatReplies(
  client: Pick<BusClient, 'claimOutbox' | 'settleOutbox'>,
  threadId = DEFAULT_WEB_CHAT_THREAD,
): Promise<OutboxRow[]> {
  const claimed = await client.claimOutbox(BuiltinSourceId.Local, 20, threadId)
  for (const row of claimed) {
    await client.settleOutbox(row.id, { status: OutboxStatusValue.Sent })
  }
  return claimed
}

function compareChatMessages(a: WebChatMessageDto, b: WebChatMessageDto): number {
  const timeDelta = a.at.localeCompare(b.at)
  if (timeDelta !== 0) {
    return timeDelta
  }
  if (a.role !== b.role) {
    return a.role === 'user' ? -1 : 1
  }
  return a.id.localeCompare(b.id)
}

function toAssistantChatMessage(row: OutboxRow): WebChatMessageDto {
  return {
    id: row.id,
    role: 'assistant',
    text: row.message.text,
    at: row.createdAt,
    kind: row.kind,
    ...(row.ticketId !== undefined && { ticketId: row.ticketId }),
  }
}

/**
 * Drains pending `local` replies and returns the chronological chat history for `threadId`,
 * filtering by `threadId` / `channelKey` at the SQLite layer before applying page limits.
 */
export async function listChatMessages(
  client: ChatBusClientPort,
  threadId = DEFAULT_WEB_CHAT_THREAD,
): Promise<{ thread: string, messages: WebChatMessageDto[] }> {
  await drainLocalChatReplies(client, threadId)
  const expectedChannelKey = threadKey({ source: BuiltinSourceId.Local, id: threadId })
  const [triggersPage, outboxPage] = await Promise.all([
    client.rpc<PageResult<Trigger>>({
      method: 'query',
      target: 'triggers',
      source: BuiltinSourceId.Local,
      threadId,
      limit: 200,
    }),
    client.rpc<{ items: OutboxRow[], total: number }>({
      method: 'query',
      target: 'outbox',
      source: BuiltinSourceId.Local,
      channelKey: expectedChannelKey,
      excludeWithdrawn: true,
      limit: 200,
    }),
  ])

  const userMessages: WebChatMessageDto[] = triggersPage.items.map(trigger => ({
    id: trigger.id,
    role: 'user',
    text: trigger.text,
    at: trigger.at,
  }))
  const assistantMessages: WebChatMessageDto[] = outboxPage.items
    .filter(row => row.channelKey === expectedChannelKey && row.status !== 'withdrawn')
    .map(row => toAssistantChatMessage(row))

  const messages = [...userMessages, ...assistantMessages].toSorted(compareChatMessages)
  return { thread: threadId, messages }
}
