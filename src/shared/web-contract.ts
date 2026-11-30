import { z } from 'zod'

export const WebTicketReportSchema = z.object({
  state: z.string().optional(),
  summary: z.string().optional(),
})
export type WebTicketReport = z.infer<typeof WebTicketReportSchema>

export const WebTicketAssignmentSchema = z.object({
  driver: z.string().optional(),
  report: WebTicketReportSchema.optional(),
})
export type WebTicketAssignment = z.infer<typeof WebTicketAssignmentSchema>

export const WebTicketInputSchema = z.object({
  kind: z.string(),
  text: z.string().optional(),
})
export type WebTicketInput = z.infer<typeof WebTicketInputSchema>

export const WebTicketChannelSchema = z.object({
  source: z.string().optional(),
  thread: z.object({
    id: z.string().optional(),
  }).optional(),
})
export type WebTicketChannel = z.infer<typeof WebTicketChannelSchema>

export const WebTicketDtoSchema = z.object({
  id: z.string(),
  title: z.string(),
  scope: z.string().optional(),
  goalId: z.string().optional(),
  channels: z.array(WebTicketChannelSchema).optional(),
  mandate: z.object({
    source: z.string().optional(),
  }).optional(),
  assignments: z.array(WebTicketAssignmentSchema).optional(),
  inputs: z.array(WebTicketInputSchema).optional(),
  attention: z.object({
    question: z.string().optional(),
    answeredAt: z.string().optional(),
  }).optional(),
  delivery: z.unknown().optional(),
  ended: z.object({
    reason: z.string(),
  }).optional(),
})
export type WebTicketDto = z.infer<typeof WebTicketDtoSchema>

export const WebTraceTriggerSchema = z.object({
  id: z.string().optional(),
  source: z.string(),
  externalId: z.string().optional(),
  messageId: z.string().optional(),
  at: z.string(),
  human: z.boolean().optional(),
  text: z.string(),
  meta: z.record(z.string(), z.unknown()).optional(),
})
export type WebTraceTriggerDto = z.infer<typeof WebTraceTriggerSchema>

export const WebTraceDecisionSchema = z.object({
  id: z.string().optional(),
  evalId: z.string().optional(),
  at: z.string(),
  kind: z.string(),
  ticketId: z.string().optional(),
  replyText: z.string().optional(),
})
export type WebTraceDecisionDto = z.infer<typeof WebTraceDecisionSchema>

export const WebTraceEntrySchema = z.object({
  trigger: WebTraceTriggerSchema,
  evalId: z.string().optional(),
  decision: WebTraceDecisionSchema.optional(),
})
export type WebTraceEntryDto = z.infer<typeof WebTraceEntrySchema>

export const WebTicketDetailSchema = z.object({
  ticket: WebTicketDtoSchema,
  traces: z.array(WebTraceEntrySchema).optional(),
  terminal: z.string().nullable().optional(),
  diff: z.string().nullable().optional(),
  worktreePath: z.string().nullable().optional(),
})
export type WebTicketDetailDto = z.infer<typeof WebTicketDetailSchema>

export const WebGoalDtoSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  status: z.string(),
  wikiPath: z.string(),
  consecutiveFailures: z.number(),
})
export type WebGoalDto = z.infer<typeof WebGoalDtoSchema>

export const WebSourceInfoDtoSchema = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.string().optional(),
  mode: z.string().optional(),
  enabled: z.boolean(),
})
export type WebSourceInfoDto = z.infer<typeof WebSourceInfoDtoSchema>

export const WebPolicyVersionDtoSchema = z.object({
  revision: z.number(),
  at: z.string().optional(),
  actor: z.string().optional(),
  value: z.unknown().optional(),
})
export type WebPolicyVersionDto = z.infer<typeof WebPolicyVersionDtoSchema>

export interface WebOverviewPayloadDto {
  daemonStatus?: {
    status?: string
    policyRevision?: number
    sources?: number
    activeTickets?: number
    slots?: unknown
  }
  policy?: {
    revision?: number
    value?: Record<string, unknown>
  }
  versions?: {
    policy?: WebPolicyVersionDto[]
  }
  sources?: WebSourceInfoDto[]
  tickets?: WebTicketDto[]
  goals?: WebGoalDto[]
  inboxCount?: number
}

export interface PluginPanelCardItem {
  label: string
  value: string
  detail?: string
}

export type PluginPanelPayload
  = | { kind: 'cards', items: PluginPanelCardItem[] }
    | { kind: 'list', items: string[] }
    | { kind: 'markdown', content: string }

export interface PluginPanelDto {
  id: string
  pluginId: string
  title: string
  section?: string
  payload: PluginPanelPayload
}

export type HostBackendKind = 'herdr' | 'tmux' | 'pty' | 'acp' | 'jsonrpc'

export interface HostCapabilitiesDto {
  ansiStream: boolean
  interactiveInput: boolean
  structuredEvents: boolean
}

export interface HostSessionDto {
  id: string
  paneId: string
  backend?: HostBackendKind
  title?: string
  agentName?: string
  state?: string
  cwd?: string
  kind?: string
}

export type HerdrPaneSummaryDto = Omit<HostSessionDto, 'id'> & { id?: string }

export interface PaneDeltaSegmentDto {
  copyStart?: number
  copyLines?: number
  text?: string
}

// --- Shared Web API Request Schemas ---

const TEXT_REQUIRED_MESSAGE = 'text is required'

const OptionalTrimmedStringSchema = z
  .string()
  .optional()
  .transform(value => (value !== undefined && value.trim() !== '' ? value.trim() : undefined))

export const WebGoalCreateRequestSchema = z.object({
  title: z.string().trim().min(1, 'title is required'),
  slug: OptionalTrimmedStringSchema,
  id: OptionalTrimmedStringSchema,
})

export const WebGoalStatusUpdateSchema = z.object({
  status: z.enum(['active', 'paused', 'achieved', 'cancelled'], {
    error: 'status must be active, paused, achieved, or cancelled',
  }),
  reason: OptionalTrimmedStringSchema,
})

export const WebPolicyRollbackRequestSchema = z.object({
  revision: z.number().int().positive('revision must be a positive integer'),
})

export const WebSourceToggleRequestSchema = z.object({
  enabled: z.boolean().optional(),
})

export const WebChatSendRequestSchema = z.object({
  text: z.string().trim().min(1, TEXT_REQUIRED_MESSAGE),
  thread: OptionalTrimmedStringSchema,
  wait: z.boolean().optional(),
  waitTimeoutMs: z.number().nonnegative().optional(),
})

export const WebTicketStopRequestSchema = z.object({
  reason: OptionalTrimmedStringSchema,
})

export const WebTicketFollowupRequestSchema = z.object({
  text: z.string().trim().min(1, TEXT_REQUIRED_MESSAGE),
})

export const WebWikiWriteRequestSchema = z.object({
  path: z.string().optional(),
  content: z.string({ error: 'content must be a string' }),
})

export const WebHostInputRequestSchema = z.object({
  text: z.string().optional(),
  keys: z.array(z.string()).optional(),
})
