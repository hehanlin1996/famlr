import type { ReactElement } from 'react'
import type { TranslationKey } from './i18n.ts'
import type { ChatMessage, Lang, OverviewData, ViewId } from './types.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch } from './api.ts'
import { Sidebar } from './components/sidebar.tsx'
import { TicketModal } from './components/ticket-modal.tsx'
import { persistLang, resolveInitialLang, translate } from './i18n.ts'
import { BoardView } from './views/board-view.tsx'
import { ChatView } from './views/chat-view.tsx'
import { ControlView } from './views/control-view.tsx'
import { GoalsView } from './views/goals-view.tsx'
import { InboxView } from './views/inbox-view.tsx'
import { LogsView } from './views/logs-view.tsx'
import { TerminalsView } from './views/terminals-view.tsx'
import { WikiView } from './views/wiki-view.tsx'

const EMPTY_OVERVIEW: OverviewData = {
  daemonStatus: null,
  policy: null,
  versions: { policy: [], sources: [] },
  sources: [],
  tickets: [],
  goals: [],
  inboxCount: 0,
}

function ActiveViewContent(properties: Readonly<{
  view: ViewId
  overview: OverviewData
  chatMessages: ChatMessage[]
  terminalAgentTarget?: string
  t: (key: TranslationKey, parameters?: Record<string, string | number>) => string
  onOpenTicket: (ticketId: string) => void
  onAppendChatMessage: (message: ChatMessage) => void
  onRefresh: () => Promise<void>
  onToast: (message: string) => void
}>): ReactElement {
  const { view, overview, chatMessages, terminalAgentTarget, t, onOpenTicket, onAppendChatMessage, onRefresh, onToast } = properties
  switch (view) {
    case 'board': {
      return <BoardView overview={overview} t={t} onOpenTicket={onOpenTicket} />
    }
    case 'inbox': {
      return <InboxView overview={overview} t={t} onOpenTicket={onOpenTicket} onRefresh={onRefresh} onToast={onToast} />
    }
    case 'goals': {
      return <GoalsView overview={overview} t={t} onOpenTicket={onOpenTicket} onRefresh={onRefresh} onToast={onToast} />
    }
    case 'chat': {
      return (
        <ChatView
          messages={chatMessages}
          overview={overview}
          t={t}
          onAppendMessage={onAppendChatMessage}
          onOpenTicket={onOpenTicket}
          onRefresh={onRefresh}
          onToast={onToast}
        />
      )
    }
    case 'terminals': {
      return <TerminalsView initialAgentName={terminalAgentTarget} t={t} onToast={onToast} />
    }
    case 'wiki': {
      return <WikiView t={t} onToast={onToast} />
    }
    case 'control': {
      return <ControlView overview={overview} t={t} onRefresh={onRefresh} onToast={onToast} />
    }
    case 'logs': {
      return <LogsView t={t} onToast={onToast} />
    }
  }
}

function useToast(): { toastMessage: string | null, showToast: (message: string) => void } {
  const [toastMessage, setToastMessage] = useState<string | null>(null)
  const toastTimerReference = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showToast = useCallback((message: string): void => {
    setToastMessage(message)
    if (toastTimerReference.current !== null) {
      clearTimeout(toastTimerReference.current)
    }
    toastTimerReference.current = setTimeout(setToastMessage, 2500, null)
  }, [])

  return { toastMessage, showToast }
}

function useOverviewState(showToast: (message: string) => void): {
  overview: OverviewData
  refreshOverview: () => Promise<void>
} {
  const [overview, setOverview] = useState<OverviewData>(EMPTY_OVERVIEW)

  const refreshOverview = useCallback(async (): Promise<void> => {
    setOverview(await apiFetch<OverviewData>('/api/overview'))
  }, [])

  useEffect(() => {
    void refreshOverview().catch((error: unknown) => showToast(error instanceof Error ? error.message : String(error)))
    const source = new EventSource('/api/events')
    source.addEventListener('overview', (event) => {
      try {
        setOverview(JSON.parse((event as MessageEvent<string>).data) as OverviewData)
      }
      catch {
        // ignore malformed event
      }
    })
    return () => source.close()
  }, [refreshOverview, showToast])

  return { overview, refreshOverview }
}

function togglePolicyPause(options: {
  isPaused: boolean
  showToast: (message: string) => void
  t: (key: TranslationKey) => string
  refreshOverview: () => Promise<void>
}): void {
  const { isPaused, showToast, t, refreshOverview } = options
  void apiFetch('/api/policy', { method: 'POST', body: JSON.stringify({ paused: !isPaused }) })
    .then(async () => {
      showToast(t('toast.policyUpdated'))
      await refreshOverview()
    })
    .catch((error: unknown) => showToast(error instanceof Error ? error.message : String(error)))
}

export function App(): ReactElement {
  const [view, setView] = useState<ViewId>('board')
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false)
  const [lang, setLang] = useState<Lang>(() => resolveInitialLang())
  const [modalTicketId, setModalTicketId] = useState<string | null>(null)
  const [terminalAgentTarget, setTerminalAgentTarget] = useState<string | undefined>(undefined)
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([])
  const { toastMessage, showToast } = useToast()
  const { overview, refreshOverview } = useOverviewState(showToast)

  const t = useCallback(
    (key: TranslationKey, parameters?: Record<string, string | number>): string => translate(lang, key, parameters),
    [lang],
  )

  useEffect(() => {
    document.documentElement.lang = lang
    persistLang(lang)
  }, [lang])

  const handleSelectView = (nextView: ViewId): void => {
    setView(nextView)
    setIsMobileMenuOpen(false)
  }

  const openTerminalForAgent = (agentName: string): void => {
    setModalTicketId(null)
    setTerminalAgentTarget(agentName)
    handleSelectView('terminals')
  }

  return (
    <div className="app">
      <div
        className={isMobileMenuOpen ? 'sidebar-backdrop open' : 'sidebar-backdrop'}
        id="sidebar-backdrop"
        onClick={() => setIsMobileMenuOpen(false)}
      />
      <Sidebar activeView={view} isOpen={isMobileMenuOpen} lang={lang} overview={overview} t={t} onSelectView={handleSelectView} onToggleLang={() => setLang(previous => (previous === 'zh-CN' ? 'en' : 'zh-CN'))} onTogglePause={() => togglePolicyPause({ isPaused: overview.policy?.value?.paused === true, showToast, t, refreshOverview })} />
      <main className="main">
        <header className="topbar">
          <div className="topbar-left">
            <button aria-label="Menu" className="menu-btn" id="mobile-menu-btn" type="button" onClick={() => setIsMobileMenuOpen(previous => !previous)}>
              ☰
            </button>
            <h1 className="page-title" id="page-title">{t(`title.${view}`)}</h1>
          </div>
          <button className="btn btn-terra btn-sm" id="top-chat-btn" type="button" onClick={() => handleSelectView('chat')}>{t('top.chatBtn')}</button>
        </header>
        <ActiveViewContent view={view} overview={overview} chatMessages={chatMessages} terminalAgentTarget={terminalAgentTarget} t={t} onOpenTicket={setModalTicketId} onAppendChatMessage={message => setChatMessages(previous => [...previous, message])} onRefresh={refreshOverview} onToast={showToast} />
      </main>
      <TicketModal ticketId={modalTicketId} overview={overview} t={t} onClose={() => setModalTicketId(null)} onOpenTerminal={openTerminalForAgent} onRefresh={refreshOverview} onToast={showToast} />
      <div className={toastMessage !== null && toastMessage !== '' ? 'toast show' : 'toast'} id="toast">{toastMessage ?? ''}</div>
    </div>
  )
}
