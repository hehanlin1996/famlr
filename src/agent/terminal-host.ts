import { execFile } from 'node:child_process'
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
  kind: 'claude' | 'codex'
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
  ensureSession(): Promise<void>
  ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo>
  getAgentState(agentName: string): Promise<AgentPaneState>
  getAgentInfo?(agentName: string): Promise<PaneInfo | undefined>
  submitPrompt(agentName: string, text: string): Promise<void>
  sendKeys(agentName: string, keys: string[]): Promise<void>
  readOutput(agentName: string, lines?: number): Promise<string>
  reportMetadata(paneId: string, meta: PaneMetadata): Promise<void>
  closePane(paneId: string): Promise<void>
  attachCommand(agentName: string): string[]
}

export type ExecCommandFn = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>

export interface HerdrHostOptions {
  sessionName?: string
  workspaceLabel?: string
  defaultCwd?: string
  herdrBin?: string
  exec?: ExecCommandFn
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
  if (!trimmed) return undefined
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

async function defaultExec(
  cmd: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const res = await execFileAsync(cmd, args, {
      cwd: opts?.cwd,
      timeout: opts?.timeoutMs ?? 40_000,
      maxBuffer: 4 * 1024 * 1024,
    })
    return { stdout: res.stdout ?? '', stderr: res.stderr ?? '', exitCode: 0 }
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string }
    return {
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
      exitCode: typeof e.code === 'number' ? e.code : 1,
    }
  }
}

/**
 * TerminalHost backed by `herdr --session <sessionName>` (default `'famlr'`).
 * Never inspects or mutates the user's default Herdr session.
 */
export class HerdrHost implements TerminalHost {
  readonly sessionName: string
  private readonly workspaceLabel: string
  private readonly defaultCwd: string
  private readonly herdrBin: string
  private readonly exec: ExecCommandFn
  private workspaceId?: string
  private anchorPaneId?: string

  constructor(opts: HerdrHostOptions = {}) {
    this.sessionName = opts.sessionName ?? 'famlr'
    this.workspaceLabel = opts.workspaceLabel ?? 'famlr'
    this.defaultCwd = opts.defaultCwd ?? process.cwd()
    this.herdrBin = opts.herdrBin ?? 'herdr'
    this.exec = opts.exec ?? defaultExec
  }

  private async runHerdr(args: string[], allowFailure = false): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const fullArgs = ['--session', this.sessionName, ...args]
    const res = await this.exec(this.herdrBin, fullArgs, { cwd: this.defaultCwd })
    if (!allowFailure && res.exitCode !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`
      throw new Error(`herdr --session ${this.sessionName} ${args[0] ?? ''} failed: ${detail}`)
    }
    return res
  }

  async ensureSession(): Promise<void> {
    if (this.workspaceId && this.anchorPaneId) {
      return
    }

    const listRes = await this.runHerdr(['workspace', 'list'], true)
    if (listRes.exitCode === 0) {
      const parsed = parseJsonSafe(listRes.stdout)
      const result = (parsed?.result as Record<string, unknown> | undefined) ?? parsed
      const workspaces = Array.isArray(result)
        ? (result as Array<Record<string, unknown>>)
        : Array.isArray(result?.workspaces)
          ? (result.workspaces as Array<Record<string, unknown>>)
          : []
      const match = workspaces.find((w) => w.label === this.workspaceLabel) ?? workspaces[0]
      if (match) {
        const wsId = (match.workspace_id ?? match.id) as string | undefined
        if (wsId) {
          this.workspaceId = wsId
          const panesRes = await this.runHerdr(['pane', 'list', '--workspace', wsId], true)
          if (panesRes.exitCode === 0) {
            const pParsed = parseJsonSafe(panesRes.stdout)
            const pResult = (pParsed?.result as Record<string, unknown> | undefined) ?? pParsed
            const panes = Array.isArray(pResult)
              ? (pResult as Array<Record<string, unknown>>)
              : Array.isArray(pResult?.panes)
                ? (pResult.panes as Array<Record<string, unknown>>)
                : []
            const firstPaneId = (panes[0]?.pane_id ?? panes[0]?.id) as string | undefined
            if (firstPaneId) {
              this.anchorPaneId = firstPaneId
              return
            }
          }
        }
      }
    }

    const createRes = await this.runHerdr([
      'workspace',
      'create',
      '--label',
      this.workspaceLabel,
      '--cwd',
      this.defaultCwd,
      '--no-focus',
    ])
    const created = parseJsonSafe(createRes.stdout)
    const result = (created?.result as Record<string, unknown> | undefined) ?? created
    const ws = (result?.workspace as Record<string, unknown> | undefined) ?? {}
    const rootPane = (result?.root_pane as Record<string, unknown> | undefined) ?? {}
    this.workspaceId = (ws.workspace_id ?? ws.id) as string | undefined
    this.anchorPaneId = (rootPane.pane_id ?? rootPane.id) as string | undefined
  }

  async getAgentInfo(agentName: string): Promise<PaneInfo | undefined> {
    const res = await this.runHerdr(['agent', 'get', agentName], true)
    if (res.exitCode !== 0) {
      return undefined
    }
    const parsed = parseJsonSafe(res.stdout)
    if (!parsed) {
      return undefined
    }
    const result = (parsed.result as Record<string, unknown> | undefined) ?? parsed
    const agent = (result.agent as Record<string, unknown> | undefined) ?? result
    const paneId = (agent.pane_id ?? result.pane_id ?? '') as string
    if (!paneId) {
      return undefined
    }
    return {
      paneId,
      agentName: (agent.name ?? agentName) as string,
      state: normalizePaneState(agent.state ?? agent.status),
      cwd: agent.cwd as string | undefined,
      kind: agent.kind as string | undefined,
      sessionId: (agent.session_id ?? agent.sessionId) as string | undefined,
      raw: parsed,
    }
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

    const splitArgs = ['pane', 'split', '--direction', 'right', '--cwd', spec.cwd, '--no-focus']
    if (this.anchorPaneId) {
      splitArgs.push('--pane', this.anchorPaneId)
    }
    if (spec.env) {
      for (const [k, v] of Object.entries(spec.env)) {
        splitArgs.push('--env', `${k}=${v}`)
      }
    }

    const splitRes = await this.runHerdr(splitArgs)
    const splitParsed = parseJsonSafe(splitRes.stdout)
    const splitResult = (splitParsed?.result as Record<string, unknown> | undefined) ?? splitParsed
    const paneObj = (splitResult?.pane as Record<string, unknown> | undefined) ?? splitResult
    const paneId = (paneObj?.pane_id ?? paneObj?.id) as string | undefined
    if (!paneId) {
      throw new Error(`herdr pane split did not return a pane_id for ${spec.agentName}`)
    }
    this.anchorPaneId = paneId

    const startArgs = ['agent', 'start', spec.agentName, '--kind', spec.kind, '--pane', paneId]
    if (spec.args.length > 0) {
      startArgs.push('--', ...spec.args)
    }
    await this.runHerdr(startArgs)

    const info = await this.getAgentInfo(spec.agentName)
    if (info) {
      return info
    }
    return {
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
    if (keys.length === 0) return
    await this.runHerdr(['agent', 'send-keys', agentName, ...keys])
  }

  async readOutput(agentName: string, lines?: number): Promise<string> {
    const args = ['agent', 'read', agentName, '--format', 'text']
    if (lines !== undefined) {
      args.push('--lines', String(lines))
    }
    const res = await this.runHerdr(args, true)
    const parsed = parseJsonSafe(res.stdout)
    if (parsed) {
      const result = (parsed.result as Record<string, unknown> | undefined) ?? parsed
      if (typeof result.text === 'string') return result.text
      if (typeof result.output === 'string') return result.output
    }
    return res.stdout
  }

  async reportMetadata(paneId: string, meta: PaneMetadata): Promise<void> {
    const args = ['pane', 'report-metadata', '--source', 'famlr', paneId]
    if (meta.title) {
      args.push('--title', meta.title)
    }
    if (meta.displayAgent) {
      args.push('--display-agent', meta.displayAgent)
    }
    if (meta.stateLabels) {
      for (const [k, v] of Object.entries(meta.stateLabels)) {
        args.push('--state-label', `${k}=${v}`)
      }
    }
    if (meta.tokens) {
      for (const [k, v] of Object.entries(meta.tokens)) {
        args.push('--token', `${k}=${v}`)
      }
    }
    await this.runHerdr(args, true)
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
