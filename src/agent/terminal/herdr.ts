import type { DriverKind } from '../drivers/index.ts'
import type { ManagedPaneEntry, ManagedPaneTimings } from './herdr-parsers.ts'
import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  ExecCommandFunction,
  PaneInfo,
  PaneMetadata,
  TerminalHost,
} from './types.ts'
import { spawn } from 'node:child_process'
import process from 'node:process'
import { AgentPaneStateValue, DriverKindValue } from '../../shared/constants.ts'
import { asString } from '../../shared/json.ts'
import { resolveHerdrSessionName, sleep } from '../../shared/runtime.ts'
import {
  buildCreateTabArguments,
  buildReportMetadataArguments,
  buildSplitPaneArguments,
  extractPaneIdFromResponse,
  extractRecordArray,
  extractTextFromReadResult,
  findMatchingWorkspaceId,
  isManagedPaneBooted,
  isUnsupportedKindError,
  parseAgentInfoFromJson,
  parseJsonSafe,
  resolveManagedPaneState,
  resolveManagedPaneTimings,
} from './herdr-parsers.ts'
import {
  extractStartupGateKey,
  MAX_INTERACTIVE_GATES,
  resolveStartupGateKeys,
} from './startup-gates.ts'
import { buildShellCommandLine, defaultExecCommand } from './types.ts'

const HERDR_WORKSPACE_COMMAND = 'workspace'
const PANE_COMMAND = 'pane'
const AGENT_COMMAND = 'agent'
const SOURCE_FLAG = '--source'
const VISIBLE_SOURCE = 'visible'
const FORMAT_FLAG = '--format'
const TEXT_FORMAT = 'text'
const LINES_FLAG = '--lines'
const GATE_ACCEPT_SETTLE_ATTEMPTS = 50
const GATE_ACCEPT_SETTLE_INTERVAL_MS = 300

const HERDR_NATIVE_DRIVER_KINDS = new Set<DriverKind>([
  DriverKindValue.Claude,
  DriverKindValue.Codex,
  DriverKindValue.Agy,
  DriverKindValue.Pi,
])

export interface HerdrHostOptions {
  sessionName?: string
  workspaceLabel?: string
  defaultCwd?: string
  herdrBin?: string
  exec?: ExecCommandFunction
  spawnServer?: () => void
  managedPaneTimings?: Partial<ManagedPaneTimings>
}

/**
 * TerminalHost backed by `herdr --session <sessionName>` (default `'famlr'`).
 */
export class HerdrHost implements TerminalHost {
  private readonly workspaceLabel: string
  private readonly defaultCwd: string
  private readonly herdrBin: string
  private readonly exec: ExecCommandFunction
  private readonly spawnServer?: () => void
  private readonly managedPaneTimings: ManagedPaneTimings
  private readonly managedPanes = new Map<string, ManagedPaneEntry>()
  private readonly kindByAgent = new Map<string, DriverKind>()
  private readonly managedSnapshots = new Map<string, { text: string, changedAtMs: number }>()
  private workspaceId?: string
  private anchorPaneId?: string
  readonly sessionName: string

  constructor(options: HerdrHostOptions = {}) {
    this.sessionName = resolveHerdrSessionName(options.sessionName)
    this.workspaceLabel = options.workspaceLabel ?? 'famlr'
    this.defaultCwd = options.defaultCwd ?? process.cwd()
    this.herdrBin = options.herdrBin ?? 'herdr'
    this.exec = options.exec ?? defaultExecCommand
    this.managedPaneTimings = resolveManagedPaneTimings(Boolean(options.exec), options.managedPaneTimings)
    this.spawnServer = options.spawnServer ?? (options.exec
      ? undefined
      : () => {
          const child = spawn(this.herdrBin, ['--session', this.sessionName, 'server'], {
            cwd: this.defaultCwd,
            detached: true,
            stdio: 'ignore',
          })
          child.unref()
        })
  }

  private async runHerdr(
    arguments_: string[],
    shouldAllowFailure = false,
  ): Promise<{ stdout: string, stderr: string, exitCode: number }> {
    const fullArguments = ['--session', this.sessionName, ...arguments_]
    const result = await this.exec(this.herdrBin, fullArguments, { cwd: this.defaultCwd })
    if (!shouldAllowFailure && result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`
      throw new Error(`herdr --session ${this.sessionName} ${arguments_[0] ?? ''} failed: ${detail}`)
    }
    return result
  }

  private async listWorkspacePanes(workspaceId?: string): Promise<Array<Record<string, unknown>>> {
    const arguments_ = workspaceId !== undefined && workspaceId !== ''
      ? [PANE_COMMAND, 'list', `--${HERDR_WORKSPACE_COMMAND}`, workspaceId]
      : [PANE_COMMAND, 'list']
    const panesResult = await this.runHerdr(arguments_, true)
    return panesResult.exitCode === 0
      ? extractRecordArray(parseJsonSafe(panesResult.stdout), 'panes')
      : []
  }

  private async ensureServerRunning(): Promise<void> {
    if (!this.spawnServer) {
      return
    }
    this.spawnServer()
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await sleep(200)
      const probe = await this.runHerdr([HERDR_WORKSPACE_COMMAND, 'list'], true)
      if (probe.exitCode === 0) {
        return
      }
    }
    throw new Error(`Timed out waiting for herdr --session ${this.sessionName} server to start`)
  }

  private async listWorkspacesWithAutoStart(): Promise<{ stdout: string, stderr: string, exitCode: number }> {
    const first = await this.runHerdr([HERDR_WORKSPACE_COMMAND, 'list'], true)
    if (first.exitCode === 0) {
      return first
    }
    const combined = `${first.stderr}\n${first.stdout}`
    if (!combined.includes('server_not_running') || !this.spawnServer) {
      return first
    }
    await this.ensureServerRunning()
    return this.runHerdr([HERDR_WORKSPACE_COMMAND, 'list'], true)
  }

  private async findExistingSession(): Promise<boolean> {
    const listResult = await this.listWorkspacesWithAutoStart()
    if (listResult.exitCode !== 0) {
      return false
    }
    const wsId = findMatchingWorkspaceId(listResult.stdout, this.workspaceLabel)
    if (wsId === undefined) {
      return false
    }
    const panes = await this.listWorkspacePanes(wsId)
    const firstPaneId = asString(panes[0]?.pane_id ?? panes[0]?.id)
    if (firstPaneId === undefined) {
      return false
    }
    this.workspaceId = wsId
    this.anchorPaneId = firstPaneId
    return true
  }

  private async createSessionWorkspace(): Promise<void> {
    const workspaceResult = await this.runHerdr([
      HERDR_WORKSPACE_COMMAND,
      'create',
      '--label',
      this.workspaceLabel,
      '--cwd',
      this.defaultCwd,
      '--no-focus',
    ])
    const created = parseJsonSafe(workspaceResult.stdout)
    const result = (created?.result as Record<string, unknown> | undefined) ?? created
    const ws = (result?.workspace as Record<string, unknown> | undefined) ?? {}
    const rootPane = (result?.root_pane as Record<string, unknown> | undefined) ?? {}
    this.workspaceId = asString(ws.workspace_id ?? ws.id)
    this.anchorPaneId = asString(rootPane.pane_id ?? rootPane.id)
  }

  private async createAgentPane(spec: EnsureAgentPaneSpec): Promise<string> {
    if (this.workspaceId !== undefined && this.workspaceId !== '') {
      const tabResult = await this.runHerdr(buildCreateTabArguments(spec, this.workspaceId))
      const paneId = extractPaneIdFromResponse(parseJsonSafe(tabResult.stdout))
      if (paneId === undefined) {
        throw new Error(`herdr tab create did not return a pane_id for ${spec.agentName}`)
      }
      return paneId
    }
    const splitResult = await this.runHerdr(buildSplitPaneArguments(spec, this.anchorPaneId))
    const paneId = extractPaneIdFromResponse(parseJsonSafe(splitResult.stdout))
    if (paneId === undefined) {
      throw new Error(`herdr pane split did not return a pane_id for ${spec.agentName}`)
    }
    this.anchorPaneId = paneId
    return paneId
  }

  private async readPaneVisibleText(paneId: string, lines = 40): Promise<string> {
    const result = await this.runHerdr([
      PANE_COMMAND,
      'read',
      paneId,
      SOURCE_FLAG,
      VISIBLE_SOURCE,
      LINES_FLAG,
      String(lines),
      FORMAT_FLAG,
      TEXT_FORMAT,
    ], true)
    return result.exitCode === 0 ? extractTextFromReadResult(result.stdout) : ''
  }

  private async readGateScreen(agentName: string, paneId?: string): Promise<string> {
    const managed = this.managedPanes.get(agentName)
    if (managed) {
      return this.readPaneVisibleText(managed.paneId, 40)
    }
    const visible = await this.runHerdr([
      AGENT_COMMAND,
      'read',
      agentName,
      SOURCE_FLAG,
      VISIBLE_SOURCE,
      FORMAT_FLAG,
      TEXT_FORMAT,
      LINES_FLAG,
      '40',
    ], true)
    if (visible.exitCode === 0) {
      return extractTextFromReadResult(visible.stdout)
    }
    return paneId === undefined ? '' : this.readPaneVisibleText(paneId, 40)
  }

  private async sendGateKeyGroups(agentName: string, keyGroups: string[][], paneId?: string): Promise<void> {
    const isManaged = this.managedPanes.has(agentName)
    for (const [index, group] of keyGroups.entries()) {
      if (index > 0) {
        await sleep(150)
      }
      if (isManaged && paneId !== undefined) {
        await this.runHerdr([PANE_COMMAND, 'send-keys', paneId, ...group])
      }
      else {
        await this.sendKeys(agentName, group)
      }
    }
  }

  private async maybeAcceptTrustPrompt(
    spec: EnsureAgentPaneSpec,
    paneId: string,
    startResult: { stdout: string, stderr: string, exitCode: number },
  ): Promise<boolean> {
    const detail = `${startResult.stderr}\n${startResult.stdout}`
    if (!/agent_not_ready|blocked|timed?\s*out/i.test(detail)) {
      return false
    }
    const accepted = await this.acceptInteractiveGates({ agentName: spec.agentName, kind: spec.kind, paneId })
    return accepted > 0 && await this.isAgentReady(spec.agentName)
  }

  private async acceptInteractiveGates(target: {
    agentName: string
    kind: DriverKind
    paneId?: string
  }): Promise<number> {
    let accepted = 0
    let rawScreen = await this.readGateScreen(target.agentName, target.paneId)
    let gateKey = extractStartupGateKey(rawScreen)
    while (gateKey !== undefined && accepted < MAX_INTERACTIVE_GATES) {
      accepted += 1
      const keyGroups = resolveStartupGateKeys(rawScreen, target.kind)
      await this.sendGateKeyGroups(target.agentName, keyGroups, target.paneId)
      const next = await this.findNextGateScreen(target.agentName, gateKey, target.paneId)
      rawScreen = next?.rawScreen ?? ''
      gateKey = next?.gateKey
    }
    return accepted
  }

  private async findNextGateScreen(
    agentName: string,
    previousGateKey: string,
    paneId?: string,
  ): Promise<{ rawScreen: string, gateKey: string } | undefined> {
    for (let attempt = 0; attempt < GATE_ACCEPT_SETTLE_ATTEMPTS; attempt += 1) {
      if (await this.isAgentReady(agentName)) {
        return undefined
      }
      const rawScreen = await this.readGateScreen(agentName, paneId)
      const gateKey = extractStartupGateKey(rawScreen)
      if (gateKey !== undefined && gateKey !== previousGateKey) {
        return { rawScreen, gateKey }
      }
      await sleep(GATE_ACCEPT_SETTLE_INTERVAL_MS)
    }
    return undefined
  }

  private async isAgentReady(agentName: string): Promise<boolean> {
    const state = await this.getAgentState(agentName)
    return state === AgentPaneStateValue.Idle || state === AgentPaneStateValue.Working
  }

  private async getManagedPaneInfo(agentName: string, entry: ManagedPaneEntry): Promise<PaneInfo | undefined> {
    const panes = await this.listWorkspacePanes(this.workspaceId)
    const matched = panes.find(pane => asString(pane.pane_id ?? pane.id) === entry.paneId)
    if (!matched) {
      this.managedPanes.delete(agentName)
      this.managedSnapshots.delete(entry.paneId)
      return undefined
    }
    const screenText = await this.readPaneVisibleText(entry.paneId, 40)
    const state = resolveManagedPaneState({
      paneRecord: matched,
      screenText,
      snapshots: this.managedSnapshots,
      paneId: entry.paneId,
    })
    return {
      paneId: entry.paneId,
      agentName,
      state,
      cwd: asString(matched.cwd) ?? entry.cwd,
      kind: entry.kind,
      raw: matched,
    }
  }

  private async startManagedPaneAgent(spec: EnsureAgentPaneSpec, paneId: string): Promise<PaneInfo> {
    const runResult = await this.runHerdr([
      PANE_COMMAND,
      'run',
      paneId,
      buildShellCommandLine(spec.kind, spec.args, spec.env),
    ], true)
    if (runResult.exitCode !== 0) {
      await this.closePane(paneId)
      const detail = runResult.stderr.trim() || runResult.stdout.trim() || `exit code ${runResult.exitCode}`
      throw new Error(`herdr --session ${this.sessionName} pane run failed: ${detail}`)
    }
    this.managedPanes.set(spec.agentName, { paneId, kind: spec.kind, cwd: spec.cwd })
    await this.waitForManagedPaneBoot(paneId)
    await this.acceptInteractiveGates({ agentName: spec.agentName, kind: spec.kind, paneId })
    return this.resolveFinalPaneInfo(spec, paneId)
  }

  private async waitForManagedPaneBoot(paneId: string): Promise<void> {
    if (this.managedPaneTimings.bootWaitMs <= 0) {
      return
    }
    const deadline = Date.now() + this.managedPaneTimings.bootWaitMs
    const rawBaseline = await this.readPaneVisibleText(paneId, 40)
    const baseline = rawBaseline.trim()
    if (isManagedPaneBooted(baseline, baseline)) {
      return
    }
    while (Date.now() < deadline) {
      await sleep(this.managedPaneTimings.bootPollMs)
      const screenText = await this.readPaneVisibleText(paneId, 40)
      if (isManagedPaneBooted(screenText, baseline)) {
        return
      }
    }
  }

  private async resolveFinalPaneInfo(spec: EnsureAgentPaneSpec, paneId: string): Promise<PaneInfo> {
    let info = await this.getAgentInfo(spec.agentName)
    if (info?.state === AgentPaneStateValue.Blocked) {
      await this.acceptInteractiveGates({ agentName: spec.agentName, kind: spec.kind, paneId })
      info = await this.getAgentInfo(spec.agentName)
    }
    return info ?? {
      paneId,
      agentName: spec.agentName,
      state: AgentPaneStateValue.Idle,
      cwd: spec.cwd,
      kind: spec.kind,
    }
  }

  private async startNativeAgent(spec: EnsureAgentPaneSpec, paneId: string): Promise<PaneInfo> {
    const startArguments = [AGENT_COMMAND, 'start', spec.agentName, '--kind', spec.kind, '--pane', paneId]
    if (spec.args.length > 0) {
      startArguments.push('--', ...spec.args)
    }
    const startResult = await this.runHerdr(startArguments, true)
    if (startResult.exitCode !== 0) {
      if (isUnsupportedKindError(startResult)) {
        return this.startManagedPaneAgent(spec, paneId)
      }
      if (!(await this.maybeAcceptTrustPrompt(spec, paneId, startResult))) {
        await this.closePane(paneId)
        const detail = startResult.stderr.trim() || startResult.stdout.trim() || `exit code ${startResult.exitCode}`
        throw new Error(`herdr --session ${this.sessionName} agent failed: ${detail}`)
      }
    }
    return this.resolveFinalPaneInfo(spec, paneId)
  }

  async ensureSession(): Promise<void> {
    if (this.workspaceId !== undefined && this.anchorPaneId !== undefined) {
      return
    }
    if (await this.findExistingSession()) {
      return
    }
    await this.createSessionWorkspace()
  }

  async getAgentInfo(agentName: string): Promise<PaneInfo | undefined> {
    const managed = this.managedPanes.get(agentName)
    if (managed) {
      return this.getManagedPaneInfo(agentName, managed)
    }
    const response = await this.runHerdr([AGENT_COMMAND, 'get', agentName], true)
    if (response.exitCode !== 0) {
      return undefined
    }
    const parsed = parseJsonSafe(response.stdout)
    return parsed ? parseAgentInfoFromJson(agentName, parsed) : undefined
  }

  async getAgentState(agentName: string): Promise<AgentPaneState> {
    const info = await this.getAgentInfo(agentName)
    return info ? info.state : AgentPaneStateValue.Missing
  }

  async tryAcceptStartupGate(agentName: string, kind?: DriverKind): Promise<boolean> {
    const resolvedKind = kind ?? this.kindByAgent.get(agentName) ?? DriverKindValue.Claude
    const paneId = this.managedPanes.get(agentName)?.paneId
    const accepted = await this.acceptInteractiveGates({ agentName, kind: resolvedKind, paneId })
    return accepted > 0 && await this.isAgentReady(agentName)
  }

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    this.kindByAgent.set(spec.agentName, spec.kind)
    const existing = await this.getAgentInfo(spec.agentName)
    if (existing && existing.state !== AgentPaneStateValue.Missing) {
      return existing.state === AgentPaneStateValue.Blocked
        ? this.resolveFinalPaneInfo(spec, existing.paneId)
        : existing
    }

    await this.ensureSession()
    const paneId = await this.createAgentPane(spec)
    return HERDR_NATIVE_DRIVER_KINDS.has(spec.kind)
      ? this.startNativeAgent(spec, paneId)
      : this.startManagedPaneAgent(spec, paneId)
  }

  async submitPrompt(agentName: string, text: string): Promise<void> {
    const managed = this.managedPanes.get(agentName)
    if (managed) {
      await this.runHerdr([PANE_COMMAND, 'send-text', managed.paneId, text])
      if (this.managedPaneTimings.submitDelayMs > 0) {
        await sleep(this.managedPaneTimings.submitDelayMs)
      }
      await this.runHerdr([PANE_COMMAND, 'send-keys', managed.paneId, 'Enter'])
      return
    }
    await this.runHerdr([AGENT_COMMAND, 'prompt', agentName, text])
  }

  async sendKeys(agentName: string, keys: string[]): Promise<void> {
    if (keys.length === 0) {
      return
    }
    const managed = this.managedPanes.get(agentName)
    if (managed) {
      await this.runHerdr([PANE_COMMAND, 'send-keys', managed.paneId, ...keys])
      return
    }
    await this.runHerdr([AGENT_COMMAND, 'send-keys', agentName, ...keys])
  }

  async readOutput(agentName: string, lines?: number): Promise<string> {
    const managed = this.managedPanes.get(agentName)
    if (managed) {
      return this.readPaneVisibleText(managed.paneId, lines ?? 80)
    }
    const lineArguments = lines === undefined ? [] : [LINES_FLAG, String(lines)]
    const result = await this.runHerdr([AGENT_COMMAND, 'read', agentName, FORMAT_FLAG, TEXT_FORMAT, ...lineArguments], true)
    if (result.exitCode === 0) {
      return extractTextFromReadResult(result.stdout)
    }
    const visibleFallback = await this.runHerdr([
      AGENT_COMMAND,
      'read',
      agentName,
      SOURCE_FLAG,
      VISIBLE_SOURCE,
      FORMAT_FLAG,
      TEXT_FORMAT,
      ...lineArguments,
    ], true)
    const rawOutput = visibleFallback.exitCode === 0 ? visibleFallback.stdout : result.stdout
    return extractTextFromReadResult(rawOutput)
  }

  async reportMetadata(paneId: string, meta: PaneMetadata): Promise<void> {
    await this.runHerdr(buildReportMetadataArguments(paneId, meta), true)
  }

  async closePane(paneId: string): Promise<void> {
    await this.runHerdr([PANE_COMMAND, 'close', paneId], true)
    this.managedSnapshots.delete(paneId)
    for (const [agentName, entry] of this.managedPanes) {
      if (entry.paneId === paneId) {
        this.managedPanes.delete(agentName)
      }
    }
    if (this.anchorPaneId === paneId) {
      this.anchorPaneId = undefined
    }
  }

  attachCommand(agentName: string): string[] {
    if (this.managedPanes.has(agentName)) {
      return [this.herdrBin, '--session', this.sessionName, 'attach']
    }
    return [this.herdrBin, '--session', this.sessionName, AGENT_COMMAND, 'attach', agentName]
  }
}
