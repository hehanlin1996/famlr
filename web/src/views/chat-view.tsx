import type { ReactElement, SyntheticEvent } from 'react'
import type { TranslateFunction } from '../i18n.ts'
import type { ChatMessage, OverviewData } from '../types.ts'
import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '../api.ts'

interface ChatViewProperties {
  messages: ChatMessage[]
  overview: OverviewData
  t: TranslateFunction
  onAppendMessage: (message: ChatMessage) => void
  onOpenTicket: (ticketId: string) => void
  onRefresh: () => Promise<void>
  onToast: (message: string) => void
}

function extractTicketIds(text: string): string[] {
  const matches = Array.from(text.matchAll(/\btkt_[\w-]+\b/g), match => match[0])
  return [...new Set(matches)]
}

function ChatMessageList(properties: Readonly<{
  messages: ChatMessage[]
  overview: OverviewData
  t: TranslateFunction
  onOpenTicket: (ticketId: string) => void
}>): ReactElement {
  const { messages, overview, t, onOpenTicket } = properties
  return (
    <div className="chat-inner" id="chat-log">
      {messages.length === 0 && (
        <div className="msg-a" style={{ color: 'var(--ink-3)' }}>{t('chat.welcome')}</div>
      )}
      {messages.map((message) => {
        if (message.role === 'user') {
          return <div key={message.id} className="msg-u">{message.text}</div>
        }
        const ticketIds = extractTicketIds(message.text)
        return (
          <div key={message.id} className="msg-a">
            {message.text}
            {ticketIds.map((id) => {
              const ticket = overview.tickets.find(item => item.id === id)
              const label = ticket ? `${id} · ${ticket.title}` : id
              return (
                <div key={id} className="embed-card" onClick={() => onOpenTicket(id)}>
                  <span><strong>{label}</strong></span>
                  <span style={{ color: 'var(--terra)', fontSize: '12.5px' }}>{t('chat.viewTicket')}</span>
                </div>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}

export function ChatView(properties: Readonly<ChatViewProperties>): ReactElement {
  const { messages, overview, t, onAppendMessage, onOpenTicket, onRefresh, onToast } = properties
  const [inputText, setInputText] = useState('')
  const [isSending, setIsSending] = useState(false)
  const scrollReference = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (scrollReference.current) {
      scrollReference.current.scrollTop = scrollReference.current.scrollHeight
    }
  }, [messages])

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
      const result = await apiFetch<{ replies?: string[] }>('/api/chat', {
        method: 'POST',
        body: JSON.stringify({ text: trimmed, thread: 'web-main' }),
      })
      const replyText = result.replies !== undefined && result.replies.length > 0
        ? result.replies.join('\n')
        : t('chat.noReply')
      onAppendMessage({ id: `a-${Date.now()}`, role: 'assistant', text: replyText })
      await onRefresh()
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
        <ChatMessageList messages={messages} overview={overview} t={t} onOpenTicket={onOpenTicket} />
      </div>
      <div className="chat-dock">
        <form className="chat-form" id="chat-form" onSubmit={(event) => { void handleSubmit(event) }}>
          <input
            id="chat-input"
            type="text"
            autoComplete="off"
            placeholder={t('chat.placeholder')}
            value={inputText}
            onChange={event => setInputText(event.target.value)}
          />
          <button className="btn btn-terra btn-sm" id="chat-send-btn" type="submit" disabled={isSending}>
            {t(isSending ? 'chat.sending' : 'chat.send')}
          </button>
        </form>
      </div>
    </section>
  )
}
