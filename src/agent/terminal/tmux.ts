import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  ExecCommandFunction,
  PaneInfo,
  PaneMetadata,
  TerminalHost,
} from './types.ts'
import process from 'node:process'
import { AgentPaneStateValue } from '../../shared/constants.ts'
import { resolveHerdrSessionName } from '../../shared/runtime.ts'
import { defaultExecCommand } from './types.ts'

const PROMPT_MARKER_PATTERN = /(?:^|\n)[^\n]*[>$❯#%]\s*$/
const DEFAULT_QUIESCENCE_MS = 3000
const SELECT_PANE_CMD = 'select-pane'
const CAPTURE_PANE_CMD = 'capture-pane'

export interface TmuxHostOptions {
  sessionName?: string
  defaultCwd?: string
  tmuxBin?: string
  quiescenceMs?: number
  now?: () => number
  exec?: ExecCommandFunction
}

function shellQuote(argument: string): string {
  const escaped = argument.replaceAll('\'', String.raw`'\''`)
  return `'${escaped}'`
}

function buildTmuxCommandString(spec: EnsureAgentPaneSpec): string {
  const environmentPrefix = Object.entries(spec.env ?? {}).map(([k, v]) => `${k}=${shellQuote(v)}`)
  const commandParts = [spec.kind, ...spec.args].map(part => shellQuote(part))
  return [...environmentPrefix, ...commandParts].join(' ')
}

/**
 * TerminalHost backed by `tmux` with heuristic output-quiescence state detection.
 */
export class TmuxHost implements TerminalHost {
  private readonly sessionName: string
  private readonly defaultCwd: string
  private readonly tmuxBin: string
  private readonly quiescenceMs: number
  private readonly now: () => number
  private readonly exec: ExecCommandFunction
  private readonly paneByAgent = new Map<string, string>()
  private readonly outputSnapshot = new Map<string, { text: string, changedAtMs: number }>()

  constructor(options: TmuxHostOptions = {}) {
    this.sessionName = resolveHerdrSessionName(options.sessionName)
    this.defaultCwd = options.defaultCwd ?? process.cwd()
    this.tmuxBin = options.tmuxBin ?? 'tmux'
    this.quiescenceMs = options.quiescenceMs ?? DEFAULT_QUIESCENCE_MS
    this.now = options.now ?? (() => Date.now())
    this.exec = options.exec ?? defaultExecCommand
  }

  private async runTmux(
    arguments_: string[],
    shouldAllowFailure = false,
  ): Promise<{ stdout: string, stderr: string, exitCode: number }> {
    const result = await this.exec(this.tmuxBin, arguments_, { cwd: this.defaultCwd })
    if (!shouldAllowFailure && result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`
      throw new Error(`tmux ${arguments_[0] ?? ''} failed: ${detail}`)
    }
    return result
  }

  private async findPaneIdByAgent(agentName: string): Promise<string | undefined> {
    const cached = this.paneByAgent.get(agentName)
    const listResult = await this.runTmux(
      ['list-panes', '-s', '-t', this.sessionName, '-F', '#{pane_id}\t#{pane_title}'],
      true,
    )
    if (listResult.exitCode !== 0) {
      return undefined
    }
    const rows = listResult.stdout
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [paneId, title] = line.split('\t', 2)
        return { paneId: paneId ?? '', title: title ?? '' }
      })

    const matchedByTitle = rows.find(row => row.title === agentName)
    if (matchedByTitle && matchedByTitle.paneId !== '') {
      this.paneByAgent.set(agentName, matchedByTitle.paneId)
      return matchedByTitle.paneId
    }
    if (cached !== undefined && rows.some(row => row.paneId === cached)) {
      return cached
    }
    this.paneByAgent.delete(agentName)
    return undefined
  }

  async ensureSession(): Promise<void> {
    const sessionProbe = await this.runTmux(['has-session', '-t', this.sessionName], true)
    if (sessionProbe.exitCode === 0) {
      return
    }
    await this.runTmux(['new-session', '-d', '-s', this.sessionName, '-c', this.defaultCwd])
  }

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    await this.ensureSession()
    const existingPaneId = await this.findPaneIdByAgent(spec.agentName)
    if (existingPaneId !== undefined) {
      return {
        paneId: existingPaneId,
        agentName: spec.agentName,
        state: await this.getAgentState(spec.agentName),
        cwd: spec.cwd,
        kind: spec.kind,
      }
    }

    const command = buildTmuxCommandString(spec)
    const created = await this.runTmux([
      'new-window',
      '-d',
      '-P',
      '-F',
      '#{pane_id}',
      '-t',
      this.sessionName,
      '-n',
      spec.agentName,
      '-c',
      spec.cwd,
      command,
    ])
    const firstLine = created.stdout.trim().split('\n', 1)[0] ?? ''
    const paneId = firstLine.trim()
    if (paneId === '') {
      throw new Error(`tmux new-window did not return a pane_id for ${spec.agentName}`)
    }
    this.paneByAgent.set(spec.agentName, paneId)
    await this.runTmux([SELECT_PANE_CMD, '-t', paneId, '-T', spec.agentName], true)

    return {
      paneId,
      agentName: spec.agentName,
      state: AgentPaneStateValue.Idle,
      cwd: spec.cwd,
      kind: spec.kind,
    }
  }

  async getAgentInfo(agentName: string): Promise<PaneInfo | undefined> {
    const paneId = await this.findPaneIdByAgent(agentName)
    if (paneId === undefined) {
      return undefined
    }
    const state = await this.getAgentState(agentName)
    return { paneId, agentName, state }
  }

  async getAgentState(agentName: string): Promise<AgentPaneState> {
    const paneId = await this.findPaneIdByAgent(agentName)
    if (paneId === undefined) {
      return AgentPaneStateValue.Missing
    }
    const capture = await this.runTmux([CAPTURE_PANE_CMD, '-p', '-t', paneId, '-S', '-40'], true)
    if (capture.exitCode !== 0) {
      return AgentPaneStateValue.Unknown
    }
    const currentText = capture.stdout
    const previous = this.outputSnapshot.get(paneId)
    const currentMs = this.now()

    if (!previous || previous.text !== currentText) {
      this.outputSnapshot.set(paneId, { text: currentText, changedAtMs: currentMs })
      if (!previous && PROMPT_MARKER_PATTERN.test(currentText)) {
        return AgentPaneStateValue.Idle
      }
      return AgentPaneStateValue.Working
    }

    if (currentMs - previous.changedAtMs >= this.quiescenceMs || PROMPT_MARKER_PATTERN.test(currentText)) {
      return AgentPaneStateValue.Idle
    }
    return AgentPaneStateValue.Working
  }

  async submitPrompt(agentName: string, text: string): Promise<void> {
    const paneId = await this.findPaneIdByAgent(agentName)
    if (paneId === undefined) {
      throw new Error(`Tmux pane not found for agent ${agentName}`)
    }
    await this.runTmux(['send-keys', '-t', paneId, '-l', text])
    await this.runTmux(['send-keys', '-t', paneId, 'Enter'])
  }

  async sendKeys(agentName: string, keys: string[]): Promise<void> {
    if (keys.length === 0) {
      return
    }
    const paneId = await this.findPaneIdByAgent(agentName)
    if (paneId === undefined) {
      throw new Error(`Tmux pane not found for agent ${agentName}`)
    }
    await this.runTmux(['send-keys', '-t', paneId, ...keys])
  }

  async readOutput(agentName: string, lines = 80): Promise<string> {
    const paneId = await this.findPaneIdByAgent(agentName)
    if (paneId === undefined) {
      return ''
    }
    const result = await this.runTmux([CAPTURE_PANE_CMD, '-p', '-t', paneId, '-S', `-${Math.max(1, lines)}`], true)
    return result.stdout
  }

  async reportMetadata(paneId: string, meta: PaneMetadata): Promise<void> {
    if (meta.title !== undefined && meta.title !== '') {
      await this.runTmux([SELECT_PANE_CMD, '-t', paneId, '-T', meta.title], true)
    }
  }

  async closePane(paneId: string): Promise<void> {
    await this.runTmux(['kill-pane', '-t', paneId], true)
    this.outputSnapshot.delete(paneId)
    for (const [agentName, mappedPaneId] of this.paneByAgent) {
      if (mappedPaneId === paneId) {
        this.paneByAgent.delete(agentName)
      }
    }
  }

  attachCommand(_agentName: string): string[] {
    return [this.tmuxBin, 'attach-session', '-t', this.sessionName]
  }
}
