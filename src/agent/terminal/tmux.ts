import type { DriverKind } from '../drivers/index.ts'
import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  ExecCommandFunction,
  PaneInfo,
  PaneMetadata,
  TerminalHost,
} from './types.ts'
import process from 'node:process'
import { AgentPaneStateValue, DriverKindValue } from '../../shared/constants.ts'
import { resolveHerdrSessionName, sleep } from '../../shared/runtime.ts'
import {
  extractStartupGateKey,
  isInteractiveStartupGate,
  MAX_INTERACTIVE_GATES,
  resolveStartupGateKeys,
} from './startup-gates.ts'
import { buildShellCommandLine, defaultExecCommand } from './types.ts'

const PROMPT_MARKER_PATTERN = /(?:^|\n)[^\n]*[>$❯#%]\s*$/
const DEFAULT_QUIESCENCE_MS = 3000
const SELECT_PANE_CMD = 'select-pane'
const CAPTURE_PANE_CMD = 'capture-pane'
const TMUX_GATE_SETTLE_ATTEMPTS = 20
const TMUX_GATE_SETTLE_INTERVAL_MS = 100

export interface TmuxHostOptions {
  sessionName?: string
  defaultCwd?: string
  tmuxBin?: string
  quiescenceMs?: number
  now?: () => number
  exec?: ExecCommandFunction
}

/**
 * TerminalHost backed by `tmux` with heuristic output-quiescence and startup-gate detection.
 */
export class TmuxHost implements TerminalHost {
  private readonly sessionName: string
  private readonly defaultCwd: string
  private readonly tmuxBin: string
  private readonly quiescenceMs: number
  private readonly now: () => number
  private readonly exec: ExecCommandFunction
  private readonly paneByAgent = new Map<string, string>()
  private readonly kindByAgent = new Map<string, DriverKind>()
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

  private async sendGateKeyGroups(agentName: string, keyGroups: string[][]): Promise<void> {
    for (const [index, group] of keyGroups.entries()) {
      if (index > 0) {
        await sleep(100)
      }
      await this.sendKeys(agentName, group)
    }
  }

  private async waitForNextTmuxGate(
    agentName: string,
    previousGateKey: string,
  ): Promise<{ rawScreen: string, gateKey: string } | undefined> {
    for (let attempt = 0; attempt < TMUX_GATE_SETTLE_ATTEMPTS; attempt += 1) {
      const rawScreen = await this.readOutput(agentName, 40)
      const gateKey = extractStartupGateKey(rawScreen)
      if (gateKey === undefined) {
        return undefined
      }
      if (gateKey !== previousGateKey) {
        return { rawScreen, gateKey }
      }
      await sleep(TMUX_GATE_SETTLE_INTERVAL_MS)
    }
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
    this.kindByAgent.set(spec.agentName, spec.kind)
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

    const command = buildShellCommandLine(spec.kind, spec.args, spec.env)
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

    if (isInteractiveStartupGate(currentText)) {
      this.outputSnapshot.set(paneId, { text: currentText, changedAtMs: currentMs })
      return AgentPaneStateValue.Blocked
    }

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

  async tryAcceptStartupGate(agentName: string, kind?: DriverKind): Promise<boolean> {
    const resolvedKind = kind ?? this.kindByAgent.get(agentName) ?? DriverKindValue.Claude
    let accepted = 0
    let rawScreen = await this.readOutput(agentName, 40)
    let gateKey = extractStartupGateKey(rawScreen)

    while (gateKey !== undefined && accepted < MAX_INTERACTIVE_GATES) {
      accepted += 1
      await this.sendGateKeyGroups(agentName, resolveStartupGateKeys(rawScreen, resolvedKind))
      const next = await this.waitForNextTmuxGate(agentName, gateKey)
      rawScreen = next?.rawScreen ?? ''
      gateKey = next?.gateKey
    }

    if (accepted === 0) {
      return false
    }
    const finalScreen = await this.readOutput(agentName, 40)
    return !isInteractiveStartupGate(finalScreen)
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
      if (mappedPaneId !== paneId) {
        continue
      }
      this.paneByAgent.delete(agentName)
      this.kindByAgent.delete(agentName)
    }
  }

  attachCommand(_agentName: string): string[] {
    return [this.tmuxBin, 'attach-session', '-t', this.sessionName]
  }
}
