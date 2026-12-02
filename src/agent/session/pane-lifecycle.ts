import type { Assignment, Ticket } from '../../core/index.ts'
import type { PolicyConfig } from '../../store/index.ts'
import type { AgentDriver, DriverKind, DriverLaunchSpec } from '../driver.ts'
import type { PaneInfo } from '../terminal-host.ts'
import type { SessionManagerOptions } from './types.ts'
import type { WorkerSlots } from './worker-slots.ts'
import type { PersistPaneFieldsInput, ResolvedWorkerWorkspace, WorktreeAssignmentFields } from './worktree-manager.ts'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { latestAssignment, logStderr } from '../../core/index.ts'
import { AgentPaneStateValue, DriverKindValue } from '../../shared/constants.ts'
import { sleep } from '../../shared/runtime.ts'
import { asDriverKind, resolveExecutorModel, resolveMainModel } from '../driver.ts'
import { projectRuntimeSkills } from '../drivers/skill-injection.ts'
import { composeExecutorPrompt, composeMainPrompt } from '../prompt-composer.ts'
import { ticketIdFromAgentName, workerAgentName } from './types.ts'
import {
  applyPersistedPaneFields,
  cleanupEndedTicketWorktree,
  findSavedSessionId,
  isMainSpecMismatched,
  readMainLaunchSpec,
  resolveWorkerWorkspace,
  writeMainLaunchSpec,
} from './worktree-manager.ts'

const MAIN_AGENT_NAME = 'famlr-main'
const SESSION_LOG_SCOPE = 'session'

export interface EnsuredWorkerPane extends PaneInfo {
  driverName: DriverKind
  worktreePath?: string
  worktreeRepoPath?: string
}

interface PreparedWorkerLaunch {
  agentName: string
  driverName: DriverKind
  sessionId?: string
  workspace: ResolvedWorkerWorkspace
  launch: DriverLaunchSpec
}

function stampAssignmentWorkspace(
  assignment: Assignment,
  workspace: ResolvedWorkerWorkspace,
): void {
  const mutableAssignment: WorktreeAssignmentFields = assignment
  mutableAssignment.cwd = workspace.cwd
  if (workspace.worktreePath !== undefined) {
    mutableAssignment.worktreePath = workspace.worktreePath
  }
  if (workspace.worktreeRepoPath !== undefined) {
    mutableAssignment.worktreeRepoPath = workspace.worktreeRepoPath
  }
}

export class PaneLifecycle {
  private readonly opts: SessionManagerOptions
  private readonly slots: WorkerSlots
  private readonly getFamlrHome: () => string
  private readonly getInstalledDrivers: () => ReadonlySet<DriverKind>
  private mainRecyclePending = false

  constructor(options: {
    opts: SessionManagerOptions
    slots: WorkerSlots
    getFamlrHome: () => string
    getInstalledDrivers: () => ReadonlySet<DriverKind>
  }) {
    this.opts = options.opts
    this.slots = options.slots
    this.getFamlrHome = options.getFamlrHome
    this.getInstalledDrivers = options.getInstalledDrivers
  }

  private getDriver(kindName: string): AgentDriver {
    const resolved = asDriverKind(kindName)
    return resolved ? this.opts.drivers[resolved] : this.opts.drivers.claude
  }

  private isRunningMainMismatched(paneId: string, policy = this.opts.getPolicy()): boolean {
    const saved = readMainLaunchSpec(this.opts.runtimeDir)
    return isMainSpecMismatched({
      saved,
      policy,
      paneId,
      runtimeDir: this.opts.runtimeDir,
      socketPath: this.opts.socketPath,
      mcpCommand: this.opts.mcpCommand,
    })
  }

  private async canReuseOrDeferMainPane(policy: PolicyConfig): Promise<boolean> {
    if (!this.opts.host.getAgentInfo) {
      const state = await this.opts.host.getAgentState(MAIN_AGENT_NAME)
      return state !== AgentPaneStateValue.Missing
    }
    const info = await this.opts.host.getAgentInfo(MAIN_AGENT_NAME)
    if (!info || info.state === AgentPaneStateValue.Missing) {
      return false
    }
    if (!this.isRunningMainMismatched(info.paneId, policy)) {
      return true
    }
    return !(await this.closeMainPaneIfIdle(info))
  }

  private maybePersistInfoSession(
    ticketId: string,
    infoSessionId: string | undefined,
    savedSessionId: string | undefined,
  ): void {
    if (infoSessionId === undefined || infoSessionId === '') {
      return
    }
    if (savedSessionId !== undefined && savedSessionId !== '') {
      return
    }
    this.persistAgentSessionId(ticketId, infoSessionId)
  }

  private prepareMainWorkspace(driverKind: DriverKind, famlrHome: string): void {
    fs.mkdirSync(this.opts.wikiDir, { recursive: true })
    projectRuntimeSkills({ cwd: this.opts.wikiDir, famlrHome, driverKind })
  }

  private async sendMcpWarmupIfNeeded(
    readyFile: string,
    agentName: string,
    warmupPrompt?: string,
  ): Promise<boolean> {
    if (warmupPrompt === undefined || warmupPrompt === '' || fs.existsSync(readyFile)) {
      return false
    }
    try {
      await this.opts.host.submitPrompt(agentName, warmupPrompt)
      return true
    }
    catch (error) {
      logStderr(SESSION_LOG_SCOPE, 'mcp.warmup.failed', {
        agentName,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  private async dismissMcpWarmupUi(agentName: string, shouldDismiss: boolean): Promise<void> {
    if (!shouldDismiss) {
      return
    }
    try {
      await this.opts.host.sendKeys(agentName, ['Escape'])
    }
    catch (error) {
      logStderr(SESSION_LOG_SCOPE, 'mcp.warmup.dismiss_failed', {
        agentName,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async waitForMcpReady(
    readyFile: string | undefined,
    agentName: string,
    warmupPrompt?: string,
  ): Promise<void> {
    if (readyFile === undefined || readyFile === '') {
      return
    }
    const timeoutMs = this.opts.mcpReadyTimeoutMs ?? 0
    if (timeoutMs <= 0) {
      return
    }
    const pollMs = this.opts.mcpReadyPollMs ?? 100
    const startedAt = Date.now()
    const didWarmup = await this.sendMcpWarmupIfNeeded(readyFile, agentName, warmupPrompt)
    while (Date.now() - startedAt < timeoutMs) {
      if (fs.existsSync(readyFile)) {
        await this.dismissMcpWarmupUi(agentName, didWarmup)
        await sleep(Math.min(200, pollMs * 2))
        logStderr(SESSION_LOG_SCOPE, 'mcp.ready', { agentName, waitMs: Date.now() - startedAt })
        return
      }
      await sleep(pollMs)
    }
    await this.dismissMcpWarmupUi(agentName, didWarmup)
    logStderr(SESSION_LOG_SCOPE, 'mcp.ready.timeout', { agentName, timeoutMs })
  }

  private shouldWaitForMcpReady(readyFile: string | undefined): boolean {
    return (this.opts.mcpReadyTimeoutMs ?? 0) > 0
      && readyFile !== undefined
      && readyFile !== ''
  }

  private resolveWorkerSessionId(driverName: DriverKind, resumeSessionId: string | undefined): string | undefined {
    const isFreshClaude = driverName === DriverKindValue.Claude
      && (resumeSessionId === undefined || resumeSessionId === '')
    return isFreshClaude ? randomUUID() : undefined
  }

  private prepareWorkerLaunchSpec(ticket: Ticket, assignment: Assignment): PreparedWorkerLaunch {
    const agentName = workerAgentName(ticket.id)
    const policy = this.opts.getPolicy()
    const defaultDriver = asDriverKind(policy.defaultExecutorDriver) ?? DriverKindValue.Claude
    const driverName = asDriverKind(assignment.driver ?? defaultDriver) ?? DriverKindValue.Claude
    const resumeSessionId = findSavedSessionId(ticket, driverName, defaultDriver)
    const driver = this.getDriver(driverName)
    const model = resolveExecutorModel(policy, driverName, assignment.model)
    const famlrHome = this.getFamlrHome()
    const workspace = resolveWorkerWorkspace({
      ticket,
      assignment,
      famlrHome,
      wikiDir: this.opts.wikiDir,
    })
    stampAssignmentWorkspace(assignment, workspace)
    const sessionId = this.resolveWorkerSessionId(driverName, resumeSessionId)
    const launch = driver.prepareLaunch({
      agentName,
      role: 'executor',
      ticketId: ticket.id,
      famlrHome,
      runtimeDir: path.join(this.opts.runtimeDir, agentName),
      socketPath: this.opts.socketPath,
      busToken: this.opts.executorBusToken,
      mcpCommand: this.opts.mcpCommand,
      mcpArgs: this.opts.mcpArgs,
      famlrBin: this.opts.famlrBin,
      systemPrompt: composeExecutorPrompt(this.opts.wikiDir, ticket, policy, {
        famlrHome,
        sources: this.opts.store.sources.list(),
      }),
      resumeSessionId,
      sessionId,
      model,
      cwd: workspace.cwd,
    })
    return { agentName, driverName, sessionId, workspace, launch }
  }

  getAgentDriverKind(agentName: string): DriverKind {
    const policy = this.opts.getPolicy()
    if (agentName === MAIN_AGENT_NAME) {
      return asDriverKind(policy.defaultMainDriver) ?? DriverKindValue.Claude
    }
    const ticketId = ticketIdFromAgentName(agentName)
    const ticket = ticketId !== undefined && ticketId !== '' ? this.opts.store.tickets.get(ticketId) : undefined
    const latest = ticket ? latestAssignment(ticket) : undefined
    const defaultExecutor = asDriverKind(policy.defaultExecutorDriver) ?? DriverKindValue.Claude
    return asDriverKind(latest?.driver ?? defaultExecutor) ?? DriverKindValue.Claude
  }

  syncObservedSessionId(ticketId: string, infoSessionId: string | undefined): void {
    if (infoSessionId === undefined || infoSessionId === '') {
      return
    }
    const ticket = this.opts.store.tickets.get(ticketId)
    const latest = ticket ? latestAssignment(ticket) : undefined
    this.maybePersistInfoSession(ticketId, infoSessionId, latest?.sessionId)
  }

  async closeMainPaneIfIdle(info: PaneInfo): Promise<boolean> {
    if (info.state === AgentPaneStateValue.Working || info.state === AgentPaneStateValue.Blocked) {
      this.mainRecyclePending = true
      logStderr(SESSION_LOG_SCOPE, 'main.recycle.deferred', { paneId: info.paneId, state: info.state })
      return false
    }
    const policy = this.opts.getPolicy()
    await this.opts.host.closePane(info.paneId)
    this.mainRecyclePending = false
    logStderr(SESSION_LOG_SCOPE, 'main.recycled', {
      paneId: info.paneId,
      driver: policy.defaultMainDriver,
      model: resolveMainModel(policy, asDriverKind(policy.defaultMainDriver) ?? DriverKindValue.Claude) ?? 'default',
    })
    return true
  }

  async maybeRecycleMainAfterTurn(): Promise<void> {
    const info = await this.opts.host.getAgentInfo?.(MAIN_AGENT_NAME)
    if (!info || info.state === AgentPaneStateValue.Missing) {
      this.mainRecyclePending = false
      return
    }
    if (this.mainRecyclePending || this.isRunningMainMismatched(info.paneId)) {
      await this.closeMainPaneIfIdle(info)
    }
  }

  async checkAndSyncMainPolicy(): Promise<void> {
    const info = await this.opts.host.getAgentInfo?.(MAIN_AGENT_NAME)
    if (!info || info.state === AgentPaneStateValue.Missing) {
      this.mainRecyclePending = false
      return
    }
    if (this.isRunningMainMismatched(info.paneId)) {
      await this.closeMainPaneIfIdle(info)
    }
  }

  async ensureMainPane(): Promise<void> {
    const policy = this.opts.getPolicy()
    const driver = this.getDriver(policy.defaultMainDriver)
    const famlrHome = this.getFamlrHome()
    this.prepareMainWorkspace(driver.kind, famlrHome)

    if (await this.canReuseOrDeferMainPane(policy)) {
      return
    }
    const mainModel = resolveMainModel(policy, driver.kind)
    const sessionId = driver.kind === DriverKindValue.Claude ? randomUUID() : undefined
    const launch = driver.prepareLaunch({
      agentName: MAIN_AGENT_NAME,
      role: 'main',
      famlrHome,
      runtimeDir: path.join(this.opts.runtimeDir, MAIN_AGENT_NAME),
      socketPath: this.opts.socketPath,
      busToken: this.opts.mainBusToken,
      mcpCommand: this.opts.mcpCommand,
      mcpArgs: this.opts.mcpArgs,
      famlrBin: this.opts.famlrBin,
      systemPrompt: composeMainPrompt(this.opts.wikiDir, policy, {
        famlrHome,
        sources: this.opts.store.sources.list(),
        installedDrivers: this.getInstalledDrivers(),
      }),
      sessionId,
      model: mainModel,
      cwd: this.opts.wikiDir,
    })

    const pane = await this.opts.host.ensureAgentPane({
      agentName: MAIN_AGENT_NAME,
      kind: launch.herdrKind,
      cwd: this.opts.wikiDir,
      args: launch.args,
      env: launch.env,
    })
    writeMainLaunchSpec(this.opts.runtimeDir, {
      driver: policy.defaultMainDriver,
      model: mainModel ?? null,
      paneId: pane.paneId,
      socketPath: this.opts.socketPath,
      mcpCommand: this.opts.mcpCommand ?? null,
    })
    this.mainRecyclePending = false
    await this.opts.host.reportMetadata(pane.paneId, {
      title: MAIN_AGENT_NAME,
      displayAgent: 'Famlr Main',
    })
    await this.waitForMcpReady(launch.mcpReadyFile, MAIN_AGENT_NAME, launch.mcpWarmupPrompt)
  }

  async ensureWorkerPane(
    ticket: Ticket,
    assignment: Assignment,
  ): Promise<EnsuredWorkerPane> {
    const { agentName, driverName, sessionId, workspace, launch } = this.prepareWorkerLaunchSpec(ticket, assignment)
    const shouldWaitMcp = this.shouldWaitForMcpReady(launch.mcpReadyFile)
    const hasExistingPane = shouldWaitMcp
      ? (await this.opts.host.getAgentState(agentName)) !== AgentPaneStateValue.Missing
      : false
    const pane = await this.opts.host.ensureAgentPane({
      agentName,
      kind: launch.herdrKind,
      cwd: workspace.cwd,
      args: launch.args,
      env: launch.env,
    })
    await this.opts.host.reportMetadata(pane.paneId, {
      title: `${ticket.slug} (${ticket.id})`,
      displayAgent: `Executor ${ticket.slug} (${driverName})`,
      tokens: { ticket: ticket.id, driver: driverName },
    })
    if (shouldWaitMcp && !hasExistingPane) {
      await this.waitForMcpReady(launch.mcpReadyFile, agentName, launch.mcpWarmupPrompt)
    }
    return {
      ...pane,
      cwd: workspace.cwd,
      sessionId: pane.sessionId ?? sessionId,
      driverName,
      ...(workspace.worktreePath !== undefined && { worktreePath: workspace.worktreePath }),
      ...(workspace.worktreeRepoPath !== undefined && { worktreeRepoPath: workspace.worktreeRepoPath }),
    }
  }

  persistAssignmentPane(
    ticketId: string,
    assignmentId: string,
    pane: PersistPaneFieldsInput,
  ): void {
    this.opts.store.atomic(() => {
      const ticket = this.opts.store.tickets.get(ticketId)
      const assignment = ticket?.assignments.find(a => a.id === assignmentId)
      if (!ticket || !assignment) {
        return
      }
      applyPersistedPaneFields(assignment, pane)
      this.opts.store.tickets.save(ticket)
    })
  }

  persistAgentSessionId(ticketId: string, sessionId: string): void {
    this.opts.store.atomic(() => {
      const ticket = this.opts.store.tickets.get(ticketId)
      if (!ticket)
        return
      const assignment = latestAssignment(ticket)
      if (!assignment)
        return
      assignment.sessionId = sessionId
      this.opts.store.tickets.save(ticket)
    })
  }

  async closeWorkerPane(ticketId: string): Promise<void> {
    const agentName = workerAgentName(ticketId)
    const info = await this.opts.host.getAgentInfo?.(agentName)
    const ticket = this.opts.store.tickets.get(ticketId)
    const latest = ticket ? latestAssignment(ticket) : undefined
    const paneId = info?.paneId ?? latest?.paneId
    this.maybePersistInfoSession(ticketId, info?.sessionId, latest?.sessionId)
    if (paneId !== undefined && paneId !== '') {
      await this.opts.host.closePane(paneId)
    }
    cleanupEndedTicketWorktree(ticket, this.opts.wikiDir)
    this.slots.release(ticketId)
  }
}
