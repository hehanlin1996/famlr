import { z } from 'zod'

export interface WebTicketReport {
  state?: string
  summary?: string
}

export interface WebTicketAssignment {
  driver?: string
  cwd?: string
  report?: WebTicketReport
}

export interface WebTicketInput {
  kind: string
  text?: string
}

export interface WebTicketChannel {
  source?: string
  thread?: {
    id?: string
  }
}

export interface WebTicketDto {
  id: string
  title: string
  scope?: string
  goalId?: string
  channels?: WebTicketChannel[]
  mandate?: {
    source?: string
  }
  assignments?: WebTicketAssignment[]
  inputs?: WebTicketInput[]
  attention?: {
    question?: string
    answeredAt?: string
  }
  delivery?: unknown
  ended?: {
    reason: string
  }
}

export interface WebTraceTriggerDto {
  id?: string
  source: string
  externalId?: string
  messageId?: string
  at: string
  human?: boolean
  text: string
  meta?: Record<string, unknown>
}

export interface WebTraceDecisionDto {
  id?: string
  evalId?: string
  at: string
  kind: string
  ticketId?: string
  replyText?: string
}

export interface WebTraceEntryDto {
  trigger: WebTraceTriggerDto
  evalId?: string
  decision?: WebTraceDecisionDto
}

export interface WebTicketDetailDto {
  ticket: WebTicketDto
  traces?: WebTraceEntryDto[]
  terminal?: string | null
  diff?: string | null
  worktreePath?: string | null
}

export interface WebGoalDto {
  id: string
  slug: string
  title: string
  status: string
  wikiPath: string
  consecutiveFailures: number
}

export interface WebSourceInfoDto {
  id: string
  title: string
  kind?: string
  mode?: string
  schedule?: string
  enabled: boolean
  config?: Record<string, unknown>
}

export interface WebPolicyVersionDto {
  revision: number
  origin?: string
  createdAt?: string
  at?: string
  actor?: string
  value?: unknown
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
  id?: string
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

export interface WebOverviewPayloadDto {
  daemonStatus: Record<string, unknown> | null
  policy: WebPolicyVersionDto | null
  versions: {
    policy: WebPolicyVersionDto[]
    sources: unknown[]
  }
  sources: WebSourceInfoDto[]
  tickets: WebTicketDto[]
  goals: WebGoalDto[]
  inboxCount: number
}

export const WebTicketReportSchema: z.ZodType<WebTicketReport> = z.looseObject({
  state: z.string().optional(),
  summary: z.string().optional(),
})

export const WebTicketAssignmentSchema: z.ZodType<WebTicketAssignment> = z.looseObject({
  driver: z.string().optional(),
  cwd: z.string().optional(),
  report: WebTicketReportSchema.optional(),
})

export const WebTicketInputSchema: z.ZodType<WebTicketInput> = z.looseObject({
  kind: z.string(),
  text: z.string().optional(),
})

const WebChannelThreadSchema = z.looseObject({
  id: z.string().optional(),
})

export const WebTicketChannelSchema: z.ZodType<WebTicketChannel> = z.looseObject({
  source: z.string().optional(),
  thread: WebChannelThreadSchema.optional(),
})

const WebTicketMandateSchema = z.looseObject({
  source: z.string().optional(),
})

const WebTicketAttentionSchema = z.looseObject({
  question: z.string().optional(),
  answeredAt: z.string().optional(),
})

const WebTicketEndedSchema = z.looseObject({
  reason: z.string(),
})

export const WebTicketDtoSchema: z.ZodType<WebTicketDto> = z.looseObject({
  id: z.string(),
  title: z.string(),
  scope: z.string().optional(),
  goalId: z.string().optional(),
  channels: z.array(WebTicketChannelSchema).optional(),
  mandate: WebTicketMandateSchema.optional(),
  assignments: z.array(WebTicketAssignmentSchema).optional(),
  inputs: z.array(WebTicketInputSchema).optional(),
  attention: WebTicketAttentionSchema.optional(),
  delivery: z.unknown().optional(),
  ended: WebTicketEndedSchema.optional(),
})

export const WebTraceTriggerSchema: z.ZodType<WebTraceTriggerDto> = z.looseObject({
  id: z.string().optional(),
  source: z.string(),
  externalId: z.string().optional(),
  messageId: z.string().optional(),
  at: z.string(),
  human: z.boolean().optional(),
  text: z.string(),
  meta: z.record(z.string(), z.unknown()).optional(),
})

export const WebTraceDecisionSchema: z.ZodType<WebTraceDecisionDto> = z.looseObject({
  id: z.string().optional(),
  evalId: z.string().optional(),
  at: z.string(),
  kind: z.string(),
  ticketId: z.string().optional(),
  replyText: z.string().optional(),
})

export const WebTraceEntrySchema: z.ZodType<WebTraceEntryDto> = z.looseObject({
  trigger: WebTraceTriggerSchema,
  evalId: z.string().optional(),
  decision: WebTraceDecisionSchema.optional(),
})

export const WebTicketDetailSchema: z.ZodType<WebTicketDetailDto> = z.object({
  ticket: WebTicketDtoSchema,
  traces: z.array(WebTraceEntrySchema).optional(),
  terminal: z.string().nullable().optional(),
  diff: z.string().nullable().optional(),
  worktreePath: z.string().nullable().optional(),
})

export const WebGoalDtoSchema: z.ZodType<WebGoalDto> = z.looseObject({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  status: z.string(),
  wikiPath: z.string(),
  consecutiveFailures: z.number(),
})

export const WebSourceInfoDtoSchema: z.ZodType<WebSourceInfoDto> = z.looseObject({
  id: z.string(),
  title: z.string(),
  kind: z.string().optional(),
  mode: z.string().optional(),
  schedule: z.string().optional(),
  enabled: z.boolean(),
  config: z.record(z.string(), z.unknown()).optional(),
})

export const WebPolicyVersionDtoSchema: z.ZodType<WebPolicyVersionDto> = z.looseObject({
  revision: z.number(),
  origin: z.string().optional(),
  createdAt: z.string().optional(),
  at: z.string().optional(),
  actor: z.string().optional(),
  value: z.unknown().optional(),
})
