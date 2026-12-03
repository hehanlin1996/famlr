import type { ChannelReference, EngineForExecutor, EngineForMain, OutboxPort, Ticket } from '../../core/index.ts'
import type { EffectsQueue, PolicyConfig, SqliteStore } from '../../store/index.ts'
import type { AgentDriver, DriverKind } from '../driver.ts'
import type { TerminalHost } from '../terminal-host.ts'
import { isLiveTicket, latestAssignment } from '../../core/index.ts'

export interface HookEvent {
  agentName: string
  event: string
  sessionId?: string
  at?: string
}

export interface SessionManagerOptions {
  engine: EngineForMain & EngineForExecutor
  store: SqliteStore
  effects: EffectsQueue
  outbox: OutboxPort
  host: TerminalHost
  drivers: Record<DriverKind, AgentDriver>
  wikiDir: string
  famlrHome?: string
  runtimeDir: string
  socketPath: string
  defaultCwd: string
  getPolicy: () => PolicyConfig
  now?: () => string
  blockedAlertChannel?: () => ChannelReference | undefined
  mcpCommand?: string
  mcpArgs?: string[]
  famlrBin?: string
  mainBusToken?: string
  executorBusToken?: string
  detectInstalledDrivers?: () => ReadonlySet<DriverKind>
  submitGraceMs?: number
  mcpReadyTimeoutMs?: number
  mcpReadyPollMs?: number
}

export interface ReportReplyFallback {
  idempotencyKey: string
  ticketId: string
  assignmentId?: string
  purpose: 'result' | 'attention'
  text: string
  reportedAt: string
}

export interface PendingDelivery {
  role: 'main' | 'executor'
  text: string
  evalId?: string
  triggerId?: string
  ticketId?: string
  assignmentId?: string
  inputIds?: string[]
  reportFallback?: ReportReplyFallback
}

export interface StartPayload {
  ticketId: string
  assignmentId: string
  resume?: boolean
}

export interface DeliverPayload {
  ticketId: string
  inputIds: string[]
}

export interface StopPayload {
  ticketId: string
  reason?: string
}

export function workerAgentName(ticketId: string): string {
  return `worker-${ticketId}`
}

export function ticketIdFromAgentName(agentName: string): string | undefined {
  return agentName.startsWith('worker-') ? agentName.slice('worker-'.length) : undefined
}

const CLOSEABLE_REPORT_STATES = new Set(['waiting', 'ready', 'blocked', 'failed', 'dropped'])

export function isIdleCloseableState(ticket: Ticket): boolean {
  if (!isLiveTicket(ticket)) {
    return true
  }
  const latest = latestAssignment(ticket)
  const reportState = latest?.report?.state
  return reportState !== undefined && CLOSEABLE_REPORT_STATES.has(reportState)
}
