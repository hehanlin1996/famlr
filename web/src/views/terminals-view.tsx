import type { ReactElement, SyntheticEvent } from 'react'
import type { z } from 'zod'
import type { HostBackendKind, HostSessionDto, PaneDeltaSegmentDto } from '../../../src/shared/web-contract.ts'
import type { TerminalThemeId } from '../components/ansi-terminal.tsx'
import type { TranslateFunction } from '../i18n.ts'
import { useCallback, useEffect, useState } from 'react'
import {
  WebHostSessionsResponseSchema,
  WebTerminalDeltaEventSchema,
  WebTerminalSnapshotEventSchema,
} from '../../../src/shared/web-contract.ts'
import { apiFetch, buildSseUrl } from '../api.ts'
import { AnsiTerminal, stripAnsiSequences, TERMINAL_THEMES } from '../components/ansi-terminal.tsx'

interface TerminalsViewProperties {
  initialAgentName?: string
  t: TranslateFunction
  onToast: (message: string) => void
}

const INK_3_VAR = 'var(--ink-3)'
const HEADER_ROW_STYLE = { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } as const
const THEME_STORAGE_KEY = 'famlr.terminalTheme'

function resolveInitialTerminalTheme(): TerminalThemeId {
  try {
    const stored = globalThis.localStorage?.getItem(THEME_STORAGE_KEY)
    if (stored !== null && ['warm-dark', 'tokyo-night', 'solarized-light'].includes(stored)) {
      return stored as TerminalThemeId
    }
  }
  catch {
    // Ignore storage errors in private browsing.
  }
  return 'warm-dark'
}

function splitLinesAfter(text: string): string[] {
  if (text === '') {
    return []
  }
  const lines: string[] = []
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\n') {
      continue
    }
    lines.push(text.slice(start, index + 1))
    start = index + 1
  }
  if (start < text.length) {
    lines.push(text.slice(start))
  }
  return lines
}

function applyPaneDeltaClient(previous: string, segments: PaneDeltaSegmentDto[]): string {
  const previousLines = splitLinesAfter(previous)
  const parts: string[] = []
  for (const segment of segments) {
    if (segment.copyLines !== undefined && segment.copyLines > 0) {
      const start = segment.copyStart ?? 0
      parts.push(previousLines.slice(start, start + segment.copyLines).join(''))
    }
    if (segment.text !== undefined) {
      parts.push(segment.text)
    }
  }
  return parts.join('')
}

function parseTerminalSseFrame<T>(raw: string, schema: z.ZodType<T>): T | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    const validated = schema.safeParse(parsed)
    return validated.success ? validated.data : null
  }
  catch {
    return null
  }
}

function useHostSessionStream(sessionId: string | undefined): string {
  const [content, setContent] = useState('')
  useEffect(() => {
    if (sessionId === undefined || sessionId === '') {
      return
    }
    const source = new EventSource(buildSseUrl(`/api/hosts/sessions/${encodeURIComponent(sessionId)}/stream`))
    source.addEventListener('snapshot', (event) => {
      const payload = parseTerminalSseFrame((event as MessageEvent<string>).data, WebTerminalSnapshotEventSchema)
      if (payload !== null) {
        setContent(payload.text ?? '')
      }
    })
    source.addEventListener('delta', (event) => {
      const payload = parseTerminalSseFrame((event as MessageEvent<string>).data, WebTerminalDeltaEventSchema)
      if (payload !== null) {
        setContent(previous => applyPaneDeltaClient(previous, payload.segments ?? []))
      }
    })
    return () => {
      source.close()
    }
  }, [sessionId])
  return content
}

function PaneListSidebar(properties: Readonly<{
  panes: HostSessionDto[]
  backend: HostBackendKind | undefined
  available: boolean
  activePaneId?: string
  t: TranslateFunction
  onSelectPane: (paneId: string) => void
  onRefresh: () => void
}>): ReactElement {
  const { panes, backend, available, activePaneId, t, onSelectPane, onRefresh } = properties
  return (
    <div className="split-list">
      <div style={{ ...HEADER_ROW_STYLE, marginBottom: 8, gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <strong style={{ fontSize: 13 }}>{t('terminals.panesTitle')}</strong>
          {backend !== undefined && <span className="status-chip">{backend.toUpperCase()}</span>}
        </div>
        <button className="btn btn-sm" id="terminals-refresh-btn" type="button" onClick={onRefresh}>
          {t('terminals.refresh')}
        </button>
      </div>
      {!available && <div className="empty-note">{t('terminals.unavailable')}</div>}
      {available && panes.length === 0 && <div className="empty-note">{t('terminals.empty')}</div>}
      {panes.map(pane => (
        <div
          key={pane.paneId}
          className={pane.paneId === activePaneId ? 'split-item selected' : 'split-item'}
          onClick={() => onSelectPane(pane.paneId)}
        >
          <div style={{ fontWeight: 600, fontSize: 13, overflowWrap: 'anywhere' }}>{pane.agentName ?? pane.title ?? pane.paneId}</div>
          <div style={{ fontSize: '11.5px', color: INK_3_VAR }}>
            {`${pane.paneId} · ${pane.state ?? 'unknown'}`}
          </div>
        </div>
      ))}
    </div>
  )
}

function TerminalInputControls(properties: Readonly<{
  inputText: string
  t: TranslateFunction
  onChangeInput: (value: string) => void
  onSubmit: (event: SyntheticEvent<HTMLFormElement>) => void
  onSendKeys: (keys: string[]) => void
}>): ReactElement {
  const { inputText, t, onChangeInput, onSubmit, onSendKeys } = properties
  return (
    <form style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }} onSubmit={onSubmit}>
      <input
        className="input"
        id="terminal-input-box"
        placeholder={t('terminals.inputPlaceholder')}
        style={{ flex: 1, minWidth: 140 }}
        value={inputText}
        onChange={event => onChangeInput(event.target.value)}
      />
      <button className="btn btn-terra btn-sm" type="submit">{t('modal.send')}</button>
      <button className="btn btn-sm" type="button" onClick={() => onSendKeys(['Enter'])}>Enter</button>
      <button className="btn btn-sm" type="button" onClick={() => onSendKeys(['C-c'])}>Ctrl-C</button>
      <button className="btn btn-sm" type="button" onClick={() => onSendKeys(['Escape'])}>Esc</button>
    </form>
  )
}

function resolveNextSelectedPaneId(
  panes: HostSessionDto[],
  current: string | undefined,
  initialAgentName?: string,
): string | undefined {
  if (initialAgentName !== undefined && initialAgentName !== '') {
    const matched = panes.find(p => p.agentName === initialAgentName || p.title === initialAgentName)
    if (matched) {
      return matched.paneId
    }
  }
  if (current !== undefined && panes.some(p => p.paneId === current)) {
    return current
  }
  return panes[0]?.paneId
}

function useHostSessionsState(initialAgentName?: string): {
  panes: HostSessionDto[]
  backend: HostBackendKind | undefined
  available: boolean
  allowInputConfig: boolean
  selectedPaneId?: string
  setSelectedPaneId: (paneId: string) => void
  loadPanes: () => Promise<void>
} {
  const [panes, setPanes] = useState<HostSessionDto[]>([])
  const [backend, setBackend] = useState<HostBackendKind | undefined>(undefined)
  const [available, setAvailable] = useState(true)
  const [allowInputConfig, setAllowInputConfig] = useState(true)
  const [selectedPaneId, setSelectedPaneId] = useState<string | undefined>(undefined)

  const loadPanes = useCallback(async () => {
    try {
      const data = await apiFetch('/api/hosts/sessions', undefined, WebHostSessionsResponseSchema)
      const nextPanes = data.sessions ?? data.panes ?? []
      setBackend(data.backend)
      setAvailable(data.available !== false)
      setAllowInputConfig(data.allowTerminalInput !== false)
      setPanes(nextPanes)
      setSelectedPaneId(current => resolveNextSelectedPaneId(nextPanes, current, initialAgentName))
    }
    catch {
      setAvailable(false)
      setPanes([])
    }
  }, [initialAgentName])

  useEffect(() => {
    void loadPanes()
  }, [loadPanes])

  return { panes, backend, available, allowInputConfig, selectedPaneId, setSelectedPaneId, loadPanes }
}

function TerminalPaneHeader(properties: Readonly<{
  title: string
  cwd?: string
  theme: TerminalThemeId
  allowInputConfig: boolean
  isUnlocked: boolean
  t: TranslateFunction
  onSelectTheme: (theme: TerminalThemeId) => void
  onCopy: () => void
  onToggleLock: () => void
}>): ReactElement {
  const { title, cwd, theme, allowInputConfig, isUnlocked, t, onSelectTheme, onCopy, onToggleLock } = properties
  return (
    <div style={{ ...HEADER_ROW_STYLE, marginBottom: 10, gap: 10, flexWrap: 'wrap' }}>
      <div style={{ minWidth: 0 }}>
        <strong style={{ overflowWrap: 'anywhere' }}>{title}</strong>
        {cwd !== undefined && <div style={{ fontSize: 12, color: INK_3_VAR, overflowWrap: 'anywhere' }}>{cwd}</div>}
      </div>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <select
          aria-label={t('terminals.theme')}
          className="btn btn-sm"
          id="terminal-theme-select"
          value={theme}
          onChange={event => onSelectTheme(event.target.value as TerminalThemeId)}
        >
          {TERMINAL_THEMES.map(item => (
            <option key={item.id} value={item.id}>{item.label}</option>
          ))}
        </select>
        <button className="btn btn-sm" type="button" onClick={onCopy}>{t('terminals.copy')}</button>
        {allowInputConfig && (
          <button className={isUnlocked ? 'btn btn-terra btn-sm' : 'btn btn-sm'} id="terminal-lock-toggle" type="button" onClick={onToggleLock}>
            {t(isUnlocked ? 'terminals.lockBtn' : 'terminals.unlockBtn')}
          </button>
        )}
      </div>
    </div>
  )
}

async function dispatchPaneInput(options: {
  paneId: string
  payload: { text?: string, keys?: string[] }
  onClearInput: () => void
  onToast: (message: string) => void
}): Promise<void> {
  try {
    await apiFetch(`/api/hosts/sessions/${encodeURIComponent(options.paneId)}/input`, {
      method: 'POST',
      body: JSON.stringify(options.payload),
    })
    if (options.payload.text !== undefined) {
      options.onClearInput()
    }
  }
  catch (error: unknown) {
    options.onToast(error instanceof Error ? error.message : String(error))
  }
}

function resolveActivePaneTitle(activePane: HostSessionDto | undefined, t: TranslateFunction): string {
  if (!activePane) {
    return t('terminals.title')
  }
  return activePane.agentName ?? activePane.title ?? activePane.paneId
}

function isRequestedAgentMissing(initialAgentName: string | undefined, panes: HostSessionDto[]): boolean {
  if (initialAgentName === undefined || initialAgentName === '' || panes.length === 0) {
    return false
  }
  return panes.every(pane => pane.agentName !== initialAgentName && pane.title !== initialAgentName)
}

function persistTerminalTheme(nextTheme: TerminalThemeId): void {
  try {
    globalThis.localStorage?.setItem(THEME_STORAGE_KEY, nextTheme)
  }
  catch {
    // Ignore storage errors.
  }
}

export function TerminalsView(properties: Readonly<TerminalsViewProperties>): ReactElement {
  const { initialAgentName, t, onToast } = properties
  const { panes, backend, available, allowInputConfig, selectedPaneId, setSelectedPaneId, loadPanes } = useHostSessionsState(initialAgentName)
  const [isUnlocked, setIsUnlocked] = useState(false)
  const [inputText, setInputText] = useState('')
  const [theme, setTheme] = useState<TerminalThemeId>(resolveInitialTerminalTheme)

  const activePane = panes.find(p => p.paneId === selectedPaneId)
  const terminalText = useHostSessionStream(activePane?.paneId)

  const handleSelectTheme = (nextTheme: TerminalThemeId): void => {
    setTheme(nextTheme)
    persistTerminalTheme(nextTheme)
  }

  const handleCopyOutput = (): void => {
    const plain = stripAnsiSequences(terminalText)
    void navigator.clipboard?.writeText(plain).then(() => onToast(t('terminals.copied'))).catch(() => {})
  }

  const sendInputPayload = (payload: { text?: string, keys?: string[] }): void => {
    if (activePane && allowInputConfig && isUnlocked) {
      void dispatchPaneInput({ paneId: activePane.paneId, payload, onClearInput: () => setInputText(''), onToast })
    }
  }

  const handleSubmit = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (inputText.trim() !== '') {
      sendInputPayload({ text: inputText })
    }
  }

  const activeTitle = resolveActivePaneTitle(activePane, t)
  const shouldShowInputBar = Boolean(allowInputConfig && isUnlocked && activePane)
  const isMissingRequested = isRequestedAgentMissing(initialAgentName, panes)

  return (
    <section className="view active" id="view-terminals">
      <div className="split-layout">
        <PaneListSidebar panes={panes} backend={backend} available={available} activePaneId={activePane?.paneId} t={t} onSelectPane={setSelectedPaneId} onRefresh={() => void loadPanes()} />
        <div className="panel" style={{ maxWidth: 'none', margin: 0, minWidth: 0 }}>
          {isMissingRequested && initialAgentName !== undefined && (
            <div className="empty-note" style={{ marginBottom: 8, padding: '6px 10px' }}>
              {t('terminals.notFoundForAgent', { agent: initialAgentName })}
            </div>
          )}
          <TerminalPaneHeader
            title={activeTitle}
            cwd={activePane?.cwd}
            theme={theme}
            allowInputConfig={allowInputConfig}
            isUnlocked={isUnlocked}
            t={t}
            onSelectTheme={handleSelectTheme}
            onCopy={handleCopyOutput}
            onToggleLock={() => setIsUnlocked(previous => !previous)}
          />
          <AnsiTerminal content={terminalText} emptyText={t('terminals.waitingOutput')} theme={theme} />
          {shouldShowInputBar && (
            <TerminalInputControls inputText={inputText} t={t} onChangeInput={setInputText} onSubmit={handleSubmit} onSendKeys={keys => sendInputPayload({ keys })} />
          )}
        </div>
      </div>
    </section>
  )
}
