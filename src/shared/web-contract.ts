export interface WebTicketReport {
  state?: string
  summary?: string
}

export interface WebTicketAssignment {
  driver?: string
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

export interface WebTraceEntryDto {
  at: string
  source: string
  textPreview: string
  decision?: {
    at: string
    kind: string
  }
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
  enabled: boolean
}

export interface WebPolicyVersionDto {
  revision: number
  at?: string
  actor?: string
  value?: unknown
}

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
