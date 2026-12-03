import { z } from 'zod'
import { SourceRecordSchema } from '../store/index.ts'

export const UnknownRecordSchema = z.record(z.string(), z.unknown())
const NonEmptyStringSchema = z.string().min(1)
const ContextPageLimitSchema = z.number().int().min(1).max(100)
const MatchedRulesSchema = z.array(z.string()).optional()

export const TicketDeliveryModeSchema = z.enum(['engine_auto', 'main_review'])
export const HandbackScopeRelationSchema = z.enum(['handback_to_main', 'ignore_unrelated'])
export const WikiCategorySchema = z.enum(['projects', 'people', 'topics', 'goals', 'memory'])

export const OutboundAttachmentSchema = z.object({
  path: NonEmptyStringSchema,
  kind: z.enum(['image', 'file']).optional(),
  name: NonEmptyStringSchema.optional(),
})

export const ActorReferenceSchema = z.object({
  source: NonEmptyStringSchema,
  id: NonEmptyStringSchema,
  name: z.string().optional(),
})

export const ThreadReferenceSchema = z.object({
  source: NonEmptyStringSchema,
  id: NonEmptyStringSchema,
})

export const ChannelReferenceSchema = z.object({
  source: NonEmptyStringSchema,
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
  id: NonEmptyStringSchema.optional(),
  source: NonEmptyStringSchema,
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
  source: NonEmptyStringSchema,
  limit: z.number().int().positive().max(100).default(10),
  thread: NonEmptyStringSchema.optional(),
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

const DirectReplyDecisionBranchSchema = z.object({
  kind: z.literal('direct_reply'),
  text: z.string(),
  matchedRules: MatchedRulesSchema,
  reasons: ReasonsSchema,
})

const AcceptDecisionBranchSchema = z.object({
  kind: z.literal('accept'),
  title: z.string(),
  scope: z.string(),
  slug: z.string().optional(),
  driver: NonEmptyStringSchema.optional(),
  model: NonEmptyStringSchema.optional(),
  repo: NonEmptyStringSchema.optional(),
  deliveryMode: TicketDeliveryModeSchema.optional(),
  silentWhenReady: z.boolean().optional(),
  acknowledgement: z.string().optional(),
  matchedRules: MatchedRulesSchema,
  reasons: ReasonsSchema,
})

export const DecisionOutcomeSchema = z.discriminatedUnion('kind', [
  DirectReplyDecisionBranchSchema,
  AcceptDecisionBranchSchema,
  z.object({
    kind: z.literal('stop'),
    matchedRules: MatchedRulesSchema,
    reasons: ReasonsSchema,
  }),
  z.object({
    kind: z.literal('ignore'),
    matchedRules: MatchedRulesSchema,
    reasons: ReasonsSchema,
  }),
  z.object({
    kind: z.literal('unavailable'),
    matchedRules: MatchedRulesSchema,
    reasons: ReasonsSchema,
  }),
])

export const CandidateDecisionSchema = z.discriminatedUnion('kind', [
  DirectReplyDecisionBranchSchema,
  AcceptDecisionBranchSchema.extend({
    title: NonEmptyStringSchema,
    scope: NonEmptyStringSchema,
  }),
  z.object({
    kind: z.literal('attach'),
    ticketId: NonEmptyStringSchema,
    note: z.string().optional(),
  }),
  z.object({
    kind: z.literal('ignore'),
    matchedRules: MatchedRulesSchema,
    reasons: ReasonsSchema,
  }),
  z.object({
    kind: z.literal('stop'),
    matchedRules: MatchedRulesSchema,
    reasons: ReasonsSchema,
  }),
  z.object({
    kind: z.literal('unavailable'),
    matchedRules: MatchedRulesSchema,
    reasons: ReasonsSchema,
  }),
])

export const ReplyRequestSchema = z.object({
  ticketId: z.string().optional(),
  assignmentId: NonEmptyStringSchema.optional(),
  channel: ChannelReferenceSchema,
  purpose: z.enum(['direct_reply', 'ack', 'attention', 'result', 'proactive']),
  text: z.string(),
  attachments: z.array(OutboundAttachmentSchema).optional(),
  card: UnknownRecordSchema.optional(),
  idempotencyKey: z.string().optional(),
})

export const WorkerTicketRequestSchema = z.object({
  title: NonEmptyStringSchema,
  scope: NonEmptyStringSchema,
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
  attachments: z.array(OutboundAttachmentSchema).optional(),
  card: UnknownRecordSchema.optional(),
  requestTicket: WorkerTicketRequestSchema.optional(),
  wakeAt: z.string().optional(),
  at: z.string(),
})

const MessageIdsListSchema = z.array(NonEmptyStringSchema).min(1)

export const FetchContextRequestSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('messages'),
    source: NonEmptyStringSchema.optional(),
    messageIds: MessageIdsListSchema,
  }),
  z.object({
    kind: z.literal('thread'),
    source: NonEmptyStringSchema.optional(),
    threadId: NonEmptyStringSchema,
    limit: ContextPageLimitSchema.optional(),
  }),
  z.object({
    kind: z.literal('chatHistory'),
    source: NonEmptyStringSchema.optional(),
    chatId: NonEmptyStringSchema,
    limit: ContextPageLimitSchema.optional(),
  }),
  z.object({
    kind: z.literal('downloadAttachment'),
    source: NonEmptyStringSchema.optional(),
    messageId: NonEmptyStringSchema,
    fileKey: NonEmptyStringSchema,
    resourceType: z.enum(['image', 'file']).optional(),
    fileName: NonEmptyStringSchema.optional(),
  }),
])

export type FetchContextRequest = z.infer<typeof FetchContextRequestSchema>

export const RpcRequestSchema = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('decideCandidate'),
    evalId: NonEmptyStringSchema,
    triggerId: NonEmptyStringSchema,
    decision: CandidateDecisionSchema,
  }),
  z.object({
    method: z.literal('route'),
    triggerId: NonEmptyStringSchema,
    outcome: DecisionOutcomeSchema.optional(),
    attachTicketId: NonEmptyStringSchema.optional(),
    note: z.string().optional(),
  }),
  z.object({
    method: z.literal('reply'),
    request: ReplyRequestSchema,
  }),
  z.object({
    method: z.literal('ack'),
    ticketId: NonEmptyStringSchema,
    triggerId: NonEmptyStringSchema,
    text: z.string(),
  }),
  z.object({
    method: z.literal('report'),
    ticketId: NonEmptyStringSchema,
    report: WorkerReportSchema,
  }),
  z.object({
    method: z.literal('handback'),
    ticketId: NonEmptyStringSchema,
    inputId: NonEmptyStringSchema,
    reason: NonEmptyStringSchema,
    scopeRelation: HandbackScopeRelationSchema.optional(),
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
    compact: z.boolean().optional(),
    source: z.string().optional(),
    threadId: NonEmptyStringSchema.optional(),
    threadKey: z.string().optional(),
    channelKey: NonEmptyStringSchema.optional(),
    excludeWithdrawn: z.boolean().optional(),
  }),
  z.object({
    method: z.literal('configure'),
    target: z.enum(['policy', 'source', 'patchSourceConfig', 'deleteSource', 'confirmApproval']),
    policy: UnknownRecordSchema.optional(),
    replace: z.boolean().optional(),
    source: SourceRecordSchema.optional(),
    id: z.string().optional(),
    configPatch: UnknownRecordSchema.optional(),
    title: z.string().optional(),
    enabled: z.boolean().optional(),
    mode: z.enum(['auto', 'observe']).optional(),
    modeOverride: z.enum(['off', 'observe', 'auto']).optional(),
    schedule: z.string().optional(),
    actor: z.string().optional(),
    reason: z.string().optional(),
    approved: z.boolean().optional(),
    approvalId: NonEmptyStringSchema.optional(),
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
    id: NonEmptyStringSchema.optional(),
    slug: NonEmptyStringSchema.optional(),
    title: NonEmptyStringSchema.optional(),
    status: z.enum(['active', 'paused', 'achieved', 'cancelled']).optional(),
    channel: ChannelReferenceSchema.optional(),
    reason: z.string().optional(),
  }),
  z.object({
    method: z.literal('dispatch'),
    action: z.enum(['create', 'followup']),
    title: NonEmptyStringSchema.optional(),
    scope: NonEmptyStringSchema.optional(),
    slug: NonEmptyStringSchema.optional(),
    parentTicketId: NonEmptyStringSchema.optional(),
    goalId: NonEmptyStringSchema.optional(),
    ticketId: NonEmptyStringSchema.optional(),
    text: NonEmptyStringSchema.optional(),
    driver: NonEmptyStringSchema.optional(),
    model: NonEmptyStringSchema.optional(),
    repo: NonEmptyStringSchema.optional(),
    deliveryMode: TicketDeliveryModeSchema.optional(),
    silentWhenReady: z.boolean().optional(),
    channel: ChannelReferenceSchema.optional(),
  }),
  z.object({
    method: z.literal('wikiSave'),
    category: WikiCategorySchema,
    slug: NonEmptyStringSchema,
    content: NonEmptyStringSchema,
    commitMessage: NonEmptyStringSchema.optional(),
  }),
  z.object({
    method: z.literal('fetchContext'),
    request: FetchContextRequestSchema,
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
