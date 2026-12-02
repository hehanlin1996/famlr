import type { Ticket } from '../../core/index.ts'
import type { AgentPaneState } from '../terminal-host.ts'
import type { PaneLifecycle } from './pane-lifecycle.ts'
import type { PendingDelivery, ReportReplyFallback, SessionManagerOptions } from './types.ts'
import type { WorkerSlots } from './worker-slots.ts'
import { key, latestAssignment, logStderr, runningAssignment } from '../../core/index.ts'
import { AgentPaneStateValue, GoalStatusValue } from '../../shared/constants.ts'
import { isIdleCloseableState, ticketIdFromAgentName } from './types.ts'

const MAIN_AGENT_NAME = 'famlr-main'
const DEFAULT_SUBMIT_GRACE_MS = 2500
const SESSION_LOG_SCOPE = 'session'
const STOPPED_TICKET_REASONS = new Set<string>(['stopped', GoalStatusValue.Cancelled])

interface FallbackTicketView extends Ticket {
  silentWhenReady?: boolean
}

function shouldQueueForState(state: AgentPaneState, activeTurnCount: number): boolean {
  return (
    state === AgentPaneStateValue.Working
    || state === AgentPaneStateValue.Blocked
    || (state === AgentPaneStateValue.Unknown && activeTurnCount > 0)
  )
}

function isSettledState(state: AgentPaneState): boolean {
  return state === AgentPaneStateValue.Idle || state === AgentPaneStateValue.Done
}

function isTicketSuppressedForFallback(
  ticket: FallbackTicketView | undefined,
  purpose: ReportReplyFallback['purpose'],
): boolean {
  if (!ticket || ticket.channels.length === 0) {
    return true
  }
  if (purpose === 'result' && ticket.silentWhenReady === true) {
    return true
  }
  if (!ticket.ended) {
    return false
  }
  return STOPPED_TICKET_REASONS.has(ticket.ended.reason)
}

async function readPolledAgentInfo(
  host: SessionManagerOptions['host'],
  agentName: string,
): Promise<{ state: AgentPaneState, sessionId?: string }> {
  const info = await host.getAgentInfo?.(agentName)
  if (info) {
    return { state: info.state, sessionId: info.sessionId }
  }
  return { state: await host.getAgentState(agentName) }
}

export class DeliveryQueue {
  private readonly opts: SessionManagerOptions
  private readonly now: () => string
  private readonly slots: WorkerSlots
  private readonly panes: PaneLifecycle
  readonly cancelledEvals = new Set<string>()
  readonly pendingMessages = new Map<string, PendingDelivery[]>()
  readonly activeTurns = new Map<string, PendingDelivery[]>()
  readonly blockedAlerted = new Set<string>()
  readonly lastObservedState = new Map<string, AgentPaneState>()
  readonly observedWorking = new Set<string>()
  readonly lastSubmittedAt = new Map<string, number>()

  constructor(options: {
    opts: SessionManagerOptions
    now: () => string
    slots: WorkerSlots
    panes: PaneLifecycle
  }) {
    this.opts = options.opts
    this.now = options.now
    this.slots = options.slots
    this.panes = options.panes
  }

  private pushPending(agentName: string, delivery: PendingDelivery): void {
    const list = this.pendingMessages.get(agentName) ?? []
    if (delivery.evalId !== undefined && list.some(item => item.evalId === delivery.evalId)) {
      return
    }
    list.push(delivery)
    this.pendingMessages.set(agentName, list)
  }

  private isDeliveryStillActive(item: PendingDelivery): boolean {
    if (item.role !== 'main' || item.evalId === undefined) {
      return true
    }
    if (this.cancelledEvals.has(item.evalId)) {
      return false
    }
    if (item.triggerId === undefined || item.triggerId === '') {
      return true
    }
    return this.opts.engine.candidate(item.triggerId)?.evalId === item.evalId
  }

  private notifyDeliveredItem(item: PendingDelivery): void {
    if (item.role === 'main') {
      if (item.evalId !== undefined && item.evalId !== '') {
        this.opts.engine.candidateDelivered(item.evalId)
      }
      return
    }
    if (
      item.ticketId !== undefined
      && item.ticketId !== ''
      && item.assignmentId !== undefined
      && item.assignmentId !== ''
      && item.inputIds !== undefined
      && item.inputIds.length > 0
    ) {
      this.opts.engine.inputsDelivered(item.ticketId, item.assignmentId, item.inputIds)
    }
  }

  private isWithinSubmitGrace(agentName: string): boolean {
    if (this.observedWorking.has(agentName)) {
      return false
    }
    const submittedAt = this.lastSubmittedAt.get(agentName)
    if (submittedAt === undefined) {
      return false
    }
    const graceMs = this.opts.submitGraceMs ?? DEFAULT_SUBMIT_GRACE_MS
    return Date.now() - submittedAt < graceMs
  }

  private async tryUnblockStartupIfNeeded(
    agentName: string,
    state: AgentPaneState,
    activeTurnCount: number,
  ): Promise<AgentPaneState> {
    if (
      state !== AgentPaneStateValue.Blocked
      || activeTurnCount > 0
      || !this.opts.host.tryAcceptStartupGate
    ) {
      return state
    }
    const kind = this.panes.getAgentDriverKind(agentName)
    const isUnblocked = await this.opts.host.tryAcceptStartupGate(agentName, kind)
    if (!isUnblocked) {
      return state
    }
    const refreshed = await this.opts.host.getAgentState(agentName)
    this.lastObservedState.set(agentName, refreshed)
    return refreshed
  }

  private async submitMainPendingWhenReady(pending: PendingDelivery[]): Promise<void> {
    await this.panes.ensureMainPane()
    const state = await this.tryUnblockStartupIfNeeded(
      MAIN_AGENT_NAME,
      await this.opts.host.getAgentState(MAIN_AGENT_NAME),
      0,
    )
    this.lastObservedState.set(MAIN_AGENT_NAME, state)
    if (shouldQueueForState(state, 0)) {
      this.pendingMessages.set(MAIN_AGENT_NAME, pending)
      return
    }
    await this.submitBatch(MAIN_AGENT_NAME, pending)
  }

  private async handleSettledPollState(
    agentName: string,
    activeCount: number,
    pendingCount: number,
  ): Promise<void> {
    if (activeCount > 0) {
      if (this.isWithinSubmitGrace(agentName)) {
        this.lastObservedState.set(agentName, AgentPaneStateValue.Working)
        return
      }
      await this.completeTurnAndFlush(agentName)
      return
    }
    if (pendingCount > 0) {
      await this.completeTurnAndFlush(agentName)
    }
  }

  private logMissingAgentPane(agentName: string, ticketId: string | undefined): void {
    const active = this.activeTurns.get(agentName) ?? []
    const pending = this.pendingMessages.get(agentName)
    logStderr(SESSION_LOG_SCOPE, 'agent.pane_missing', {
      agentName,
      ...(ticketId !== undefined && ticketId !== '' && { ticketId }),
      activeTurnCount: active.length,
      pendingCount: pending?.length ?? 0,
    })
  }

  private async handleMissingPolledAgent(agentName: string): Promise<void> {
    const ticketId = ticketIdFromAgentName(agentName)
    this.logMissingAgentPane(agentName, ticketId)
    this.observedWorking.delete(agentName)
    this.lastSubmittedAt.delete(agentName)
    if (ticketId !== undefined && ticketId !== '') {
      this.slots.release(ticketId)
      this.activeTurns.delete(agentName)
      this.pendingMessages.delete(agentName)
      const ticket = this.opts.store.tickets.get(ticketId)
      const running = ticket ? runningAssignment(ticket) : undefined
      if (running) {
        this.opts.engine.assignmentInterrupted(ticketId, running.id)
      }
      return
    }
    if (agentName === MAIN_AGENT_NAME) {
      const active = this.activeTurns.get(agentName) ?? []
      this.activeTurns.delete(agentName)
      this.recordCompletedTurnItems(active)
      const pending = this.pendingMessages.get(agentName)
      if (pending && pending.length > 0) {
        this.pendingMessages.delete(agentName)
        await this.submitMainPendingWhenReady(pending)
      }
    }
  }

  private hasMainProgressedTicket(ticket: Ticket, fallback: ReportReplyFallback): boolean {
    if (fallback.assignmentId !== undefined && latestAssignment(ticket)?.id !== fallback.assignmentId) {
      return true
    }
    if (this.opts.outbox.hasTicketReplySince?.(fallback.ticketId, fallback.reportedAt) === true) {
      return true
    }
    return this.opts.store.tickets
      .list()
      .some(candidate => candidate.parentTicketId === ticket.id && candidate.createdAt >= fallback.reportedAt)
  }

  private ensureMainReportFallback(fallback: ReportReplyFallback): void {
    const ticket: FallbackTicketView | undefined = this.opts.store.tickets.get(fallback.ticketId)
    if (!ticket || isTicketSuppressedForFallback(ticket, fallback.purpose)) {
      return
    }
    if (this.hasMainProgressedTicket(ticket, fallback)) {
      return
    }
    const replyRequest = {
      ticketId: fallback.ticketId,
      ...(fallback.assignmentId !== undefined && { assignmentId: fallback.assignmentId }),
      channel: ticket.channels[0],
      purpose: fallback.purpose,
      text: fallback.text,
      idempotencyKey: fallback.idempotencyKey,
    }
    const outcome = this.opts.engine.reply(replyRequest)
    if (outcome.status === 'enqueued') {
      logStderr(SESSION_LOG_SCOPE, 'main.notice.fallback_reply', {
        ticketId: fallback.ticketId,
        kind: fallback.purpose,
      })
    }
  }

  private recordCompletedItem(item: PendingDelivery): void {
    if (item.role === 'main') {
      if (item.reportFallback) {
        this.ensureMainReportFallback(item.reportFallback)
      }
      return
    }
    if (item.role !== 'executor' || item.ticketId === undefined || item.ticketId === '') {
      return
    }
    if (item.inputIds && item.inputIds.length > 0) {
      this.opts.engine.inputsRead(item.ticketId, item.inputIds)
    }
    if (item.assignmentId !== undefined && item.assignmentId !== '') {
      this.opts.engine.turnEnded(item.ticketId, item.assignmentId)
    }
  }

  private recordCompletedTurnItems(active: PendingDelivery[]): void {
    for (const item of active) {
      this.recordCompletedItem(item)
    }
  }

  private getTurnCounts(agentName: string): { activeCount: number, pendingCount: number } {
    return {
      activeCount: this.activeTurns.get(agentName)?.length ?? 0,
      pendingCount: this.pendingMessages.get(agentName)?.length ?? 0,
    }
  }

  clearAgent(agentName: string): void {
    this.pendingMessages.delete(agentName)
    this.activeTurns.delete(agentName)
    this.blockedAlerted.delete(agentName)
    this.observedWorking.delete(agentName)
    this.lastSubmittedAt.delete(agentName)
  }

  getQueuedInputIds(agentName: string): Set<string> {
    return new Set(
      (this.pendingMessages.get(agentName) ?? []).flatMap(m => m.inputIds ?? []),
    )
  }

  getTrackedAgentNames(): Set<string> {
    return new Set<string>([
      ...this.activeTurns.keys(),
      ...this.pendingMessages.keys(),
    ])
  }

  async deliverOrQueue(agentName: string, delivery: PendingDelivery): Promise<boolean> {
    let state = await this.opts.host.getAgentState(agentName)
    this.lastObservedState.set(agentName, state)

    if (state === AgentPaneStateValue.Missing && delivery.role === 'main') {
      await this.panes.ensureMainPane()
      state = await this.opts.host.getAgentState(agentName)
      this.lastObservedState.set(agentName, state)
    }

    const activeTurnCount = this.activeTurns.get(agentName)?.length ?? 0
    state = await this.tryUnblockStartupIfNeeded(agentName, state, activeTurnCount)

    if (shouldQueueForState(state, activeTurnCount)) {
      this.pushPending(agentName, delivery)
      logStderr(SESSION_LOG_SCOPE, 'deliver.queued', {
        agentName,
        state,
        activeTurnCount,
        role: delivery.role,
        ticketId: delivery.ticketId,
      })
      if (state === AgentPaneStateValue.Blocked) {
        this.emitBlockedAlert(agentName, delivery.ticketId)
      }
      return false
    }

    if (state === AgentPaneStateValue.Missing) {
      throw new Error(`Agent ${agentName} pane is missing`)
    }

    const queued = this.pendingMessages.get(agentName) ?? []
    this.pendingMessages.delete(agentName)
    const batch = [...queued, delivery]
    logStderr(SESSION_LOG_SCOPE, 'deliver.submit', {
      agentName,
      state,
      activeTurnCount,
      batchSize: batch.length,
      role: delivery.role,
      ticketId: delivery.ticketId,
    })
    await this.submitBatch(agentName, batch)
    return true
  }

  async submitBatch(agentName: string, batch: PendingDelivery[]): Promise<void> {
    const activeBatch = batch.filter(item => this.isDeliveryStillActive(item))
    if (activeBatch.length === 0) {
      return
    }
    const combinedText = activeBatch.map(item => item.text).join('\n\n---\n\n')
    await this.opts.host.submitPrompt(agentName, combinedText)
    this.observedWorking.delete(agentName)
    this.lastSubmittedAt.set(agentName, Date.now())
    this.lastObservedState.set(agentName, AgentPaneStateValue.Working)
    this.blockedAlerted.delete(agentName)

    const existingActive = this.activeTurns.get(agentName) ?? []
    this.activeTurns.set(agentName, [...existingActive, ...activeBatch])

    for (const item of activeBatch) {
      this.notifyDeliveredItem(item)
    }
  }

  emitBlockedAlert(agentName: string, ticketId?: string): void {
    if (this.blockedAlerted.has(agentName)) {
      return
    }
    this.blockedAlerted.add(agentName)

    const resolvedTicketId = ticketId ?? ticketIdFromAgentName(agentName)
    const ticket = resolvedTicketId !== undefined && resolvedTicketId !== ''
      ? this.opts.store.tickets.get(resolvedTicketId)
      : undefined
    const channel = ticket?.channels[0] ?? this.opts.blockedAlertChannel?.()
    if (!channel) {
      return
    }

    const at = this.now()
    const attach = this.opts.host.attachCommand(agentName).join(' ')
    this.opts.outbox.enqueue({
      idempotencyKey: key('blocked', agentName, at),
      ticketId: resolvedTicketId,
      channel,
      kind: 'attention',
      text: `Agent ${agentName} is blocked waiting for interactive approval/input. Attach with: ${attach}`,
      at,
    })
  }

  async pollSingleAgent(agentName: string): Promise<void> {
    const { state: polledState, sessionId } = await readPolledAgentInfo(this.opts.host, agentName)
    this.lastObservedState.set(agentName, polledState)

    if (polledState === AgentPaneStateValue.Missing) {
      await this.handleMissingPolledAgent(agentName)
      return
    }

    const ticketId = ticketIdFromAgentName(agentName)
    if (ticketId !== undefined && ticketId !== '') {
      this.panes.syncObservedSessionId(ticketId, sessionId)
    }

    const { activeCount, pendingCount } = this.getTurnCounts(agentName)
    const next = await this.tryUnblockStartupIfNeeded(agentName, polledState, activeCount)

    if (next === AgentPaneStateValue.Working) {
      this.observedWorking.add(agentName)
      return
    }
    if (next === AgentPaneStateValue.Blocked) {
      this.emitBlockedAlert(agentName, ticketId)
      return
    }
    if (isSettledState(next)) {
      await this.handleSettledPollState(agentName, activeCount, pendingCount)
    }
  }

  async completeTurnAndFlush(agentName: string): Promise<void> {
    const active = this.activeTurns.get(agentName) ?? []
    this.activeTurns.delete(agentName)
    this.blockedAlerted.delete(agentName)
    this.observedWorking.delete(agentName)
    this.lastSubmittedAt.delete(agentName)
    this.recordCompletedTurnItems(active)

    if (agentName === MAIN_AGENT_NAME) {
      await this.panes.maybeRecycleMainAfterTurn()
    }

    const pending = this.pendingMessages.get(agentName)
    if (pending && pending.length > 0) {
      this.pendingMessages.delete(agentName)
      if (agentName === MAIN_AGENT_NAME) {
        await this.submitMainPendingWhenReady(pending)
        return
      }
      await this.submitBatch(agentName, pending)
      return
    }

    const ticketId = ticketIdFromAgentName(agentName)
    if (ticketId !== undefined && ticketId !== '') {
      const ticket = this.opts.store.tickets.get(ticketId)
      if (ticket && isIdleCloseableState(ticket)) {
        await this.panes.closeWorkerPane(ticketId)
      }
    }
  }
}
