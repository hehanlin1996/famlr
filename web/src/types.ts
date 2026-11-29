import type {
  WebGoalDto,
  WebPolicyVersionDto,
  WebSourceInfoDto,
  WebTicketAssignment,
  WebTicketChannel,
  WebTicketDetailDto,
  WebTicketDto,
  WebTicketInput,
  WebTicketReport,
  WebTraceEntryDto,
} from '../../src/shared/web-contract.ts'
import {
  BuiltinSourceId,
  DriverKindValue,
  TicketWorkerState,
} from '../../src/shared/constants.ts'

export type Lang = 'zh-CN' | 'en'

export type ViewId = 'board' | 'inbox' | 'goals' | 'chat' | 'terminals' | 'wiki' | 'control' | 'logs'
export type BoardLayout = 'kanban' | 'list'
export type GoalStatusFilter = 'all' | 'active' | 'paused'
export type BoardColumn = 'active' | 'attention' | 'waiting' | 'done'

export type TicketReport = WebTicketReport
export type TicketAssignment = WebTicketAssignment
export type TicketInput = WebTicketInput
export type TicketChannel = WebTicketChannel
export type Ticket = WebTicketDto
export type TraceEntry = WebTraceEntryDto
export type TicketDetail = WebTicketDetailDto
export type Goal = WebGoalDto
export type SourceInfo = WebSourceInfoDto & {
  schedule?: string
  config?: {
    goalId?: string
  }
}

export interface PolicyConfig {
  paused?: boolean
  maxWorkers?: number
  defaultMainDriver?: string
  defaultExecutorDriver?: string
  acceptMode?: string
}

export type PolicyVersion = WebPolicyVersionDto & {
  value?: PolicyConfig
}

export interface DaemonStatus {
  status?: string
  slots?: {
    active?: number
    used?: number
    max?: number
    limit?: number
  }
}

export interface OverviewData {
  daemonStatus: DaemonStatus | null
  policy: PolicyVersion | null
  versions: {
    policy: PolicyVersion[]
    sources: unknown[]
  }
  sources: SourceInfo[]
  tickets: Ticket[]
  goals: Goal[]
  inboxCount: number
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  at?: string
  kind?: string
  ticketId?: string
}

export const SRC_COLORS: Record<string, string> = {
  [BuiltinSourceId.Feishu]: 'var(--cyan)',
  [BuiltinSourceId.Cron]: 'var(--purple)',
  [BuiltinSourceId.Local]: 'var(--terra)',
  [BuiltinSourceId.Telemetry]: 'var(--amber)',
}

export function latestAssignment(ticket: Ticket): TicketAssignment | undefined {
  return Array.isArray(ticket.assignments) && ticket.assignments.length > 0
    ? ticket.assignments.at(-1)
    : undefined
}

export function isAttentionTicket(ticket: Ticket, reportState?: string): boolean {
  const hasOpenAttention = ticket.attention !== undefined && ticket.attention.answeredAt === undefined
  const isActionableReport = reportState !== undefined && [
    TicketWorkerState.Attention,
    TicketWorkerState.Blocked,
    TicketWorkerState.Failed,
  ].includes(reportState as typeof TicketWorkerState.Attention)
  return hasOpenAttention || ticket.delivery !== undefined || isActionableReport
}

export function ticketColumn(ticket: Ticket): BoardColumn {
  if (ticket.ended !== undefined) {
    return 'done'
  }
  const reportState = latestAssignment(ticket)?.report?.state
  if (isAttentionTicket(ticket, reportState)) {
    return 'attention'
  }
  if (reportState === TicketWorkerState.Waiting || reportState === TicketWorkerState.Ready) {
    return 'waiting'
  }
  return 'active'
}

export function ticketSource(ticket: Ticket): string {
  return ticket.channels?.[0]?.source ?? ticket.mandate?.source ?? BuiltinSourceId.Local
}

export function ticketOrigin(ticket: Ticket): string {
  const source = ticketSource(ticket)
  const threadId = ticket.channels?.[0]?.thread?.id ?? ''
  return threadId === '' ? source : `${source} · ${threadId}`
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value
}

function openAttentionQuestion(ticket: Ticket): string | undefined {
  if (ticket.attention?.answeredAt !== undefined) {
    return undefined
  }
  return nonEmpty(ticket.attention?.question)
}

export function ticketSummary(ticket: Ticket): string {
  return openAttentionQuestion(ticket)
    ?? nonEmpty(latestAssignment(ticket)?.report?.summary)
    ?? ticket.ended?.reason
    ?? nonEmpty(ticket.scope)
    ?? ticket.id
}

export function ticketDriver(ticket: Ticket, overview: OverviewData): string {
  return latestAssignment(ticket)?.driver ?? overview.policy?.value?.defaultExecutorDriver ?? DriverKindValue.Claude
}
