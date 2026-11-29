import type { KeyboardEvent, ReactElement, SyntheticEvent } from 'react'
import type { TranslateFunction } from '../i18n.ts'
import type { ChatMessage, OverviewData } from '../types.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch } from '../api.ts'
import { formatCardTitle } from '../card-format.ts'
import { MarkdownContent, StreamingMarkdown } from '../components/markdown-content.tsx'

interface ChatViewProperties {
  messages: ChatMessage[]
  isChatLoaded: boolean
  overview: OverviewData
  t: TranslateFunction
  onAppendMessage: (message: ChatMessage) => void
  onRemoveMessage: (messageId: string) => void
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
  isPolicyPaused: boolean
  streamIds: ReadonlySet<string>
  t: TranslateFunction
  onOpenTicket: (ticketId: string) => void
  onStreamProgress: () => void
}>): ReactElement {
  const { messages, overview, isWaitingReply, isPolicyPaused, streamIds, t, onOpenTicket, onStreamProgress } = properties
  return (
    <div className="chat-inner" id="chat-log">
      {messages.length === 0 && (
        <div className="msg-a" style={{ color: 'var(--ink-3)' }}>{t('chat.welcome')}</div>
      )}
      {messages.map((message) => {
        if (message.role === 'user') {
          return (
            <div key={message.id} className="msg-u">
              <MarkdownContent text={message.text} />
            </div>
          )
        }
        const ticketIds = message.ticketId !== undefined && message.ticketId !== ''
          ? [message.ticketId, ...extractTicketIds(message.text).filter(id => id !== message.ticketId)]
          : extractTicketIds(message.text)
        return (
          <div key={message.id} className="msg-a">
            <StreamingMarkdown
              shouldStream={streamIds.has(message.id)}
              text={message.text}
              onProgress={onStreamProgress}
            />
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
        <div className="msg-a msg-waiting" id="chat-waiting-indicator">
          {t(isPolicyPaused ? 'chat.waitingPaused' : 'chat.waitingReply')}
        </div>
      )}
    </div>
  )
}

function insertNewlineAtCursor(target: HTMLTextAreaElement, onChangeInput: (value: string) => void): void {
  const start = target.selectionStart ?? target.value.length
  const end = target.selectionEnd ?? target.value.length
  const nextValue = `${target.value.slice(0, start)}\n${target.value.slice(end)}`
  onChangeInput(nextValue)
  requestAnimationFrame(() => {
    target.selectionStart = start + 1
    target.selectionEnd = start + 1
  })
}

function handleChatInputKeyDown(
  event: KeyboardEvent<HTMLTextAreaElement>,
  onChangeInput: (value: string) => void,
): void {
  if (event.key !== 'Enter' || event.nativeEvent.isComposing) {
    return
  }
  if (event.shiftKey) {
    return
  }
  event.preventDefault()
  if (event.metaKey || event.ctrlKey) {
    insertNewlineAtCursor(event.currentTarget, onChangeInput)
    return
  }
  event.currentTarget.form?.requestSubmit()
}

function ChatDock(properties: Readonly<{
  inputText: string
  isSending: boolean
  t: TranslateFunction
  onChangeInput: (value: string) => void
  onSubmit: (event: SyntheticEvent<HTMLFormElement>) => void
}>): ReactElement {
  const { inputText, isSending, t, onChangeInput, onSubmit } = properties
  const textareaReference = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    const element = textareaReference.current
    if (!element) {
      return
    }
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 140)}px`
  }, [inputText])

  return (
    <div className="chat-dock">
      <form className="chat-form" id="chat-form" onSubmit={onSubmit}>
        <textarea
          ref={textareaReference}
          id="chat-input"
          rows={1}
          placeholder={t('chat.placeholder')}
          value={inputText}
          onChange={event => onChangeInput(event.target.value)}
          onKeyDown={event => handleChatInputKeyDown(event, onChangeInput)}
        />
        <button className="btn btn-terra btn-sm" id="chat-send-btn" type="submit" disabled={isSending}>
          {t(isSending ? 'chat.sending' : 'chat.send')}
        </button>
      </form>
    </div>
  )
}

function useStreamMessageIds(messages: ChatMessage[], isChatLoaded: boolean): ReadonlySet<string> {
  const seenIdsReference = useRef<Set<string>>(new Set())
  const initializedReference = useRef(false)
  const streamIdsReference = useRef<Set<string>>(new Set())

  if (isChatLoaded && !initializedReference.current) {
    initializedReference.current = true
    for (const message of messages) {
      seenIdsReference.current.add(message.id)
    }
    return streamIdsReference.current
  }

  if (!initializedReference.current) {
    return streamIdsReference.current
  }

  for (const message of messages) {
    if (seenIdsReference.current.has(message.id)) {
      continue
    }
    seenIdsReference.current.add(message.id)
    if (message.role === 'assistant') {
      streamIdsReference.current.add(message.id)
    }
  }
  return streamIdsReference.current
}

async function submitChatMessage(options: {
  trimmed: string
  onAppendMessage: (message: ChatMessage) => void
  onRemoveMessage: (messageId: string) => void
  onRefreshChat: () => Promise<void>
  onRefresh: () => Promise<void>
  onToast: (message: string) => void
  setIsSending: (isSending: boolean) => void
}): Promise<void> {
  const { trimmed, onAppendMessage, onRemoveMessage, onRefreshChat, onRefresh, onToast, setIsSending } = options
  const optimisticId = `u-${Date.now()}`
  onAppendMessage({ id: optimisticId, role: 'user', text: trimmed })
  setIsSending(true)
  try {
    await apiFetch<{ triggerId?: string }>('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ text: trimmed, thread: 'web-main', wait: false }),
    })
    await Promise.all([onRefreshChat(), onRefresh()])
  }
  catch (error: unknown) {
    onRemoveMessage(optimisticId)
    onToast(error instanceof Error ? error.message : String(error))
  }
  finally {
    setIsSending(false)
  }
}

export function ChatView(properties: Readonly<ChatViewProperties>): ReactElement {
  const { messages, isChatLoaded, overview, t, onAppendMessage, onRemoveMessage, onRefreshChat, onOpenTicket, onRefresh, onToast } = properties
  const [inputText, setInputText] = useState('')
  const [isSending, setIsSending] = useState(false)
  const scrollReference = useRef<HTMLDivElement | null>(null)
  const streamIds = useStreamMessageIds(messages, isChatLoaded)

  const lastMessage = messages.at(-1)
  const isWaitingReply = lastMessage?.role === 'user'

  const scrollToBottom = useCallback((): void => {
    if (scrollReference.current) {
      scrollReference.current.scrollTop = scrollReference.current.scrollHeight
    }
  }, [])

  useEffect(() => {
    scrollToBottom()
  }, [messages, isWaitingReply, scrollToBottom])

  const handleSubmit = async (event: SyntheticEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const trimmed = inputText.trim()
    if (trimmed === '' || isSending) {
      return
    }
    setInputText('')
    await submitChatMessage({ trimmed, onAppendMessage, onRemoveMessage, onRefreshChat, onRefresh, onToast, setIsSending })
  }

  return (
    <section className="view chat-mode active" id="view-chat">
      <div className="chat-scroll" id="chat-scroll" ref={scrollReference}>
        <ChatMessageList
          messages={messages}
          overview={overview}
          isPolicyPaused={overview.policy?.value?.paused === true}
          isWaitingReply={isWaitingReply}
          streamIds={streamIds}
          t={t}
          onOpenTicket={onOpenTicket}
          onStreamProgress={scrollToBottom}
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
