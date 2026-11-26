import { randomUUID } from 'node:crypto'
import type { BusClient } from '../bus/client.ts'
import type { OutboxRow } from '../store/index.ts'

export interface SendLocalMessageOptions {
  threadId?: string
  waitTimeoutMs?: number
  pollIntervalMs?: number
  actorId?: string
  actorName?: string
}

export interface LocalOutboxDrainerOptions {
  threadId?: string
  timeoutMs?: number
  pollIntervalMs?: number
  stopOnFirstReply?: boolean
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Drains pending `local` channel messages from the DurableOutbox via BusClient,
 * settling matching replies as `'sent'` and returning their text payloads.
 */
export async function runLocalOutboxDrainer(
  client: BusClient,
  opts: LocalOutboxDrainerOptions = {},
): Promise<string[]> {
  const timeoutMs = opts.timeoutMs ?? 5_000
  const pollIntervalMs = opts.pollIntervalMs ?? 50
  const stopOnFirstReply = opts.stopOnFirstReply ?? true
  const deadline = Date.now() + timeoutMs
  const replies: string[] = []

  while (true) {
    const claimed: OutboxRow[] = await client.claimOutbox('local', 20)
    for (const row of claimed) {
      if (opts.threadId && row.message.channel.thread.id !== opts.threadId) {
        await client.settleOutbox(row.id, {
          status: 'retry',
          error: `Unmatched local thread ${row.message.channel.thread.id}`,
        })
        continue
      }
      replies.push(row.message.text)
      await client.settleOutbox(row.id, { status: 'sent' })
    }

    if (stopOnFirstReply && replies.length > 0) {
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
  client: BusClient,
  text: string,
  opts: SendLocalMessageOptions = {},
): Promise<{ triggerId: string; replies: string[] }> {
  const threadId = opts.threadId ?? `local-${randomUUID()}`
  const triggerId = `local-${randomUUID()}`
  const thread = { source: 'local', id: threadId }

  const res = await client.submitTrigger({
    id: triggerId,
    source: 'local',
    threads: [thread],
    actor: {
      source: 'local',
      id: opts.actorId ?? 'owner',
      name: opts.actorName ?? 'Owner',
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
    meta: {},
  })

  if (opts.waitTimeoutMs === 0) {
    return { triggerId: res.id, replies: [] }
  }

  const replies = await runLocalOutboxDrainer(client, {
    threadId,
    timeoutMs: opts.waitTimeoutMs ?? 5_000,
    pollIntervalMs: opts.pollIntervalMs,
  })

  return { triggerId: res.id, replies }
}
