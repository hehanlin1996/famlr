import type { ReactElement } from 'react'
import type { TranslationKey } from './i18n.ts'
import type { ChatMessage, Lang, OverviewData, ViewId } from './types.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import {
  WebChatMessagesResponseSchema,
  WebGoalDtoSchema,
  WebPolicyVersionDtoSchema,
  WebSourceInfoDtoSchema,
  WebTicketDtoSchema,
} from '../../src/shared/web-contract.ts'
import { apiFetch, buildSseUrl } from './api.ts'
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

const DaemonSlotsSchema = z.looseObject({
  active: z.number().optional(),
  used: z.number().optional(),
  max: z.number().optional(),
  limit: z.number().optional(),
})

const DaemonStatusClientSchema = z.looseObject({
  status: z.string().optional(),
  slots: DaemonSlotsSchema.optional(),
})

const OverviewVersionsClientSchema = z.object({
  policy: z.array(WebPolicyVersionDtoSchema).default([]),
  sources: z.array(z.unknown()).default([]),
})

const OverviewClientSchema = z.object({
  daemonStatus: DaemonStatusClientSchema.nullable().default(null),
  policy: WebPolicyVersionDtoSchema.nullable().default(null),
  versions: OverviewVersionsClientSchema.default({ policy: [], sources: [] }),
  sources: z.array(WebSourceInfoDtoSchema).default([]),
  tickets: z.array(WebTicketDtoSchema).default([]),
  goals: z.array(WebGoalDtoSchema).default([]),
  inboxCount: z.number().default(0),
}) as z.ZodType<OverviewData>

const EMPTY_OVERVIEW: OverviewData = {
  daemonStatus: null,
  policy: null,
  versions: { policy: [], sources: [] },
  sources: [],
  tickets: [],
  goals: [],
  inboxCount: 0,
}

function mergeChatMessages(serverMessages: ChatMessage[], previousMessages: ChatMessage[]): ChatMessage[] {
  const serverIds = new Set(serverMessages.map(message => message.id))
  const serverUserTexts = new Set(
    serverMessages.filter(message => message.role === 'user').map(message => message.text),
  )
  const pendingLocal = previousMessages.filter(
    message =>
      message.role === 'user'
      && message.id.startsWith('u-')
      && !serverIds.has(message.id)
      && !serverUserTexts.has(message.text),
  )
  return [...serverMessages, ...pendingLocal]
}

function attachLiveEventStream(handlers: {
  onOverview: (next: OverviewData) => void
  onChat: (messages: ChatMessage[]) => void
}): EventSource {
  const source = new EventSource(buildSseUrl('/api/events'))
  source.addEventListener('overview', (event) => {
    try {
      const parsed = OverviewClientSchema.safeParse(JSON.parse((event as MessageEvent<string>).data))
      if (parsed.success) {
        handlers.onOverview(parsed.data)
      }
    }
    catch {
      // ignore malformed event
    }
  })
  source.addEventListener('chat', (event) => {
    try {
      const parsed = WebChatMessagesResponseSchema.safeParse(JSON.parse((event as MessageEvent<string>).data))
      if (parsed.success) {
        handlers.onChat(parsed.data.messages)
      }
    }
    catch {
      // ignore malformed event
    }
  })
  return source
}

function ActiveViewContent(properties: Readonly<{
  view: ViewId
  overview: OverviewData
  chatMessages: ChatMessage[]
  isChatLoaded: boolean
  terminalAgentTarget?: string
  t: (key: TranslationKey, parameters?: Record<string, string | number>) => string
  onOpenTicket: (ticketId: string) => void
  onAppendChatMessage: (message: ChatMessage) => void
  onRemoveChatMessage: (messageId: string) => void
  onRefreshChat: () => Promise<void>
  onRefresh: () => Promise<void>
  onToast: (message: string) => void
}>): ReactElement {
  const { view, overview, chatMessages, isChatLoaded, terminalAgentTarget, t, onOpenTicket, onAppendChatMessage, onRemoveChatMessage, onRefreshChat, onRefresh, onToast } = properties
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
          isChatLoaded={isChatLoaded}
          messages={chatMessages}
          overview={overview}
          t={t}
          onAppendMessage={onAppendChatMessage}
          onRemoveMessage={onRemoveChatMessage}
          onRefreshChat={onRefreshChat}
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
  chatMessages: ChatMessage[]
  isChatLoaded: boolean
  setChatMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>
  refreshOverview: () => Promise<void>
  refreshChat: () => Promise<void>
} {
  const [overview, setOverview] = useState<OverviewData>(EMPTY_OVERVIEW)
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([])
  const [isChatLoaded, setIsChatLoaded] = useState(false)

  const refreshOverview = useCallback(async (): Promise<void> => {
    setOverview(await apiFetch('/api/overview', undefined, OverviewClientSchema))
  }, [])

  const refreshChat = useCallback(async (): Promise<void> => {
    const payload = await apiFetch('/api/chat/messages', undefined, WebChatMessagesResponseSchema)
    setChatMessages(previous => mergeChatMessages(payload.messages, previous))
    setIsChatLoaded(true)
  }, [])

  useEffect(() => {
    const handleVisibility = (): void => {
      if (document.visibilityState !== 'visible') {
        return
      }
      void refreshOverview().catch(() => {})
      void refreshChat().catch(() => {})
    }
    void refreshOverview().catch((error: unknown) => showToast(error instanceof Error ? error.message : String(error)))
    void refreshChat().catch(() => setIsChatLoaded(true))
    document.addEventListener('visibilitychange', handleVisibility)
    const source = attachLiveEventStream({
      onOverview: setOverview,
      onChat: (messages) => {
        setChatMessages(previous => mergeChatMessages(messages, previous))
        setIsChatLoaded(true)
      },
    })
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility)
      source.close()
    }
  }, [refreshOverview, refreshChat, showToast])

  return { overview, chatMessages, isChatLoaded, setChatMessages, refreshOverview, refreshChat }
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
  const { toastMessage, showToast } = useToast()
  const { overview, chatMessages, isChatLoaded, setChatMessages, refreshOverview, refreshChat } = useOverviewState(showToast)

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
        </header>
        <ActiveViewContent view={view} overview={overview} chatMessages={chatMessages} isChatLoaded={isChatLoaded} terminalAgentTarget={terminalAgentTarget} t={t} onOpenTicket={setModalTicketId} onAppendChatMessage={message => setChatMessages(previous => [...previous, message])} onRemoveChatMessage={id => setChatMessages(previous => previous.filter(item => item.id !== id))} onRefreshChat={refreshChat} onRefresh={refreshOverview} onToast={showToast} />
      </main>
      <TicketModal ticketId={modalTicketId} overview={overview} t={t} onClose={() => setModalTicketId(null)} onOpenTerminal={openTerminalForAgent} onRefresh={refreshOverview} onToast={showToast} />
      <div className={toastMessage !== null && toastMessage !== '' ? 'toast show' : 'toast'} id="toast">{toastMessage ?? ''}</div>
    </div>
  )
}
