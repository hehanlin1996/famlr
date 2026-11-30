import type { DriverKind } from '../drivers/index.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { AgentPaneStateValue } from '../../shared/constants.ts'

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
  kind: DriverKind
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
  tryAcceptStartupGate?: (agentName: string, kind?: DriverKind) => Promise<boolean>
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

const VALID_STATES = new Set<AgentPaneState>([
  AgentPaneStateValue.Idle,
  AgentPaneStateValue.Working,
  AgentPaneStateValue.Blocked,
  AgentPaneStateValue.Done,
  AgentPaneStateValue.Missing,
  AgentPaneStateValue.Unknown,
])

export function normalizePaneState(value: unknown): AgentPaneState {
  if (typeof value === 'string' && VALID_STATES.has(value as AgentPaneState)) {
    return value as AgentPaneState
  }
  return AgentPaneStateValue.Unknown
}

export function shellQuoteArgument(argument: string): string {
  const escaped = argument.replaceAll('\'', String.raw`'\''`)
  return `'${escaped}'`
}

export function buildShellCommandLine(
  command: string,
  arguments_: string[],
  environment?: Record<string, string>,
): string {
  const environmentPrefix = Object.entries(environment ?? {}).map(([k, v]) => `${k}=${shellQuoteArgument(v)}`)
  const commandParts = [command, ...arguments_].map(part => shellQuoteArgument(part))
  return [...environmentPrefix, ...commandParts].join(' ')
}

export async function defaultExecCommand(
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
