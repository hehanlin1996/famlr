import type { AssessorPort, Candidate, ExecutorPort, Ticket, Trigger } from '../../core/index.ts'
import type { DriverKind } from '../driver.ts'
import type { RecentTicketSummary } from '../prompt-composer.ts'
import type {
  DeliverPayload,
  HookEvent,
  ReportReplyFallback,
  SessionManagerOptions,
  StartPayload,
  StopPayload,
} from './types.ts'
import path from 'node:path'
import { isLiveTicket, latestAssignment } from '../../core/index.ts'
import { AgentPaneStateValue, TicketWorkerState } from '../../shared/constants.ts'
import { Later } from '../../shared/later.ts'
import { detectInstalledDrivers, resolveAvailableExecutorDrivers } from '../driver.ts'
import { formatCandidateEnvelope, formatWorkerEnvelope } from '../prompt-composer.ts'
import { DeliveryQueue } from './delivery-queue.ts'
import { PaneLifecycle } from './pane-lifecycle.ts'
import { resolveTriggerMeta } from './trigger-meta.ts'
import { ticketIdFromAgentName, workerAgentName } from './types.ts'
import { WorkerSlots } from './worker-slots.ts'

const MAIN_AGENT_NAME = 'famlr-main'
const EFFECT_ASSESSOR_DELIVER = 'assessor.deliver'
const EFFECT_EXECUTOR_START = 'executor.start'
const EFFECT_EXECUTOR_DELIVER = 'executor.deliver'
const EFFECT_EXECUTOR_STOP = 'executor.stop'
const RECENT_READY_WINDOW_MS = 86_400_000
const MAX_RECENT_CANDIDATE_TICKETS = 10

function extractCandidateSource(candidate: Candidate, triggers: readonly Trigger[]): string | undefined {
  const firstTrigger = triggers.at(0)
  const fromTrigger = firstTrigger?.channel?.source ?? firstTrigger?.source
  if (fromTrigger !== undefined && fromTrigger !== '') {
    return fromTrigger
  }
  const colonIndex = candidate.threadKey.indexOf(':')
  return colonIndex > 0 ? candidate.threadKey.slice(0, colonIndex) : undefined
}

function isTicketMatchingSource(ticket: Ticket, source: string | undefined): boolean {
  if (source === undefined || source === '') {
    return true
  }
  return ticket.channels.some(channel => channel.source === source)
    || ticket.mandate?.source === source
    || (ticket.follows?.some(follow => follow.ref.source === source) ?? false)
}

function summarizeTicketStatus(ticket: Ticket): string {
  if (ticket.ended !== undefined) {
    return ticket.ended.reason
  }
  if (ticket.attention !== undefined && (ticket.attention.answeredAt === undefined || ticket.attention.answeredAt === '')) {
    return TicketWorkerState.Attention
  }
  const latest = latestAssignment(ticket)
  return latest?.report?.state ?? latest?.state ?? 'open'
}

function selectRecentCandidateTickets(
  tickets: readonly Ticket[],
  candidateSource: string | undefined,
  nowIso: string,
): RecentTicketSummary[] {
  const parsedNow = Date.parse(nowIso)
  const cutoffMs = (Number.isFinite(parsedNow) ? parsedNow : Date.now()) - RECENT_READY_WINDOW_MS
  return tickets
    .filter((ticket) => {
      if (!isTicketMatchingSource(ticket, candidateSource)) {
        return false
      }
      if (ticket.ended === undefined) {
        return true
      }
      return ticket.ended.reason === TicketWorkerState.Ready && Date.parse(ticket.updatedAt) >= cutoffMs
    })
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, MAX_RECENT_CANDIDATE_TICKETS)
    .map(ticket => ({
      id: ticket.id,
      slug: ticket.slug,
      status: summarizeTicketStatus(ticket),
      title: ticket.title,
    }))
}

/**
 * Coordinates `famlr-main` and per-ticket Executor panes across `TerminalHost`, `AgentDriver`,
 * `EffectsQueue`, and `Engine`.
 */
export class SessionManager implements AssessorPort, ExecutorPort {
  private readonly opts: SessionManagerOptions
  private readonly now: () => string
  private readonly agentLocks = new Map<string, Promise<void>>()
  private readonly panes: PaneLifecycle
  private readonly delivery: DeliveryQueue
  readonly slots: WorkerSlots

  constructor(options: SessionManagerOptions) {
    this.opts = options
    this.now = options.now ?? (() => new Date().toISOString())
    this.slots = new WorkerSlots(() => this.opts.getPolicy().maxWorkers)
    this.panes = new PaneLifecycle({
      opts: this.opts,
      slots: this.slots,
      getFamlrHome: () => this.famlrHome,
      getInstalledDrivers: () => this.getInstalledDrivers(),
    })
    this.delivery = new DeliveryQueue({
      opts: this.opts,
      now: this.now,
      slots: this.slots,
      panes: this.panes,
    })
    this.registerEffectHandlers()
  }

  private get famlrHome(): string {
    return this.opts.famlrHome ?? path.dirname(this.opts.wikiDir)
  }

  private getInstalledDrivers(): ReadonlySet<DriverKind> {
    return (this.opts.detectInstalledDrivers ?? detectInstalledDrivers)()
  }

  private async withAgentLock<T>(agentName: string, function_: () => Promise<T>): Promise<T> {
    const previous = this.agentLocks.get(agentName) ?? Promise.resolve()
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    const tail = (async () => {
      try {
        await previous
      }
      catch {
        // Ignore previous lock holder errors so subsequent callers can proceed.
      }
      await gate
    })()
    this.agentLocks.set(agentName, tail)
    try {
      try {
        await previous
      }
      catch {
        // Ignore previous lock holder errors before running this critical section.
      }
      return await function_()
    }
    finally {
      release()
      if (this.agentLocks.get(agentName) === tail) {
        this.agentLocks.delete(agentName)
      }
    }
  }

  private registerEffectHandlers(): void {
    this.opts.effects.handle(EFFECT_ASSESSOR_DELIVER, async (payload) => {
      await this.handleDeliverCandidate(payload as Candidate)
    })

    this.opts.effects.handle(
      EFFECT_EXECUTOR_START,
      async (payload) => {
        await this.handleStartTicket(payload as StartPayload)
      },
      { concurrency: 4 },
    )

    this.opts.effects.handle(
      EFFECT_EXECUTOR_DELIVER,
      async (payload) => {
        await this.handleDeliverInputs(payload as DeliverPayload)
      },
      { concurrency: 4 },
    )

    this.opts.effects.handle(
      EFFECT_EXECUTOR_STOP,
      async (payload) => {
        await this.handleStopTicket(payload as StopPayload)
      },
      { concurrency: 4 },
    )
  }

  private isCandidateStillPending(candidate: Candidate): boolean {
    if (this.delivery.cancelledEvals.has(candidate.evalId)) {
      return false
    }
    if (candidate.triggerIds.length === 0 || candidate.triggerIds[0] === '') {
      return true
    }
    return this.opts.engine.candidate(candidate.triggerIds[0])?.evalId === candidate.evalId
  }

  private async handleDeliverCandidate(candidate: Candidate): Promise<void> {
    await this.withAgentLock(MAIN_AGENT_NAME, async () => {
      if (!this.isCandidateStillPending(candidate)) {
        return
      }
      const triggers: Trigger[] = []
      for (const id of candidate.triggerIds) {
        const t = this.opts.store.triggers.get(id)
        if (t)
          triggers.push(t)
      }
      const policy = this.opts.getPolicy()
      const availableDrivers = resolveAvailableExecutorDrivers(policy, this.getInstalledDrivers())
      const candidateSource = extractCandidateSource(candidate, triggers)
      const recentTickets = selectRecentCandidateTickets(
        this.opts.store.tickets.list(),
        candidateSource,
        this.now(),
      )
      const text = formatCandidateEnvelope(candidate, triggers, { availableDrivers, recentTickets })
      await this.panes.ensureMainPane()
      await this.delivery.deliverOrQueue(MAIN_AGENT_NAME, {
        role: 'main',
        text,
        evalId: candidate.evalId,
        triggerId: candidate.triggerIds[0],
      })
    })
  }

  private async isPostCrashAlreadyStartedReplay(
    agentName: string,
    payload: StartPayload,
    context: { assignmentState: string, pendingInputCount: number },
  ): Promise<boolean> {
    if (payload.resume === true || context.pendingInputCount > 0 || context.assignmentState !== 'running') {
      return false
    }
    const paneState = await this.opts.host.getAgentState(agentName)
    return paneState !== AgentPaneStateValue.Missing
  }

  private async handleStartTicket(payload: StartPayload): Promise<void> {
    const agentName = workerAgentName(payload.ticketId)
    await this.withAgentLock(agentName, async () => {
      const ticket = this.opts.store.tickets.get(payload.ticketId)
      if (!ticket || !isLiveTicket(ticket)) {
        return
      }
      const assignment
        = ticket.assignments.find(a => a.id === payload.assignmentId) ?? latestAssignment(ticket)
      if (!assignment) {
        return
      }

      const undeliveredSet = new Set(ticket.undelivered)
      const pendingInputs = ticket.inputs.filter(index => undeliveredSet.has(index.id))
      const isOwnerWake = pendingInputs.some(index => index.isOwner)

      if (!this.slots.acquire(ticket.id, isOwnerWake)) {
        throw new Later(1000)
      }

      try {
        if (
          await this.isPostCrashAlreadyStartedReplay(agentName, payload, {
            assignmentState: assignment.state,
            pendingInputCount: pendingInputs.length,
          })
        ) {
          return
        }

        const pane = await this.panes.ensureWorkerPane(ticket, assignment)

        this.panes.persistAssignmentPane(ticket.id, assignment.id, pane)
        if (assignment.state === 'queued') {
          this.opts.engine.assignmentStarted(ticket.id, assignment.id)
        }

        const recoveryNote = payload.resume ? 'Resumed assignment; review state and continue.' : undefined
        const triggerMeta = resolveTriggerMeta(this.opts.store, pendingInputs)
        const envelope = formatWorkerEnvelope(ticket, assignment, pendingInputs, recoveryNote, triggerMeta)
        await this.delivery.deliverOrQueue(agentName, {
          role: 'executor',
          text: envelope,
          ticketId: ticket.id,
          assignmentId: assignment.id,
          inputIds: pendingInputs.map(index => index.id),
        })
      }
      catch (error) {
        this.handleWorkerDeliveryError(ticket.id, assignment.id, error)
        throw error
      }
    })
  }

  private handleWorkerDeliveryError(ticketId: string, assignmentId: string, error: unknown): void {
    if ((error instanceof Later)) {
      return
    }

    this.slots.release(ticketId)
    this.opts.engine.deliveryFailed(
      ticketId,
      assignmentId,
      error instanceof Error ? error.message : String(error),
    )
  }

  private async handleDeliverInputs(payload: DeliverPayload): Promise<void> {
    const agentName = workerAgentName(payload.ticketId)
    await this.withAgentLock(agentName, async () => {
      const ticket = this.opts.store.tickets.get(payload.ticketId)
      if (!ticket || !isLiveTicket(ticket)) {
        return
      }
      const assignment = latestAssignment(ticket)
      if (!assignment) {
        return
      }

      const alreadyQueued = this.delivery.getQueuedInputIds(agentName)
      const idSet = new Set([...ticket.undelivered, ...payload.inputIds])
      const inputs = ticket.inputs.filter(index => idSet.has(index.id) && !alreadyQueued.has(index.id))
      if (inputs.length === 0) {
        return
      }

      const isOwnerWake = inputs.some(index => index.isOwner)
      if (!this.slots.acquire(ticket.id, isOwnerWake)) {
        throw new Later(1000)
      }

      try {
        const state = await this.opts.host.getAgentState(agentName)
        if (state === AgentPaneStateValue.Missing) {
          const pane = await this.panes.ensureWorkerPane(ticket, assignment)
          this.panes.persistAssignmentPane(ticket.id, assignment.id, pane)
          if (assignment.state === 'queued') {
            this.opts.engine.assignmentStarted(ticket.id, assignment.id)
          }
        }

        const triggerMeta = resolveTriggerMeta(this.opts.store, inputs)
        const envelope = formatWorkerEnvelope(ticket, assignment, inputs, undefined, triggerMeta)
        await this.delivery.deliverOrQueue(agentName, {
          role: 'executor',
          text: envelope,
          ticketId: ticket.id,
          assignmentId: assignment.id,
          inputIds: inputs.map(index => index.id),
        })
      }
      catch (error) {
        this.handleWorkerDeliveryError(ticket.id, assignment.id, error)
        throw error
      }
    })
  }

  private async handleStopTicket(payload: StopPayload): Promise<void> {
    const agentName = workerAgentName(payload.ticketId)
    await this.withAgentLock(agentName, async () => {
      await this.panes.closeWorkerPane(payload.ticketId)
      this.delivery.clearAgent(agentName)
    })
  }

  // --- AssessorPort ---

  enqueue(candidate: Candidate): void {
    this.delivery.cancelledEvals.delete(candidate.evalId)
    this.opts.effects.enqueue(EFFECT_ASSESSOR_DELIVER, candidate.evalId, candidate)
  }

  cancel(evalId: string): void {
    this.delivery.cancelledEvals.add(evalId)
  }

  isBusy(): boolean {
    return this.delivery.lastObservedState.get(MAIN_AGENT_NAME) === AgentPaneStateValue.Working
  }

  // --- ExecutorPort ---

  startTicket(ticketId: string, assignmentId: string): void {
    this.opts.effects.enqueue(EFFECT_EXECUTOR_START, ticketId, { ticketId, assignmentId })
  }

  deliverInputs(ticketId: string, inputIds: string[]): void {
    this.opts.effects.enqueue(EFFECT_EXECUTOR_DELIVER, ticketId, { ticketId, inputIds })
  }

  stopTicket(ticketId: string, reason?: string): void {
    this.opts.effects.enqueue(EFFECT_EXECUTOR_STOP, ticketId, { ticketId, reason })
  }

  resumeTicket(ticketId: string, assignmentId: string): void {
    this.opts.effects.enqueue(EFFECT_EXECUTOR_START, ticketId, { ticketId, assignmentId, resume: true })
  }

  /**
   * Delivers a notice or relay message to the `famlr-main` coordinator pane.
   */
  async deliverMainNotice(text: string, reportFallback?: ReportReplyFallback): Promise<void> {
    await this.withAgentLock(MAIN_AGENT_NAME, async () => {
      await this.panes.ensureMainPane()
      await this.delivery.deliverOrQueue(MAIN_AGENT_NAME, {
        role: 'main',
        text,
        ...(reportFallback && { reportFallback }),
      })
    })
  }

  /**
   * Recycles `famlr-main` when its running driver or model diverges from the current policy.
   */
  async syncMainPolicy(): Promise<void> {
    await this.withAgentLock(MAIN_AGENT_NAME, async () => {
      await this.panes.checkAndSyncMainPolicy()
    })
  }

  /**
   * Handles a turn-end or lifecycle hook event (e.g. from `famlr internal hook-event`).
   */
  async onHookEvent(event: HookEvent): Promise<void> {
    await this.withAgentLock(event.agentName, async () => {
      const ticketId = ticketIdFromAgentName(event.agentName)
      if (ticketId !== undefined && ticketId !== '' && event.sessionId !== undefined && event.sessionId !== '') {
        this.panes.persistAgentSessionId(ticketId, event.sessionId)
      }

      const state = await this.opts.host.getAgentState(event.agentName)
      this.delivery.lastObservedState.set(event.agentName, state)

      if (state === AgentPaneStateValue.Blocked) {
        this.delivery.emitBlockedAlert(event.agentName, ticketId)
        return
      }
      if (state === AgentPaneStateValue.Working) {
        return
      }

      if (['stop', 'idle', 'turn_end'].includes(event.event)) {
        await this.delivery.completeTurnAndFlush(event.agentName)
      }
    })
  }

  /**
   * Fallback liveness/settle poll when hooks are unavailable or delayed.
   */
  async pollAgents(): Promise<void> {
    const agents = this.delivery.getTrackedAgentNames()
    for (const agentName of agents) {
      await this.withAgentLock(agentName, async () => {
        await this.delivery.pollSingleAgent(agentName)
      })
    }
  }

  /**
   * Startup reconciliation: marks any `running` assignment whose Herdr pane is `missing` as `interrupted`.
   */
  async reconcileInterruptedAssignments(): Promise<void> {
    for (const ticket of this.opts.store.tickets.list()) {
      if (!isLiveTicket(ticket))
        continue
      const latest = latestAssignment(ticket)
      if (!latest || latest.state !== 'running')
        continue
      const agentName = workerAgentName(ticket.id)
      const state = await this.opts.host.getAgentState(agentName)
      if (state === AgentPaneStateValue.Missing) {
        this.slots.release(ticket.id)
        this.opts.engine.assignmentInterrupted(ticket.id, latest.id)
      }
      else {
        const isOwnerWake = ticket.inputs.some(index => index.isOwner && (index.readAt === undefined || index.readAt === ''))
        this.slots.acquire(ticket.id, isOwnerWake)
        this.delivery.lastObservedState.set(agentName, state)
        if (state === AgentPaneStateValue.Working || state === AgentPaneStateValue.Blocked) {
          this.delivery.activeTurns.set(agentName, [
            {
              role: 'executor',
              text: '',
              ticketId: ticket.id,
              assignmentId: latest.id,
            },
          ])
        }
      }
    }
  }
}
