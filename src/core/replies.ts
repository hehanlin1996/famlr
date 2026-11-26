import type { ChannelReference } from './model.ts'
import type { PartDependencies } from './part.ts'
import { isoTime, key } from './ids.ts'

export type ReplyPurpose = 'direct_reply' | 'ack' | 'attention' | 'result' | 'proactive'

export interface ReplyRequest {
  ticketId?: string
  channel: ChannelReference
  purpose: ReplyPurpose
  text: string
  idempotencyKey?: string
}

export type ReplyResult
  = | { status: 'enqueued', idempotencyKey: string }
    | { status: 'would_reply', idempotencyKey: string }

/**
 * Handles outbound reply enqueueing, idempotency keys, and observe-mode interception.
 */
export class Replies {
  private readonly deps: PartDependencies

  constructor(dependencies: PartDependencies) {
    this.deps = dependencies
  }

  send(request: ReplyRequest): ReplyResult {
    const now = isoTime(this.deps.now())
    const idempotencyKey
      = request.idempotencyKey
        ?? key(
          'reply',
          request.ticketId ?? 'none',
          request.purpose,
          request.channel.source,
          request.channel.thread.id,
          request.text,
          now,
        )

    if (request.purpose === 'proactive' && this.deps.policy.sourceMode(request.channel.source) === 'observe') {
      return { status: 'would_reply', idempotencyKey }
    }

    this.deps.outbox.enqueue({
      idempotencyKey,
      ticketId: request.ticketId,
      channel: request.channel,
      kind: request.purpose,
      text: request.text,
      at: now,
    })

    this.deps.events.emit({
      type: 'reply.enqueued',
      idempotencyKey,
      ticketId: request.ticketId,
      kind: request.purpose,
      at: now,
    })

    return { status: 'enqueued', idempotencyKey }
  }

  withdraw(idempotencyKey: string): void {
    this.deps.outbox.withdraw(idempotencyKey)
  }
}
