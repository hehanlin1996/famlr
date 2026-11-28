export type Lang = 'zh-CN' | 'en'

export type ViewId = 'board' | 'inbox' | 'goals' | 'chat' | 'wiki' | 'control' | 'logs'
export type BoardLayout = 'kanban' | 'list'
export type SourceFilter = 'all' | 'feishu' | 'cron' | 'local'
export type GoalStatusFilter = 'all' | 'active' | 'paused'
export type LogTarget = 'daemon' | 'feishu' | 'cron'
export type BoardColumn = 'active' | 'attention' | 'waiting' | 'done'

export interface TicketReport {
  state?: string
  summary?: string
}

export interface TicketAssignment {
  driver?: string
  report?: TicketReport
}

export interface TicketInput {
  kind: string
  text?: string
}

export interface TicketChannel {
  source?: string
  thread?: {
    id?: string
  }
}

export interface Ticket {
  id: string
  title: string
  scope?: string
  goalId?: string
  channels?: TicketChannel[]
  mandate?: {
    source?: string
  }
  assignments?: TicketAssignment[]
  inputs?: TicketInput[]
  attention?: {
    question?: string
    answeredAt?: string
  }
  delivery?: unknown
  ended?: {
    reason: string
  }
}

export interface TraceEntry {
  at: string
  source: string
  textPreview: string
  decision?: {
    at: string
    kind: string
  }
}

export interface TicketDetail {
  ticket: Ticket
  traces?: TraceEntry[]
  terminal?: string
  diff?: string
}

export interface Goal {
  id: string
  slug: string
  title: string
  status: string
  wikiPath: string
  consecutiveFailures: number
}

export interface SourceInfo {
  id: string
  kind: string
  enabled: boolean
  schedule?: string
  config?: {
    goalId?: string
  }
}

export interface PolicyConfig {
  paused?: boolean
  maxWorkers?: number
  defaultExecutorDriver?: string
  acceptMode?: string
}

export interface PolicyVersion {
  revision: number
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
}

export const SRC_COLORS: Record<string, string> = {
  feishu: 'var(--cyan)',
  cron: 'var(--purple)',
  local: 'var(--terra)',
}

export function latestAssignment(ticket: Ticket): TicketAssignment | undefined {
  return Array.isArray(ticket.assignments) && ticket.assignments.length > 0
    ? ticket.assignments.at(-1)
    : undefined
}

export function isAttentionTicket(ticket: Ticket, reportState?: string): boolean {
  const hasOpenAttention = ticket.attention !== undefined && ticket.attention.answeredAt === undefined
  const isActionableReport = reportState !== undefined && ['attention', 'blocked', 'failed'].includes(reportState)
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
  if (reportState === 'waiting' || reportState === 'ready') {
    return 'waiting'
  }
  return 'active'
}

export function ticketSource(ticket: Ticket): string {
  return ticket.channels?.[0]?.source ?? ticket.mandate?.source ?? 'local'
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
  return latestAssignment(ticket)?.driver ?? overview.policy?.value?.defaultExecutorDriver ?? 'claude'
}
