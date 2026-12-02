import type { DriverKind } from '../drivers/index.ts'
import type { AgentPaneState, EnsureAgentPaneSpec, PaneInfo, PaneMetadata } from './types.ts'
import { AgentPaneStateValue } from '../../shared/constants.ts'
import { asString } from '../../shared/json.ts'
import { extractStartupGateKey, isInteractiveStartupGate } from './startup-gates.ts'
import { normalizePaneState } from './types.ts'

const PROMPT_MARKER_PATTERN = /(?:^|\n)[^\n]*[>$❯#%]\s*$/
const MANAGED_QUIESCENCE_MS = 3000
const NO_FOCUS_FLAG = '--no-focus'

export interface ManagedPaneEntry {
  paneId: string
  kind: DriverKind
  cwd: string
}

export function parseJsonSafe(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') {
    return undefined
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
  }
  catch {
    return undefined
  }
}

export function extractTextFromReadResult(stdout: string): string {
  const parsed = parseJsonSafe(stdout)
  if (parsed) {
    const body = (parsed.result as Record<string, unknown> | undefined) ?? parsed
    if (typeof body.text === 'string') {
      return body.text
    }
    if (typeof body.output === 'string') {
      return body.output
    }
  }
  return stdout
}

export function extractRecordArray(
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

function extractAgentSessionId(agent: Record<string, unknown>): string | undefined {
  const session = agent.agent_session
  const nested = typeof session === 'object' && session !== null
    ? (session as Record<string, unknown>).value
    : undefined
  return asString(nested ?? agent.session_id ?? agent.sessionId)
}

export function parseAgentInfoFromJson(agentName: string, parsed: Record<string, unknown>): PaneInfo | undefined {
  const result = (parsed.result as Record<string, unknown> | undefined) ?? parsed
  const agent = (result.agent as Record<string, unknown> | undefined) ?? result
  const paneId = asString(agent.pane_id ?? result.pane_id)
  if (paneId === undefined) {
    return undefined
  }
  return {
    paneId,
    agentName: asString(agent.name) ?? agentName,
    state: normalizePaneState(agent.agent_status ?? agent.state ?? agent.status),
    cwd: asString(agent.cwd),
    kind: asString(agent.agent ?? agent.kind),
    sessionId: extractAgentSessionId(agent),
    raw: parsed,
  }
}

export function extractPaneIdFromResponse(parsed: Record<string, unknown> | undefined): string | undefined {
  const body = (parsed?.result as Record<string, unknown> | undefined) ?? parsed
  const rootPane = (body?.root_pane as Record<string, unknown> | undefined) ?? (body?.pane as Record<string, unknown> | undefined) ?? body
  return asString(rootPane?.pane_id ?? rootPane?.id)
}

export function isUnsupportedKindError(startResult: { stdout: string, stderr: string }): boolean {
  return /invalid value|unsupported.*kind|unknown.*kind/i.test(`${startResult.stderr}\n${startResult.stdout}`)
}

export function buildSplitPaneArguments(spec: EnsureAgentPaneSpec, anchorPaneId?: string): string[] {
  const splitArguments = ['pane', 'split', '--direction', 'right', '--cwd', spec.cwd, NO_FOCUS_FLAG]
  if (anchorPaneId !== undefined && anchorPaneId !== '') {
    splitArguments.push('--pane', anchorPaneId)
  }
  if (spec.env) {
    for (const [k, v] of Object.entries(spec.env)) {
      splitArguments.push('--env', `${k}=${v}`)
    }
  }
  return splitArguments
}

export function buildCreateTabArguments(spec: EnsureAgentPaneSpec, workspaceId: string): string[] {
  const arguments_ = ['tab', 'create', '--workspace', workspaceId, '--cwd', spec.cwd, '--label', spec.agentName, NO_FOCUS_FLAG]
  if (spec.env) {
    for (const [k, v] of Object.entries(spec.env)) {
      arguments_.push('--env', `${k}=${v}`)
    }
  }
  return arguments_
}

export function buildReportMetadataArguments(paneId: string, meta: PaneMetadata): string[] {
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
  return arguments_
}

export function resolveManagedPaneState(options: {
  paneRecord: Record<string, unknown>
  screenText: string
  snapshots: Map<string, { text: string, changedAtMs: number }>
  paneId: string
}): AgentPaneState {
  const { paneRecord, screenText, snapshots, paneId } = options
  const currentMs = Date.now()
  if (isInteractiveStartupGate(screenText)) {
    snapshots.set(paneId, { text: screenText, changedAtMs: currentMs })
    return AgentPaneStateValue.Blocked
  }
  const reportedState = normalizePaneState(paneRecord.agent_status ?? paneRecord.state ?? paneRecord.status)
  if (reportedState === AgentPaneStateValue.Unknown) {
    const previous = snapshots.get(paneId)
    if (!previous || previous.text !== screenText) {
      snapshots.set(paneId, { text: screenText, changedAtMs: currentMs })
      return PROMPT_MARKER_PATTERN.test(screenText) ? AgentPaneStateValue.Idle : AgentPaneStateValue.Working
    }
    return currentMs - previous.changedAtMs >= MANAGED_QUIESCENCE_MS || PROMPT_MARKER_PATTERN.test(screenText)
      ? AgentPaneStateValue.Idle
      : AgentPaneStateValue.Working
  }
  return reportedState
}

export function findMatchingWorkspaceId(stdout: string, workspaceLabel: string): string | undefined {
  const workspaces = extractRecordArray(parseJsonSafe(stdout), 'workspaces')
  const match = workspaces.find(w => w.label === workspaceLabel) ?? workspaces[0]
  return asString(match?.workspace_id ?? match?.id)
}

const MANAGED_PANE_BOOT_WAIT_MS = 3000
const MANAGED_PANE_BOOT_POLL_MS = 200
const MANAGED_PANE_SUBMIT_DELAY_MS = 150

export interface ManagedPaneTimings {
  bootWaitMs: number
  bootPollMs: number
  submitDelayMs: number
}

export function resolveManagedPaneTimings(
  hasCustomExec: boolean,
  overrides?: Partial<ManagedPaneTimings>,
): ManagedPaneTimings {
  const defaultBootWaitMs = hasCustomExec ? 0 : MANAGED_PANE_BOOT_WAIT_MS
  const defaultSubmitDelayMs = hasCustomExec ? 0 : MANAGED_PANE_SUBMIT_DELAY_MS
  return {
    bootWaitMs: overrides?.bootWaitMs ?? defaultBootWaitMs,
    bootPollMs: overrides?.bootPollMs ?? MANAGED_PANE_BOOT_POLL_MS,
    submitDelayMs: overrides?.submitDelayMs ?? defaultSubmitDelayMs,
  }
}

export function isManagedPaneBooted(text: string, baseline: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) {
    return false
  }
  if (extractStartupGateKey(text) !== undefined) {
    return true
  }
  if (trimmed !== baseline) {
    return true
  }
  return trimmed.split('\n').filter(line => line.trim().length > 0).length >= 2
}
