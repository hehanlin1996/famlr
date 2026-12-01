import type { HostBackendKind, HostCapabilitiesDto, HostSessionDto } from '../shared/web-contract.ts'
import type { HerdrBridge } from './host-herdr.ts'
import { loadFamlrConfig } from '../config/index.ts'
import { TerminalHostKind } from '../shared/constants.ts'
import { defaultHerdrBridge } from './host-herdr.ts'
import { execCommand } from './http-utilities.ts'

export interface HostSessionBridge {
  readonly backend: HostBackendKind
  readonly capabilities: HostCapabilitiesDto
  listSessions: (session?: string) => Promise<{ available: boolean, sessions: HostSessionDto[] }>
  captureSession: (sessionId: string, session?: string) => Promise<string | null>
  sendInput: (sessionId: string, text: string, session?: string) => Promise<boolean>
  sendKeys: (sessionId: string, keys: string[], session?: string) => Promise<boolean>
}

const TERMINAL_CAPABILITIES: HostCapabilitiesDto = {
  ansiStream: true,
  interactiveInput: true,
  structuredEvents: false,
}

const TMUX_LIST_PANES_CMD = 'list-panes'
const TMUX_PANE_FORMAT = '#{pane_id}\t#{pane_title}\t#{pane_current_path}\t#{pane_current_command}\t#{pane_dead}'
const TMUX_SEND_KEYS_CMD = 'send-keys'

export function createHerdrHostBridge(bridge: HerdrBridge = defaultHerdrBridge): HostSessionBridge {
  return {
    backend: 'herdr',
    capabilities: TERMINAL_CAPABILITIES,
    listSessions: async (session?: string) => {
      const listed = await bridge.listPanes(session)
      return {
        available: listed.available,
        sessions: listed.panes.map(pane => ({
          ...pane,
          id: pane.paneId,
          backend: 'herdr',
        })),
      }
    },
    captureSession: async (sessionId, session) => bridge.readPaneAnsi(sessionId, session),
    sendInput: async (sessionId, text, session) => bridge.sendInput(sessionId, text, session),
    sendKeys: async (sessionId, keys, session) => bridge.sendKeys(sessionId, keys, session),
  }
}

export type TmuxExec = typeof execCommand

function nonEmptyOrUndefined(value: string): string | undefined {
  return value === '' ? undefined : value
}

function parseTmuxPaneLine(line: string): HostSessionDto | undefined {
  const normalized = line.replace(/\r?\n$/, '')
  if (normalized.trim() === '') {
    return undefined
  }
  const parts = normalized.split('\t', 5)
  const paneId = parts[0]
  if (paneId === '') {
    return undefined
  }
  return {
    id: paneId,
    paneId,
    backend: 'tmux',
    title: nonEmptyOrUndefined(parts[1] ?? '') ?? paneId,
    cwd: nonEmptyOrUndefined(parts[2] ?? ''),
    kind: nonEmptyOrUndefined(parts[3] ?? '') ?? 'tmux',
    state: parts[4] === '1' ? 'done' : 'idle',
  }
}

export function createTmuxHostBridge(options: { tmuxBin?: string, exec?: TmuxExec } = {}): HostSessionBridge {
  const tmuxBin = options.tmuxBin ?? 'tmux'
  const exec = options.exec ?? execCommand

  return {
    backend: 'tmux',
    capabilities: TERMINAL_CAPABILITIES,
    listSessions: async (session?: string) => {
      const targetArguments = session !== undefined && session !== ''
        ? [TMUX_LIST_PANES_CMD, '-s', '-t', session, '-F', TMUX_PANE_FORMAT]
        : [TMUX_LIST_PANES_CMD, '-a', '-F', TMUX_PANE_FORMAT]
      const result = await exec(tmuxBin, targetArguments)
      if (result.exitCode !== 0) {
        return { available: false, sessions: [] }
      }
      const sessions = result.stdout
        .split(/\r?\n/)
        .map(line => parseTmuxPaneLine(line))
        .filter((item): item is HostSessionDto => item !== undefined)
      return { available: true, sessions }
    },
    captureSession: async (sessionId: string) => {
      const result = await exec(tmuxBin, ['capture-pane', '-p', '-e', '-t', sessionId])
      return result.exitCode === 0 ? result.stdout : null
    },
    sendInput: async (sessionId: string, text: string) => {
      const result = await exec(tmuxBin, [TMUX_SEND_KEYS_CMD, '-t', sessionId, '-l', text])
      if (result.exitCode !== 0) {
        return false
      }
      const enterResult = await exec(tmuxBin, [TMUX_SEND_KEYS_CMD, '-t', sessionId, 'Enter'])
      return enterResult.exitCode === 0
    },
    sendKeys: async (sessionId: string, keys: string[]) => {
      if (keys.length === 0) {
        return true
      }
      const result = await exec(tmuxBin, [TMUX_SEND_KEYS_CMD, '-t', sessionId, ...keys])
      return result.exitCode === 0
    },
  }
}

export function resolveHostBridge(
  famlrHome: string,
  options: { herdrBridge?: HerdrBridge, tmuxExec?: TmuxExec } = {},
): HostSessionBridge {
  const config = loadFamlrConfig(famlrHome)
  if (config.terminalHost === TerminalHostKind.Tmux) {
    return createTmuxHostBridge({ exec: options.tmuxExec })
  }
  return createHerdrHostBridge(options.herdrBridge)
}
