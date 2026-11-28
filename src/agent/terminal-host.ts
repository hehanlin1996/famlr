import { execFile, spawn } from 'node:child_process'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type AgentPaneState = 'idle' | 'working' | 'blocked' | 'done' | 'missing' | 'unknown'

export interface PaneInfo {
  paneId: string
  agentName?: string
  state: AgentPaneState
  cwd?: string
  kind?: string
  sessionId?: string
  raw?: unknown
}

export interface EnsureAgentPaneSpec {
  agentName: string
  kind: 'claude' | 'codex' | 'agy'
  cwd: string
  args: string[]
  env?: Record<string, string>
  label?: string
}

export interface PaneMetadata {
  title?: string
  displayAgent?: string
  stateLabels?: Record<string, string>
  tokens?: Record<string, string>
}

export interface TerminalHost {
  ensureSession: () => Promise<void>
  ensureAgentPane: (spec: EnsureAgentPaneSpec) => Promise<PaneInfo>
  getAgentState: (agentName: string) => Promise<AgentPaneState>
  getAgentInfo?: (agentName: string) => Promise<PaneInfo | undefined>
  submitPrompt: (agentName: string, text: string) => Promise<void>
  sendKeys: (agentName: string, keys: string[]) => Promise<void>
  readOutput: (agentName: string, lines?: number) => Promise<string>
  reportMetadata: (paneId: string, meta: PaneMetadata) => Promise<void>
  closePane: (paneId: string) => Promise<void>
  attachCommand: (agentName: string) => string[]
}

export type ExecCommandFunction = (
  command: string,
  arguments_: string[],
  options?: { cwd?: string, timeoutMs?: number },
) => Promise<{ stdout: string, stderr: string, exitCode: number }>

export interface HerdrHostOptions {
  sessionName?: string
  workspaceLabel?: string
  defaultCwd?: string
  herdrBin?: string
  exec?: ExecCommandFunction
  spawnServer?: () => void
}

const VALID_STATES = new Set<AgentPaneState>(['idle', 'working', 'blocked', 'done', 'missing', 'unknown'])

function normalizePaneState(value: unknown): AgentPaneState {
  if (typeof value === 'string' && VALID_STATES.has(value as AgentPaneState)) {
    return value as AgentPaneState
  }
  return 'unknown'
}

function parseJsonSafe(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (!trimmed)
    return undefined
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
  }
  catch {
    return undefined
  }
}

function extractRecordArray(
  parsed: Record<string, unknown> | undefined,
  arrayKey: string,
): Array<Record<string, unknown>> {
  const result = (parsed?.result as Record<string, unknown> | undefined) ?? parsed
  if (Array.isArray(result)) {
    return result as Array<Record<string, unknown>>
  }
  const nested = result?.[arrayKey]
  return Array.isArray(nested) ? (nested as Array<Record<string, unknown>>) : []
}

function extractOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function extractAgentSessionId(agent: Record<string, unknown>): string | undefined {
  const session = agent.agent_session
  const nested = typeof session === 'object' && session !== null
    ? (session as Record<string, unknown>).value
    : undefined
  return extractOptionalString(nested ?? agent.session_id ?? agent.sessionId)
}

function parseAgentInfoFromJson(agentName: string, parsed: Record<string, unknown>): PaneInfo | undefined {
  const result = (parsed.result as Record<string, unknown> | undefined) ?? parsed
  const agent = (result.agent as Record<string, unknown> | undefined) ?? result
  const paneId = extractOptionalString(agent.pane_id ?? result.pane_id)
  if (paneId === undefined) {
    return undefined
  }
  return {
    paneId,
    agentName: extractOptionalString(agent.name) ?? agentName,
    state: normalizePaneState(agent.agent_status ?? agent.state ?? agent.status),
    cwd: extractOptionalString(agent.cwd),
    kind: extractOptionalString(agent.agent ?? agent.kind),
    sessionId: extractAgentSessionId(agent),
    raw: parsed,
  }
}

function extractPaneIdFromResponse(parsed: Record<string, unknown> | undefined): string | undefined {
  const body = (parsed?.result as Record<string, unknown> | undefined) ?? parsed
  const rootPane = (body?.root_pane as Record<string, unknown> | undefined) ?? (body?.pane as Record<string, unknown> | undefined) ?? body
  return extractOptionalString(rootPane?.pane_id ?? rootPane?.id)
}

async function defaultExec(
  command: string,
  arguments_: string[],
  options?: { cwd?: string, timeoutMs?: number },
): Promise<{ stdout: string, stderr: string, exitCode: number }> {
  try {
    const result = await execFileAsync(command, arguments_, {
      cwd: options?.cwd,
      timeout: options?.timeoutMs ?? 40_000,
      maxBuffer: 4 * 1024 * 1024,
    })
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', exitCode: 0 }
  }
  catch (error: unknown) {
    const execError = error as { stdout?: string, stderr?: string, code?: number | string }
    return {
      stdout: execError.stdout ?? '',
      stderr: execError.stderr ?? '',
      exitCode: typeof execError.code === 'number' ? execError.code : 1,
    }
  }
}

/**
 * Resolves the Herdr session name from an explicit override, `FAMLR_HERDR_SESSION`, or `'famlr'`.
 */
export function resolveHerdrSessionName(explicit?: string): string {
  const fromExplicit = explicit?.trim()
  if (fromExplicit !== undefined && fromExplicit !== '') {
    return fromExplicit
  }
  const fromEnvironment = process.env.FAMLR_HERDR_SESSION?.trim()
  if (fromEnvironment !== undefined && fromEnvironment !== '') {
    return fromEnvironment
  }
  return 'famlr'
}

/**
 * TerminalHost backed by `herdr --session <sessionName>` (default `'famlr'`).
 * Never inspects or mutates the user's default Herdr session.
 */
export class HerdrHost implements TerminalHost {
  private readonly workspaceLabel: string
  private readonly defaultCwd: string
  private readonly herdrBin: string
  private readonly exec: ExecCommandFunction
  private readonly spawnServer?: () => void
  private workspaceId?: string
  private anchorPaneId?: string
  readonly sessionName: string

  constructor(options: HerdrHostOptions = {}) {
    this.sessionName = resolveHerdrSessionName(options.sessionName)
    this.workspaceLabel = options.workspaceLabel ?? 'famlr'
    this.defaultCwd = options.defaultCwd ?? process.cwd()
    this.herdrBin = options.herdrBin ?? 'herdr'
    this.exec = options.exec ?? defaultExec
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

  private async runHerdr(arguments_: string[], shouldAllowFailure = false): Promise<{ stdout: string, stderr: string, exitCode: number }> {
    const fullArguments = ['--session', this.sessionName, ...arguments_]
    const result = await this.exec(this.herdrBin, fullArguments, { cwd: this.defaultCwd })
    if (!shouldAllowFailure && result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`
      throw new Error(`herdr --session ${this.sessionName} ${arguments_[0] ?? ''} failed: ${detail}`)
    }
    return result
  }

  private async findFirstPaneId(workspaceId: string): Promise<string | undefined> {
    const panesResult = await this.runHerdr(['pane', 'list', '--workspace', workspaceId], true)
    if (panesResult.exitCode !== 0) {
      return undefined
    }
    const panes = extractRecordArray(parseJsonSafe(panesResult.stdout), 'panes')
    return extractOptionalString(panes[0]?.pane_id ?? panes[0]?.id)
  }

  private async ensureServerRunning(): Promise<void> {
    if (!this.spawnServer) {
      return
    }
    this.spawnServer()
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await delay(200)
      const probe = await this.runHerdr(['workspace', 'list'], true)
      if (probe.exitCode === 0) {
        return
      }
    }
    throw new Error(`Timed out waiting for herdr --session ${this.sessionName} server to start`)
  }

  private async listWorkspacesWithAutoStart(): Promise<{ stdout: string, stderr: string, exitCode: number }> {
    const first = await this.runHerdr(['workspace', 'list'], true)
    if (first.exitCode === 0) {
      return first
    }
    const combined = `${first.stderr}\n${first.stdout}`
    if (!combined.includes('server_not_running') || !this.spawnServer) {
      return first
    }
    await this.ensureServerRunning()
    return this.runHerdr(['workspace', 'list'], true)
  }

  private async findExistingSession(): Promise<boolean> {
    const listResult = await this.listWorkspacesWithAutoStart()
    if (listResult.exitCode !== 0) {
      return false
    }
    const workspaces = extractRecordArray(parseJsonSafe(listResult.stdout), 'workspaces')
    const match = workspaces.find(w => w.label === this.workspaceLabel) ?? workspaces[0]
    const wsId = extractOptionalString(match?.workspace_id ?? match?.id)
    if (wsId === undefined) {
      return false
    }
    this.workspaceId = wsId
    const firstPaneId = await this.findFirstPaneId(wsId)
    if (firstPaneId === undefined) {
      return false
    }
    this.anchorPaneId = firstPaneId
    return true
  }

  private async createSessionWorkspace(): Promise<void> {
    const workspaceResult = await this.runHerdr([
      'workspace',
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
    this.workspaceId = extractOptionalString(ws.workspace_id ?? ws.id)
    this.anchorPaneId = extractOptionalString(rootPane.pane_id ?? rootPane.id)
  }

  private buildSplitArguments(spec: EnsureAgentPaneSpec): string[] {
    const splitArguments = ['pane', 'split', '--direction', 'right', '--cwd', spec.cwd, '--no-focus']
    if (this.anchorPaneId !== undefined && this.anchorPaneId !== '') {
      splitArguments.push('--pane', this.anchorPaneId)
    }
    if (spec.env) {
      for (const [k, v] of Object.entries(spec.env)) {
        splitArguments.push('--env', `${k}=${v}`)
      }
    }
    return splitArguments
  }

  private async splitPane(spec: EnsureAgentPaneSpec): Promise<string> {
    const splitResult = await this.runHerdr(this.buildSplitArguments(spec))
    const splitParsed = parseJsonSafe(splitResult.stdout)
    const splitBody = (splitParsed?.result as Record<string, unknown> | undefined) ?? splitParsed
    const paneObject = (splitBody?.pane as Record<string, unknown> | undefined) ?? splitBody
    const paneId = extractOptionalString(paneObject?.pane_id ?? paneObject?.id)
    if (paneId === undefined) {
      throw new Error(`herdr pane split did not return a pane_id for ${spec.agentName}`)
    }
    this.anchorPaneId = paneId
    return paneId
  }

  private buildTabCreateArguments(spec: EnsureAgentPaneSpec): string[] {
    const arguments_ = ['tab', 'create', '--workspace', this.workspaceId ?? '', '--cwd', spec.cwd, '--label', spec.agentName, '--no-focus']
    if (spec.env) {
      for (const [k, v] of Object.entries(spec.env)) {
        arguments_.push('--env', `${k}=${v}`)
      }
    }
    return arguments_
  }

  private async createTabPane(spec: EnsureAgentPaneSpec): Promise<string> {
    const tabResult = await this.runHerdr(this.buildTabCreateArguments(spec))
    const paneId = extractPaneIdFromResponse(parseJsonSafe(tabResult.stdout))
    if (paneId === undefined) {
      throw new Error(`herdr tab create did not return a pane_id for ${spec.agentName}`)
    }
    return paneId
  }

  private async createAgentPane(spec: EnsureAgentPaneSpec): Promise<string> {
    if (this.workspaceId !== undefined && this.workspaceId !== '') {
      return this.createTabPane(spec)
    }
    return this.splitPane(spec)
  }

  private async maybeAcceptTrustPrompt(
    spec: EnsureAgentPaneSpec,
    startResult: { stdout: string, stderr: string, exitCode: number },
  ): Promise<boolean> {
    if (spec.kind !== 'claude' && spec.kind !== 'agy') {
      return false
    }
    const detail = `${startResult.stderr}\n${startResult.stdout}`
    if (!/agent_not_ready|blocked/i.test(detail)) {
      return false
    }
    const rawOutput = await this.readOutput(spec.agentName, 40)
    const output = rawOutput.replaceAll(/\s+/g, ' ')
    if (!/trust this folder|trust the contents of this project|Quick safety check/i.test(output)) {
      return false
    }
    if (spec.kind === 'claude') {
      await this.sendKeys(spec.agentName, ['Down'])
      await delay(150)
    }
    await this.sendKeys(spec.agentName, ['Enter'])
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await delay(300)
      const state = await this.getAgentState(spec.agentName)
      if (state === 'idle' || state === 'working') {
        return true
      }
    }
    return false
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
    const response = await this.runHerdr(['agent', 'get', agentName], true)
    if (response.exitCode !== 0) {
      return undefined
    }
    const parsed = parseJsonSafe(response.stdout)
    if (!parsed) {
      return undefined
    }
    return parseAgentInfoFromJson(agentName, parsed)
  }

  async getAgentState(agentName: string): Promise<AgentPaneState> {
    const info = await this.getAgentInfo(agentName)
    return info ? info.state : 'missing'
  }

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    const existing = await this.getAgentInfo(spec.agentName)
    if (existing && existing.state !== 'missing') {
      return existing
    }

    await this.ensureSession()
    const paneId = await this.createAgentPane(spec)

    const startArguments = ['agent', 'start', spec.agentName, '--kind', spec.kind, '--pane', paneId]
    if (spec.args.length > 0) {
      startArguments.push('--', ...spec.args)
    }
    const startResult = await this.runHerdr(startArguments, true)
    if (startResult.exitCode !== 0 && !(await this.maybeAcceptTrustPrompt(spec, startResult))) {
      await this.closePane(paneId)
      const detail = startResult.stderr.trim() || startResult.stdout.trim() || `exit code ${startResult.exitCode}`
      throw new Error(`herdr --session ${this.sessionName} agent failed: ${detail}`)
    }

    return (await this.getAgentInfo(spec.agentName)) ?? {
      paneId,
      agentName: spec.agentName,
      state: 'idle',
      cwd: spec.cwd,
      kind: spec.kind,
    }
  }

  async submitPrompt(agentName: string, text: string): Promise<void> {
    await this.runHerdr(['agent', 'prompt', agentName, text])
  }

  async sendKeys(agentName: string, keys: string[]): Promise<void> {
    if (keys.length === 0)
      return
    await this.runHerdr(['agent', 'send-keys', agentName, ...keys])
  }

  async readOutput(agentName: string, lines?: number): Promise<string> {
    const arguments_ = ['agent', 'read', agentName, '--format', 'text']
    if (lines !== undefined) {
      arguments_.push('--lines', String(lines))
    }
    const result = await this.runHerdr(arguments_, true)
    const parsed = parseJsonSafe(result.stdout)
    if (parsed) {
      const body = (parsed.result as Record<string, unknown> | undefined) ?? parsed
      if (typeof body.text === 'string')
        return body.text
      if (typeof body.output === 'string')
        return body.output
    }
    return result.stdout
  }

  async reportMetadata(paneId: string, meta: PaneMetadata): Promise<void> {
    const arguments_ = ['pane', 'report-metadata', '--source', 'famlr', paneId]
    if (meta.title !== undefined && meta.title !== '') {
      arguments_.push('--title', meta.title)
    }
    if (meta.displayAgent !== undefined && meta.displayAgent !== '') {
      arguments_.push('--display-agent', meta.displayAgent)
    }
    if (meta.stateLabels) {
      for (const [k, v] of Object.entries(meta.stateLabels)) {
        arguments_.push('--state-label', `${k}=${v}`)
      }
    }
    if (meta.tokens) {
      for (const [k, v] of Object.entries(meta.tokens)) {
        arguments_.push('--token', `${k}=${v}`)
      }
    }
    await this.runHerdr(arguments_, true)
  }

  async closePane(paneId: string): Promise<void> {
    await this.runHerdr(['pane', 'close', paneId], true)
    if (this.anchorPaneId === paneId) {
      this.anchorPaneId = undefined
    }
  }

  attachCommand(agentName: string): string[] {
    return [this.herdrBin, '--session', this.sessionName, 'agent', 'attach', agentName]
  }
}
