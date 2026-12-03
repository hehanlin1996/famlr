import { z } from 'zod'
import {
  CandidateDecisionSchema,
  ChannelRefSchema as ChannelReferenceSchema,
  HandbackScopeRelationSchema,
  OutboundAttachmentSchema,
  TicketDeliveryModeSchema,
  UnknownRecordSchema,
  WikiCategorySchema,
  WorkerTicketRequestSchema,
} from '../bus/protocol.ts'

export { FetchContextRequestSchema as ContextArgumentsSchema } from '../bus/protocol.ts'

const QueryLimitSchema = z.number().int().min(1).max(500)
const QueryOffsetSchema = z.number().int().nonnegative()
const NonEmptyIdSchema = z.string().min(1)

export const DecideCandidateArgumentsSchema = z.object({
  evalId: NonEmptyIdSchema,
  triggerId: NonEmptyIdSchema,
  decision: CandidateDecisionSchema,
})

export const DispatchTicketArgumentsSchema = z.object({
  title: NonEmptyIdSchema,
  scope: NonEmptyIdSchema,
  parentTicketId: NonEmptyIdSchema.optional(),
  goalId: NonEmptyIdSchema.optional(),
  slug: NonEmptyIdSchema.optional(),
  driver: NonEmptyIdSchema.optional(),
  model: NonEmptyIdSchema.optional(),
  repo: NonEmptyIdSchema.optional(),
  deliveryMode: TicketDeliveryModeSchema.optional(),
  silentWhenReady: z.boolean().optional(),
  channel: ChannelReferenceSchema.optional(),
})

export const FollowupTicketArgumentsSchema = z.object({
  ticketId: NonEmptyIdSchema,
  text: NonEmptyIdSchema,
  driver: NonEmptyIdSchema.optional(),
  model: NonEmptyIdSchema.optional(),
})

export const ReplyArgumentsSchema = z.object({
  purpose: z.enum(['attention', 'result', 'proactive']),
  text: z.string(),
  ticketId: NonEmptyIdSchema.optional(),
  channel: ChannelReferenceSchema.optional(),
  attachments: z.array(OutboundAttachmentSchema).optional(),
  card: UnknownRecordSchema.optional(),
  idempotencyKey: NonEmptyIdSchema.optional(),
})

export const QueryArgumentsSchema = z.discriminatedUnion('target', [
  z.object({
    target: z.literal('ticket'),
    id: NonEmptyIdSchema,
  }),
  z.object({
    target: z.literal('tickets'),
    limit: QueryLimitSchema.optional(),
    offset: QueryOffsetSchema.optional(),
    ended: z.boolean().optional(),
    compact: z.boolean().optional(),
  }),
  z.object({
    target: z.literal('triggers'),
    limit: QueryLimitSchema.optional(),
    offset: QueryOffsetSchema.optional(),
    source: NonEmptyIdSchema.optional(),
    threadId: NonEmptyIdSchema.optional(),
  }),
  z.object({
    target: z.literal('decisions'),
    limit: QueryLimitSchema.optional(),
    offset: QueryOffsetSchema.optional(),
    threadKey: NonEmptyIdSchema.optional(),
  }),
  z.object({
    target: z.literal('threads'),
    limit: QueryLimitSchema.optional(),
    offset: QueryOffsetSchema.optional(),
  }),
  z.object({
    target: z.literal('sources'),
  }),
  z.object({
    target: z.literal('policy'),
  }),
  z.object({
    target: z.literal('outbox'),
    source: NonEmptyIdSchema.optional(),
    channelKey: NonEmptyIdSchema.optional(),
    excludeWithdrawn: z.boolean().optional(),
    limit: QueryLimitSchema.optional(),
    offset: QueryOffsetSchema.optional(),
  }),
  z.object({
    target: z.literal('versions'),
    limit: QueryLimitSchema.optional(),
  }),
  z.object({
    target: z.literal('trace'),
    id: NonEmptyIdSchema.optional(),
    limit: QueryLimitSchema.optional(),
  }),
])

export const SourceInputSchema = z.object({
  id: z.string().min(1).regex(/^[\w-]+$/, 'Source id must match ^[a-zA-Z0-9_-]+$'),
  title: z.string().optional(),
  kind: NonEmptyIdSchema,
  command: z.string().optional(),
  cwd: z.string().optional(),
  schedule: z.string().optional(),
  mode: z.enum(['auto', 'observe']).optional(),
  modeOverride: z.enum(['off', 'observe', 'auto']).optional(),
  config: UnknownRecordSchema.optional(),
  enabled: z.boolean().optional(),
})

export const ConfigureArgumentsSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('patchPolicy'),
    policy: UnknownRecordSchema,
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('upsertSource'),
    source: SourceInputSchema,
    approvalId: NonEmptyIdSchema.optional(),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('patchSourceConfig'),
    sourceId: NonEmptyIdSchema,
    configPatch: UnknownRecordSchema,
    title: z.string().optional(),
    enabled: z.boolean().optional(),
    mode: z.enum(['auto', 'observe']).optional(),
    modeOverride: z.enum(['off', 'observe', 'auto']).optional(),
    schedule: z.string().optional(),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('deleteSource'),
    sourceId: NonEmptyIdSchema,
    approvalId: NonEmptyIdSchema.optional(),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('unsubscribeThread'),
    threadKey: NonEmptyIdSchema,
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('confirmApproval'),
    approvalId: NonEmptyIdSchema,
    reason: z.string().optional(),
  }),
])

export const GoalArgumentsSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('create'),
    title: NonEmptyIdSchema,
    slug: NonEmptyIdSchema.optional(),
    id: NonEmptyIdSchema.optional(),
    channel: ChannelReferenceSchema.optional(),
  }),
  z.object({
    action: z.literal('list'),
    status: z.enum(['active', 'paused', 'achieved', 'cancelled']).optional(),
  }),
  z.object({
    action: z.literal('get'),
    id: NonEmptyIdSchema,
  }),
  z.object({
    action: z.literal('pause'),
    id: NonEmptyIdSchema,
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('resume'),
    id: NonEmptyIdSchema,
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('achieve'),
    id: NonEmptyIdSchema,
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('cancel'),
    id: NonEmptyIdSchema,
    reason: z.string().optional(),
  }),
])

export const CompleteArgumentsSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('ready'),
    summary: NonEmptyIdSchema,
    attachments: z.array(OutboundAttachmentSchema).optional(),
    card: UnknownRecordSchema.optional(),
    requestTicket: WorkerTicketRequestSchema.optional(),
    ticketId: NonEmptyIdSchema.optional(),
  }),
  z.object({
    outcome: z.literal('attention'),
    question: NonEmptyIdSchema,
    summary: z.string().optional(),
    attachments: z.array(OutboundAttachmentSchema).optional(),
    card: UnknownRecordSchema.optional(),
    requestTicket: WorkerTicketRequestSchema.optional(),
    ticketId: NonEmptyIdSchema.optional(),
  }),
  z.object({
    outcome: z.literal('blocked'),
    summary: NonEmptyIdSchema,
    requestTicket: WorkerTicketRequestSchema.optional(),
    ticketId: NonEmptyIdSchema.optional(),
  }),
  z.object({
    outcome: z.literal('failed'),
    summary: NonEmptyIdSchema,
    requestTicket: WorkerTicketRequestSchema.optional(),
    ticketId: NonEmptyIdSchema.optional(),
  }),
  z.object({
    outcome: z.literal('dropped'),
    summary: NonEmptyIdSchema,
    requestTicket: WorkerTicketRequestSchema.optional(),
    ticketId: NonEmptyIdSchema.optional(),
  }),
])

export const ProgressArgumentsSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('milestone'),
    summary: NonEmptyIdSchema,
    notifyUser: z.boolean().optional(),
    requestTicket: WorkerTicketRequestSchema.optional(),
    ticketId: NonEmptyIdSchema.optional(),
  }),
  z.object({
    mode: z.literal('sleep'),
    summary: NonEmptyIdSchema,
    wakeInSec: z.number().int().min(1).max(604_800).describe('Seconds until Famlr wakes this worker up again (1..604800).'),
    notifyUser: z.boolean().optional(),
    requestTicket: WorkerTicketRequestSchema.optional(),
    ticketId: NonEmptyIdSchema.optional(),
  }),
])

export const HandbackArgumentsSchema = z.object({
  inputId: NonEmptyIdSchema,
  reason: NonEmptyIdSchema,
  scopeRelation: HandbackScopeRelationSchema.optional(),
  ticketId: NonEmptyIdSchema.optional(),
})

export const WikiSaveArgumentsSchema = z.object({
  category: WikiCategorySchema,
  slug: NonEmptyIdSchema,
  content: NonEmptyIdSchema,
  commitMessage: NonEmptyIdSchema.optional(),
})
