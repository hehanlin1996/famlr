import type { OutboxRow } from '../store/index.ts'
import type { BusClient } from './client.ts'
import { randomUUID } from 'node:crypto'
import { sleep } from '../shared/runtime.ts'

export interface SendLocalMessageOptions {
  threadId?: string
  waitTimeoutMs?: number
  pollIntervalMs?: number
  actorId?: string
  actorName?: string
  bindThread?: boolean
}

export interface LocalOutboxDrainerOptions {
  threadId?: string
  timeoutMs?: number
  pollIntervalMs?: number
  stopOnFirstReply?: boolean
}

/**
 * Drains pending `local` channel messages from the DurableOutbox via BusClient,
 * settling matching replies as `'sent'` and returning their text payloads.
 */
export type LocalOutboxDrainerClient = Pick<BusClient, 'claimOutbox' | 'settleOutbox'>

export type LocalChatClientPort = Pick<BusClient, 'submitTrigger'> & Partial<LocalOutboxDrainerClient>

export async function runLocalOutboxDrainer(
  client: LocalOutboxDrainerClient,
  options: LocalOutboxDrainerOptions = {},
): Promise<string[]> {
  const timeoutMs = options.timeoutMs ?? 5000
  const pollIntervalMs = options.pollIntervalMs ?? 50
  const isStopOnFirstReply = options.stopOnFirstReply ?? true
  const deadline = Date.now() + timeoutMs
  const replies: string[] = []

  while (true) {
    const claimed: OutboxRow[] = await client.claimOutbox('local', 20, options.threadId)
    for (const row of claimed) {
      replies.push(row.message.text)
      await client.settleOutbox(row.id, { status: 'sent' })
    }

    if (isStopOnFirstReply && replies.length > 0) {
      return replies
    }

    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return replies
    }

    await sleep(Math.min(pollIntervalMs, remaining))
  }
}

/**
 * Posts an owner-authorized trigger on the built-in `local` channel and optionally
 * waits for matching replies queued in DurableOutbox.
 */
export async function sendLocalMessage(
  client: LocalChatClientPort,
  text: string,
  options: SendLocalMessageOptions = {},
): Promise<{ triggerId: string, replies: string[] }> {
  const threadId = options.threadId ?? `local-${randomUUID()}`
  const triggerId = `local-${randomUUID()}`
  const thread = { source: 'local', id: threadId }

  const result = await client.submitTrigger({
    id: triggerId,
    source: 'local',
    threads: [thread],
    actor: {
      source: 'local',
      id: options.actorId ?? 'owner',
      name: options.actorName ?? 'Owner',
    },
    isOwner: true,
    strength: 'explicit',
    at: new Date().toISOString(),
    text,
    channel: {
      source: 'local',
      thread,
      replyTo: triggerId,
    },
    meta: options.bindThread === false ? { bindThread: false } : {},
  })

  if (options.waitTimeoutMs === 0) {
    return { triggerId: result.id, replies: [] }
  }

  if (!client.claimOutbox || !client.settleOutbox) {
    throw new Error('BusClient claimOutbox and settleOutbox are required when waitTimeoutMs !== 0')
  }
  const replies = await runLocalOutboxDrainer(
    { claimOutbox: client.claimOutbox.bind(client), settleOutbox: client.settleOutbox.bind(client) },
    {
      threadId,
      timeoutMs: options.waitTimeoutMs ?? 5000,
      pollIntervalMs: options.pollIntervalMs,
    },
  )

  return { triggerId: result.id, replies }
}
