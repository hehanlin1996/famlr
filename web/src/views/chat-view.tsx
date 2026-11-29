import type { ReactElement, SyntheticEvent } from 'react'
import type { TranslateFunction } from '../i18n.ts'
import type { ChatMessage, OverviewData } from '../types.ts'
import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '../api.ts'
import { formatCardTitle } from '../card-format.ts'

interface ChatViewProperties {
  messages: ChatMessage[]
  overview: OverviewData
  t: TranslateFunction
  onAppendMessage: (message: ChatMessage) => void
  onRefreshChat: () => Promise<void>
  onOpenTicket: (ticketId: string) => void
  onRefresh: () => Promise<void>
  onToast: (message: string) => void
}

const VIEW_TICKET_KEY = 'chat.viewTicket'

function extractTicketIds(text: string): string[] {
  const matches = Array.from(text.matchAll(/\btkt_[\w-]+\b/g), match => match[0])
  return [...new Set(matches)]
}

function ChatMessageList(properties: Readonly<{
  messages: ChatMessage[]
  overview: OverviewData
  isWaitingReply: boolean
  t: TranslateFunction
  onOpenTicket: (ticketId: string) => void
}>): ReactElement {
  const { messages, overview, isWaitingReply, t, onOpenTicket } = properties
  return (
    <div className="chat-inner" id="chat-log">
      {messages.length === 0 && (
        <div className="msg-a" style={{ color: 'var(--ink-3)' }}>{t('chat.welcome')}</div>
      )}
      {messages.map((message) => {
        if (message.role === 'user') {
          return <div key={message.id} className="msg-u">{message.text}</div>
        }
        const ticketIds = message.ticketId !== undefined && message.ticketId !== ''
          ? [message.ticketId, ...extractTicketIds(message.text).filter(id => id !== message.ticketId)]
          : extractTicketIds(message.text)
        return (
          <div key={message.id} className="msg-a">
            {message.text}
            {ticketIds.map((id) => {
              const ticket = overview.tickets.find(item => item.id === id)
              const label = ticket ? formatCardTitle(ticket.title, t(VIEW_TICKET_KEY), 48) : t(VIEW_TICKET_KEY)
              return (
                <div key={id} className="embed-card" onClick={() => onOpenTicket(id)}>
                  <span><strong>{label}</strong></span>
                  <span style={{ color: 'var(--terra)', fontSize: '12.5px' }}>{t(VIEW_TICKET_KEY)}</span>
                </div>
              )
            })}
          </div>
        )
      })}
      {isWaitingReply && (
        <div className="msg-a msg-waiting" id="chat-waiting-indicator">{t('chat.waitingReply')}</div>
      )}
    </div>
  )
}

function ChatDock(properties: Readonly<{
  inputText: string
  isSending: boolean
  t: TranslateFunction
  onChangeInput: (value: string) => void
  onSubmit: (event: SyntheticEvent<HTMLFormElement>) => void
}>): ReactElement {
  const { inputText, isSending, t, onChangeInput, onSubmit } = properties
  return (
    <div className="chat-dock">
      <form className="chat-form" id="chat-form" onSubmit={onSubmit}>
        <input
          id="chat-input"
          type="text"
          autoComplete="off"
          placeholder={t('chat.placeholder')}
          value={inputText}
          onChange={event => onChangeInput(event.target.value)}
        />
        <button className="btn btn-terra btn-sm" id="chat-send-btn" type="submit" disabled={isSending}>
          {t(isSending ? 'chat.sending' : 'chat.send')}
        </button>
      </form>
    </div>
  )
}

export function ChatView(properties: Readonly<ChatViewProperties>): ReactElement {
  const { messages, overview, t, onAppendMessage, onRefreshChat, onOpenTicket, onRefresh, onToast } = properties
  const [inputText, setInputText] = useState('')
  const [isSending, setIsSending] = useState(false)
  const scrollReference = useRef<HTMLDivElement | null>(null)

  const lastMessage = messages.at(-1)
  const isWaitingReply = lastMessage?.role === 'user'

  useEffect(() => {
    if (scrollReference.current) {
      scrollReference.current.scrollTop = scrollReference.current.scrollHeight
    }
  }, [messages, isWaitingReply])

  const handleSubmit = async (event: SyntheticEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const trimmed = inputText.trim()
    if (trimmed === '' || isSending) {
      return
    }
    setInputText('')
    onAppendMessage({ id: `u-${Date.now()}`, role: 'user', text: trimmed })
    setIsSending(true)
    try {
      await apiFetch<{ triggerId?: string }>('/api/chat', {
        method: 'POST',
        body: JSON.stringify({ text: trimmed, thread: 'web-main', wait: false }),
      })
      await Promise.all([onRefreshChat(), onRefresh()])
    }
    catch (error: unknown) {
      onToast(error instanceof Error ? error.message : String(error))
    }
    finally {
      setIsSending(false)
    }
  }

  return (
    <section className="view chat-mode active" id="view-chat">
      <div className="chat-scroll" id="chat-scroll" ref={scrollReference}>
        <ChatMessageList
          messages={messages}
          overview={overview}
          isWaitingReply={isWaitingReply}
          t={t}
          onOpenTicket={onOpenTicket}
        />
      </div>
      <ChatDock
        inputText={inputText}
        isSending={isSending}
        t={t}
        onChangeInput={setInputText}
        onSubmit={(event) => { void handleSubmit(event) }}
      />
    </section>
  )
}
