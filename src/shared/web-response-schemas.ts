import type {
  HostBackendKind,
  HostCapabilitiesDto,
  HostSessionDto,
  PaneDeltaSegmentDto,
  PluginPanelDto,
  WebGoalDto,
  WebOverviewPayloadDto,
} from './web-dto-schemas.ts'
import { z } from 'zod'
import {
  WebGoalDtoSchema,
  WebPolicyVersionDtoSchema,
  WebSourceInfoDtoSchema,
  WebTicketDtoSchema,
} from './web-dto-schemas.ts'

export const HostBackendKindSchema: z.ZodType<HostBackendKind> = z.enum(['herdr', 'tmux', 'pty', 'acp', 'jsonrpc'])

export const HostCapabilitiesDtoSchema: z.ZodType<HostCapabilitiesDto> = z.object({
  ansiStream: z.boolean(),
  interactiveInput: z.boolean(),
  structuredEvents: z.boolean(),
})

export const HostSessionDtoSchema: z.ZodType<HostSessionDto> = z.looseObject({
  id: z.string().optional(),
  paneId: z.string(),
  backend: HostBackendKindSchema.optional(),
  title: z.string().optional(),
  agentName: z.string().optional(),
  state: z.string().optional(),
  cwd: z.string().optional(),
  kind: z.string().optional(),
})

export const PaneDeltaSegmentSchema: z.ZodType<PaneDeltaSegmentDto> = z.looseObject({
  copyStart: z.number().optional(),
  copyLines: z.number().optional(),
  text: z.string().optional(),
})

export const WebTerminalSnapshotEventSchema = z.looseObject({
  sessionId: z.string().optional(),
  text: z.string().optional(),
})

export const WebTerminalDeltaEventSchema = z.looseObject({
  sessionId: z.string().optional(),
  segments: z.array(PaneDeltaSegmentSchema).optional(),
})

export const PluginPanelCardItemSchema = z.object({
  label: z.string(),
  value: z.string(),
  detail: z.string().optional(),
})

const PluginCardsPayloadSchema = z.object({
  kind: z.literal('cards'),
  items: z.array(PluginPanelCardItemSchema),
})

const PluginListPayloadSchema = z.object({
  kind: z.literal('list'),
  items: z.array(z.string()),
})

const PluginMarkdownPayloadSchema = z.object({
  kind: z.literal('markdown'),
  content: z.string(),
})

export const PluginPanelPayloadSchema = z.discriminatedUnion('kind', [
  PluginCardsPayloadSchema,
  PluginListPayloadSchema,
  PluginMarkdownPayloadSchema,
])

export const PluginPanelDtoSchema: z.ZodType<PluginPanelDto> = z.object({
  id: z.string(),
  pluginId: z.string(),
  title: z.string(),
  section: z.string().optional(),
  payload: PluginPanelPayloadSchema,
})

const OverviewVersionsSchema = z.object({
  policy: z.array(WebPolicyVersionDtoSchema),
  sources: z.array(z.unknown()),
})

const DaemonStatusMapSchema = z.record(z.string(), z.unknown()).nullable()

export const WebOverviewPayloadSchema: z.ZodType<WebOverviewPayloadDto> = z.object({
  daemonStatus: DaemonStatusMapSchema,
  policy: WebPolicyVersionDtoSchema.nullable(),
  versions: OverviewVersionsSchema,
  sources: z.array(WebSourceInfoDtoSchema),
  tickets: z.array(WebTicketDtoSchema),
  goals: z.array(WebGoalDtoSchema),
  inboxCount: z.number(),
})

export const WebPluginPanelsResponseSchema = z.object({
  panels: z.array(PluginPanelDtoSchema),
})

export const WebHostSessionsResponseSchema = z.looseObject({
  available: z.boolean().optional(),
  backend: HostBackendKindSchema.optional(),
  capabilities: HostCapabilitiesDtoSchema.optional(),
  allowTerminalInput: z.boolean().optional(),
  sessions: z.array(HostSessionDtoSchema).optional(),
  panes: z.array(HostSessionDtoSchema).optional(),
})

export const WebOkResponseSchema = z.looseObject({
  ok: z.literal(true),
})

export const WebTicketsPageResponseSchema = z.object({
  items: z.array(WebTicketDtoSchema),
  total: z.number(),
})

export const WebTicketActionResponseSchema = z.record(z.string(), z.unknown())

export const WebGoalsListResponseSchema = z.object({
  items: z.array(WebGoalDtoSchema),
})

export interface WebGoalCascadeDto {
  goal: WebGoalDto
  disabledCronJobs: string[]
  disabledSources: string[]
  stoppedTicketIds: string[]
}

export const WebGoalCascadeResponseSchema: z.ZodType<WebGoalCascadeDto> = z.looseObject({
  goal: WebGoalDtoSchema,
  disabledCronJobs: z.array(z.string()),
  disabledSources: z.array(z.string()),
  stoppedTicketIds: z.array(z.string()),
})

export const WebPolicyGetResponseSchema = z.object({
  current: WebPolicyVersionDtoSchema.nullable(),
  history: z.array(WebPolicyVersionDtoSchema),
})

export const WebSourcesListResponseSchema = z.object({
  items: z.array(WebSourceInfoDtoSchema),
})

export const WebSourceToggleResponseSchema = z.object({
  ok: z.literal(true),
  source: WebSourceInfoDtoSchema,
})

export const WebWikiListResponseSchema = z.object({
  files: z.array(z.string()),
})

export const WebWikiFileReadResponseSchema = z.looseObject({
  path: z.string().optional(),
  content: z.string(),
})

export const WebWikiWriteResponseSchema = z.object({
  ok: z.literal(true),
  path: z.string(),
  committed: z.boolean(),
})

export const WebLogsReadResponseSchema = z.looseObject({
  target: z.string().optional(),
  path: z.string().optional(),
  lines: z.number().optional(),
  content: z.string(),
})

export const WebChatMessageDtoSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  at: z.string().optional(),
  kind: z.string().optional(),
  ticketId: z.string().optional(),
})

export const WebChatMessagesResponseSchema = z.looseObject({
  thread: z.string().optional(),
  messages: z.array(WebChatMessageDtoSchema),
})

export const WebChatSendResponseSchema = z.looseObject({
  triggerId: z.string(),
  thread: z.string(),
  replies: z.array(z.string()),
})
