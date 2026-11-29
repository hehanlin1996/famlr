import type { BusClient } from '../bus/client.ts'
import type { Goal, Ticket } from '../core/index.ts'
import type { PageResult, PolicyConfig, SourceRecord, TraceEntry, VersionEntry } from '../store/index.ts'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isWaitingForPerson, latestAssignment } from '../core/index.ts'
import { GoalStatusValue } from '../shared/constants.ts'
import { resolveHerdrSessionName } from '../shared/runtime.ts'
import { resolveHostBridge } from './host-bridge.ts'
import { ApiError, execCommand } from './http-utilities.ts'

export interface OverviewSnapshot {
  daemonStatus: Record<string, unknown>
  policy: VersionEntry<PolicyConfig> | null
  versions: {
    policy: VersionEntry<PolicyConfig>[]
    sources: VersionEntry<SourceRecord[]>[]
  }
  sources: SourceRecord[]
  tickets: Ticket[]
  goals: Goal[]
  inboxCount: number
}

export interface TicketDetailResponse {
  ticket: Ticket
  traces: TraceEntry[]
  terminal: string | null
  diff: string | null
  worktreePath: string | null
}

function isInboxTicket(ticket: Ticket): boolean {
  if (ticket.ended !== undefined) {
    return false
  }
  if (isWaitingForPerson(ticket)) {
    return true
  }
  const state = latestAssignment(ticket)?.report?.state
  return state !== undefined && ['attention', 'blocked', 'failed'].includes(state)
}

export async function buildOverview(client: BusClient): Promise<OverviewSnapshot> {
  const [daemonStatus, policy, versions, sourcesPage, ticketsPage, goalsPage] = await Promise.all([
    client.rpc<Record<string, unknown>>({ method: 'daemonStatus' }),
    client.rpc<VersionEntry<PolicyConfig> | null>({ method: 'query', target: 'policy' }),
    client.rpc<{ policy: VersionEntry<PolicyConfig>[], sources: VersionEntry<SourceRecord[]>[] }>({
      method: 'query',
      target: 'versions',
      limit: 20,
    }),
    client.rpc<{ items: SourceRecord[] }>({ method: 'query', target: 'sources' }),
    client.rpc<PageResult<Ticket>>({ method: 'query', target: 'tickets', limit: 200 }),
    client.listGoals(),
  ])

  const inboxTickets = ticketsPage.items.filter(ticket => isInboxTicket(ticket)).length
  const pausedGoals = goalsPage.items.filter(goal => goal.status === GoalStatusValue.Paused).length

  return {
    daemonStatus,
    policy,
    versions,
    sources: sourcesPage.items,
    tickets: ticketsPage.items,
    goals: goalsPage.items,
    inboxCount: inboxTickets + pausedGoals,
  }
}

export async function listTickets(client: BusClient): Promise<PageResult<Ticket>> {
  return client.rpc<PageResult<Ticket>>({ method: 'query', target: 'tickets', limit: 200 })
}

async function readHostTicketSnapshot(
  ticketId: string,
  famlrHome: string,
  hostSession?: string,
): Promise<string | null> {
  const targetName = `worker-${ticketId}`
  try {
    const bridge = resolveHostBridge(famlrHome)
    const listed = await bridge.listSessions(hostSession)
    const match = listed.available
      ? listed.sessions.find(session => session.agentName === targetName || session.title === targetName)
      : undefined
    const snapshot = match ? await bridge.captureSession(match.id, hostSession) : null
    if (snapshot !== null && snapshot.trim() !== '') {
      return snapshot
    }
    if (bridge.backend === 'herdr') {
      const session = resolveHerdrSessionName(hostSession)
      const result = await execCommand('herdr', ['--session', session, 'agent', 'read', targetName])
      if (result.exitCode === 0 && result.stdout.trim() !== '') {
        return result.stdout
      }
    }
    return null
  }
  catch {
    return null
  }
}

function resolveTicketWorktreePath(famlrHome: string, ticket: Ticket): string | null {
  const assignmentCwd = latestAssignment(ticket)?.cwd
  if (assignmentCwd !== undefined && assignmentCwd !== '' && fs.existsSync(assignmentCwd)) {
    return assignmentCwd
  }
  const workDirectory = path.join(famlrHome, 'work')
  if (!fs.existsSync(workDirectory)) {
    return null
  }
  try {
    const entries = fs.readdirSync(workDirectory, { withFileTypes: true })
    const match = entries.find(entry => entry.isDirectory() && entry.name.startsWith(`${ticket.id}-`))
    return match ? path.join(workDirectory, match.name) : null
  }
  catch {
    return null
  }
}

async function readWorktreeDiff(famlrHome: string, ticket: Ticket): Promise<{ diff: string | null, worktreePath: string | null }> {
  const worktreePath = resolveTicketWorktreePath(famlrHome, ticket)
  if (worktreePath === null) {
    return { diff: null, worktreePath: null }
  }
  const headDiff = await execCommand('git', ['-C', worktreePath, 'diff', 'HEAD'])
  if (headDiff.exitCode === 0 && headDiff.stdout.trim() !== '') {
    return { diff: headDiff.stdout, worktreePath }
  }
  const plainDiff = await execCommand('git', ['-C', worktreePath, 'diff'])
  if (plainDiff.exitCode === 0 && plainDiff.stdout.trim() !== '') {
    return { diff: plainDiff.stdout, worktreePath }
  }
  return { diff: null, worktreePath }
}

async function readTicketTraces(client: BusClient, ticketId: string): Promise<TraceEntry[]> {
  try {
    const report = await client.rpc<{ traces: TraceEntry[] }>({
      method: 'query',
      target: 'trace',
      id: ticketId,
      limit: 20,
    })
    return report.traces
  }
  catch {
    return []
  }
}

export async function getTicketDetail(
  context: { client: BusClient, famlrHome: string, hostSession?: string, herdrSession?: string },
  ticketId: string,
): Promise<TicketDetailResponse> {
  const { client, famlrHome, hostSession, herdrSession } = context
  const ticket = await client.rpc<Ticket>({ method: 'query', target: 'ticket', id: ticketId })
  const [terminal, worktree, traces] = await Promise.all([
    readHostTicketSnapshot(ticketId, famlrHome, hostSession ?? herdrSession),
    readWorktreeDiff(famlrHome, ticket),
    readTicketTraces(client, ticketId),
  ])
  return {
    ticket,
    traces,
    terminal,
    diff: worktree.diff,
    worktreePath: worktree.worktreePath,
  }
}

export async function stopTicket(
  client: BusClient,
  ticketId: string,
  reason?: string,
): Promise<unknown> {
  return client.rpc({
    method: 'policyAction',
    action: 'stopTicket',
    ticketId,
    actor: { source: 'local', id: 'web:owner' },
    reason,
  })
}

export async function retryTicket(client: BusClient, ticketId: string): Promise<unknown> {
  return client.rpc({
    method: 'policyAction',
    action: 'retryTicket',
    ticketId,
    actor: { source: 'local', id: 'web:owner' },
  })
}

export async function followupTicket(
  client: BusClient,
  ticketId: string,
  text: string,
): Promise<unknown> {
  const trimmed = text.trim()
  if (trimmed === '') {
    throw new ApiError(400, 'badRequest', 'text is required')
  }
  const ticket = await client.rpc<Ticket>({ method: 'query', target: 'ticket', id: ticketId })
  const channel = ticket.channels.at(0)
  if (channel) {
    const response = await client.submitTriggers([{
      id: `web-${randomUUID()}`,
      source: 'local',
      threads: [channel.thread],
      actor: { source: 'local', id: 'web:owner', name: 'Owner' },
      isOwner: true,
      strength: 'explicit',
      at: new Date().toISOString(),
      text: trimmed,
      channel,
      meta: { webTicketId: ticketId },
    }])
    return { ok: true, mode: 'trigger', results: response.results }
  }
  return client.rpc({
    method: 'policyAction',
    action: 'note',
    ticketId,
    text: trimmed,
  })
}
