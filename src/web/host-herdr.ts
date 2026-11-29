import type { HerdrPaneSummaryDto } from '../shared/web-contract.ts'
import { asString } from '../shared/json.ts'
import { resolveHerdrSessionName } from '../shared/runtime.ts'
import { execCommand } from './http-utilities.ts'

export interface HerdrBridge {
  listPanes: (herdrSession?: string) => Promise<{ available: boolean, panes: HerdrPaneSummaryDto[] }>
  readPaneAnsi: (paneId: string, herdrSession?: string, lines?: number) => Promise<string | null>
  sendInput: (paneId: string, text: string, herdrSession?: string) => Promise<boolean>
  sendKeys: (paneId: string, keys: string[], herdrSession?: string) => Promise<boolean>
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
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

function resolvePaneTitle(record: Record<string, unknown>): string | undefined {
  return asString(record.title ?? record.label) ?? asString(record.terminal_title_stripped ?? record.terminal_title)
}

function toPaneSummary(item: unknown): HerdrPaneSummaryDto | undefined {
  if (item === null || typeof item !== 'object') {
    return undefined
  }
  const record = item as Record<string, unknown>
  const paneId = asString(record.pane_id ?? record.id)
  if (paneId === undefined) {
    return undefined
  }
  return {
    paneId,
    title: resolvePaneTitle(record),
    agentName: asString(record.agent_name ?? record.name),
    state: asString(record.agent_status ?? record.state ?? record.status),
    cwd: asString(record.cwd),
    kind: asString(record.agent ?? record.kind),
  }
}

function extractPaneList(parsed: Record<string, unknown> | undefined): HerdrPaneSummaryDto[] {
  const body = (parsed?.result as Record<string, unknown> | undefined) ?? parsed
  const rawPanes = Array.isArray(body) ? body : body?.panes
  if (!Array.isArray(rawPanes)) {
    return []
  }
  const panes: HerdrPaneSummaryDto[] = []
  for (const item of rawPanes) {
    const summary = toPaneSummary(item)
    if (summary) {
      panes.push(summary)
    }
  }
  return panes
}

const SESSION_FLAG = '--session'

export const defaultHerdrBridge: HerdrBridge = {
  async listPanes(herdrSession?: string): Promise<{ available: boolean, panes: HerdrPaneSummaryDto[] }> {
    const session = resolveHerdrSessionName(herdrSession)
    const result = await execCommand('herdr', [SESSION_FLAG, session, 'pane', 'list'])
    if (result.exitCode !== 0) {
      return { available: false, panes: [] }
    }
    return {
      available: true,
      panes: extractPaneList(parseJsonObject(result.stdout)),
    }
  },

  async readPaneAnsi(paneId: string, herdrSession?: string, lines = 120): Promise<string | null> {
    const session = resolveHerdrSessionName(herdrSession)
    const result = await execCommand('herdr', [
      SESSION_FLAG,
      session,
      'pane',
      'read',
      paneId,
      '--source',
      'visible',
      '--lines',
      String(lines),
      '--format',
      'ansi',
    ])
    if (result.exitCode !== 0) {
      return null
    }
    const parsed = parseJsonObject(result.stdout)
    const body = (parsed?.result as Record<string, unknown> | undefined) ?? parsed
    if (typeof body?.text === 'string') {
      return body.text
    }
    if (typeof body?.output === 'string') {
      return body.output
    }
    return result.stdout
  },

  async sendInput(paneId: string, text: string, herdrSession?: string): Promise<boolean> {
    const session = resolveHerdrSessionName(herdrSession)
    const sendResult = await execCommand('herdr', [SESSION_FLAG, session, 'pane', 'send-text', paneId, text])
    if (sendResult.exitCode !== 0) {
      return false
    }
    const enterResult = await execCommand('herdr', [SESSION_FLAG, session, 'pane', 'send-keys', paneId, 'Enter'])
    return enterResult.exitCode === 0
  },

  async sendKeys(paneId: string, keys: string[], herdrSession?: string): Promise<boolean> {
    if (keys.length === 0) {
      return true
    }
    const session = resolveHerdrSessionName(herdrSession)
    const result = await execCommand('herdr', [SESSION_FLAG, session, 'pane', 'send-keys', paneId, ...keys])
    return result.exitCode === 0
  },
}
