import { z } from 'zod'
import { SourceRecordSchema } from '../store/index.ts'

const UnknownRecordSchema = z.record(z.string(), z.unknown())
const MatchedRulesSchema = z.array(z.string()).optional()

export const ActorReferenceSchema = z.object({
  source: z.string().min(1),
  id: z.string().min(1),
  name: z.string().optional(),
})

export const ThreadReferenceSchema = z.object({
  source: z.string().min(1),
  id: z.string().min(1),
})

export const ChannelReferenceSchema = z.object({
  source: z.string().min(1),
  thread: ThreadReferenceSchema,
  replyTo: z.string().optional(),
  meta: UnknownRecordSchema.optional(),
})

export {
  ActorReferenceSchema as ActorRefSchema,
  ChannelReferenceSchema as ChannelRefSchema,
  ThreadReferenceSchema as ThreadRefSchema,
}

export const TriggerInputSchema = z.object({
  id: z.string().min(1).optional(),
  source: z.string().min(1),
  externalId: z.string().optional(),
  threads: z.array(ThreadReferenceSchema),
  actor: ActorReferenceSchema,
  isOwner: z.boolean().optional(),
  strength: z.enum(['explicit', 'inferred']).default('explicit'),
  addressed: z.enum(['direct', 'mention']).optional(),
  human: z.boolean().optional(),
  scope: z.string().optional(),
  at: z.string().optional(),
  text: z.string(),
  channel: ChannelReferenceSchema.optional(),
  mode: z.enum(['off', 'observe', 'auto']).optional(),
  meta: UnknownRecordSchema.default({}),
})

export type TriggerInput = z.input<typeof TriggerInputSchema>

export const PostTriggersRequestSchema = z.union([
  z.object({ triggers: z.array(TriggerInputSchema) }),
  TriggerInputSchema,
])

export const TriggerResultSchema = z.object({
  id: z.string(),
  status: z.enum(['stored', 'duplicate', 'filtered']),
  shouldReact: z.boolean().optional(),
})

export const PostTriggersResponseSchema = z.object({
  results: z.array(TriggerResultSchema),
})

export type PostTriggersResponse = z.infer<typeof PostTriggersResponseSchema>

export const CursorGetResponseSchema = z.object({
  cursor: z.unknown().nullable(),
})

export const CursorPutRequestSchema = z.object({
  cursor: z.unknown(),
})

export const OkResponseSchema = z.object({
  ok: z.literal(true),
})

export const OutboxClaimRequestSchema = z.object({
  source: z.string().min(1),
  limit: z.number().int().positive().max(100).default(10),
  thread: z.string().min(1).optional(),
})

export const OutboxOutcomeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('sent') }),
  z.object({ status: z.literal('retry'), error: z.string() }),
  z.object({ status: z.literal('gone'), reason: z.string() }),
])

export const ReasonSchema = z.object({
  code: z.string(),
  detail: z.string().optional(),
  ruleId: z.string().optional(),
  message: z.string().optional(),
})

const ReasonsSchema = z.array(ReasonSchema).optional()

export const DecisionOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('direct_reply'),
    text: z.string(),
    matchedRules: MatchedRulesSchema,
    reasons: ReasonsSchema,
  }),
  z.object({
    kind: z.literal('accept'),
    title: z.string(),
    scope: z.string(),
    slug: z.string().optional(),
    driver: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    acknowledgement: z.string().optional(),
    matchedRules: MatchedRulesSchema,
    reasons: ReasonsSchema,
  }),
  z.object({
    kind: z.enum(['stop', 'ignore', 'unavailable']),
    matchedRules: MatchedRulesSchema,
    reasons: ReasonsSchema,
  }),
])

export const ReplyRequestSchema = z.object({
  ticketId: z.string().optional(),
  channel: ChannelReferenceSchema,
  purpose: z.enum(['direct_reply', 'ack', 'attention', 'result', 'proactive']),
  text: z.string(),
  idempotencyKey: z.string().optional(),
})

export const WorkerTicketRequestSchema = z.object({
  title: z.string().min(1),
  scope: z.string().min(1),
  driver: z.string().optional(),
  model: z.string().optional(),
  reason: z.string().optional(),
})

export const WorkerReportSchema = z.object({
  state: z.enum(['progress', 'waiting', 'attention', 'ready', 'blocked', 'failed', 'dropped']),
  summary: z.string(),
  question: z.string().optional(),
  silent: z.boolean().optional(),
  notify: z.boolean().optional(),
  requestTicket: WorkerTicketRequestSchema.optional(),
  wakeAt: z.string().optional(),
  at: z.string(),
})

export const RpcRequestSchema = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('route'),
    triggerId: z.string().min(1),
    outcome: DecisionOutcomeSchema.optional(),
    attachTicketId: z.string().min(1).optional(),
    note: z.string().optional(),
  }),
  z.object({
    method: z.literal('reply'),
    request: ReplyRequestSchema,
  }),
  z.object({
    method: z.literal('ack'),
    ticketId: z.string().min(1),
    triggerId: z.string().min(1),
    text: z.string(),
  }),
  z.object({
    method: z.literal('report'),
    ticketId: z.string().min(1),
    report: WorkerReportSchema,
  }),
  z.object({
    method: z.literal('subscription'),
    action: z.enum(['unsubscribe', 'followForContext', 'markUnrelated', 'handback']),
    ticketId: z.string().optional(),
    threadKey: z.string().optional(),
    thread: ThreadReferenceSchema.optional(),
    triggerId: z.string().optional(),
    reason: z.string().optional(),
  }),
  z.object({
    method: z.literal('query'),
    target: z.enum([
      'tickets',
      'triggers',
      'decisions',
      'threads',
      'ticket',
      'sources',
      'policy',
      'outbox',
      'versions',
      'trace',
      'pluginPanels',
    ]),
    id: z.string().optional(),
    limit: z.number().int().positive().max(500).optional(),
    offset: z.number().int().nonnegative().optional(),
    ended: z.boolean().optional(),
    source: z.string().optional(),
    threadId: z.string().min(1).optional(),
    threadKey: z.string().optional(),
    channelKey: z.string().min(1).optional(),
    excludeWithdrawn: z.boolean().optional(),
  }),
  z.object({
    method: z.literal('configure'),
    target: z.enum(['policy', 'source', 'deleteSource']),
    policy: UnknownRecordSchema.optional(),
    replace: z.boolean().optional(),
    source: SourceRecordSchema.optional(),
    id: z.string().optional(),
    actor: z.string().optional(),
    reason: z.string().optional(),
    approved: z.boolean().optional(),
  }),
  z.object({
    method: z.literal('policyAction'),
    action: z.enum(['stopTicket', 'retryTicket', 'reevaluate', 'note', 'requestStatus']),
    ticketId: z.string().optional(),
    triggerId: z.string().optional(),
    actor: ActorReferenceSchema.optional(),
    reason: z.string().optional(),
    text: z.string().optional(),
  }),
  z.object({
    method: z.literal('goals'),
    action: z.enum(['create', 'list', 'get', 'updateStatus']),
    id: z.string().min(1).optional(),
    slug: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
    status: z.enum(['active', 'paused', 'achieved', 'cancelled']).optional(),
    channel: ChannelReferenceSchema.optional(),
    reason: z.string().optional(),
  }),
  z.object({
    method: z.literal('dispatch'),
    action: z.enum(['create', 'followup']),
    title: z.string().min(1).optional(),
    scope: z.string().min(1).optional(),
    slug: z.string().min(1).optional(),
    parentTicketId: z.string().min(1).optional(),
    goalId: z.string().min(1).optional(),
    ticketId: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
    driver: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    channel: ChannelReferenceSchema.optional(),
  }),
  z.object({
    method: z.literal('hookEvent'),
    event: UnknownRecordSchema,
  }),
  z.object({
    method: z.literal('daemonStatus'),
  }),
])

export type RpcRequest = z.infer<typeof RpcRequestSchema>

export const BusErrorPayloadSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    issues: z.unknown().optional(),
  }),
})
