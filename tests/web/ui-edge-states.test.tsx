import type { ChatMessage, OverviewData, Ticket } from '../../web/src/types.ts'
import { PassThrough } from 'node:stream'
import { act, createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  classifyDaemonPassError,
  DaemonFatalError,
  DaemonPassTracker,
} from '../../src/daemon/lifecycle.ts'
import { McpServer } from '../../src/mcp/server.ts'
import { buildSseUrl } from '../../web/src/api.ts'
import { App } from '../../web/src/app.tsx'
import {
  formatCardSummary,
  formatCardTitle,
  formatGoalInboxSummary,
  formatInboxStepText,
  formatSourceLabel,
  sanitizeUserText,
  truncateText,
} from '../../web/src/card-format.ts'
import { TicketModal } from '../../web/src/components/ticket-modal.tsx'
import { resolveInitialLang, translate } from '../../web/src/i18n.ts'
import {
  isSafeUrl,
  nextStreamLength,
  parseInlineMarkdown,
  parseMarkdown,
  prepareStreamingMarkdown,
} from '../../web/src/markdown.ts'
import { ticketDriver, ticketSummary } from '../../web/src/types.ts'
import { BoardView } from '../../web/src/views/board-view.tsx'
import { ChatView } from '../../web/src/views/chat-view.tsx'
import { ControlView } from '../../web/src/views/control-view.tsx'
import { GoalsView } from '../../web/src/views/goals-view.tsx'
import { InboxView } from '../../web/src/views/inbox-view.tsx'
import { LogsView } from '../../web/src/views/logs-view.tsx'
import { TerminalsView } from '../../web/src/views/terminals-view.tsx'
import { WikiView } from '../../web/src/views/wiki-view.tsx'
import {
  installMiniDomEnvironment,
  MiniEvent,
  MockEventSource,
  mountMiniRoot,
  setMockFetch,
  setNativeFormValue,
} from '../helpers/mini-dom.ts'

function t(key: Parameters<typeof translate>[1], parameters?: Record<string, string | number>): string {
  return translate('en', key, parameters)
}

function createEmptyOverview(): OverviewData {
  return {
    daemonStatus: null,
    policy: null,
    versions: { policy: [], sources: [] },
    sources: [],
    tickets: [],
    goals: [],
    inboxCount: 0,
  }
}

function createRichOverview(): OverviewData {
  const activeTicket: Ticket = {
    id: 'tkt_edge_1',
    title: 'Edge case ticket',
    scope: 'Verify empty and error states',
    goalId: 'goal_1',
    channels: [{ source: 'feishu', thread: { id: 'oc_1' } }],
    inputs: [{ kind: 'user', text: 'First step executed' }],
    attention: { question: 'Approve fallback?' },
    assignments: [{ driver: 'claude', report: { state: 'attention', summary: 'Waiting owner' } }],
  }
  const endedTicket: Ticket = {
    id: 'tkt_ended_1',
    title: '',
    ended: { reason: 'completed' },
    channels: [{ source: 'custom-hook' }],
    assignments: [{ driver: 'codex', report: { state: 'ready', summary: 'Finished cleanly' } }],
  }
  return {
    daemonStatus: { status: 'ok', slots: { used: 1, limit: 5 } },
    policy: { revision: 2, value: { paused: true } },
    versions: { policy: [], sources: [] },
    sources: [
      { id: 'local', title: 'Local', kind: 'builtin', enabled: true },
      { id: 'goal-watch', title: 'Goal Watch', kind: 'interval', enabled: false, config: { goalId: 'goal_1' } },
    ],
    goals: [
      { id: 'goal_1', slug: 'edge-goal', title: '', status: 'paused', wikiPath: 'wiki/goals/edge.md', consecutiveFailures: 2 },
    ],
    tickets: [activeTicket, endedTicket],
    inboxCount: 1,
  }
}

describe('e2e Web UI empty/error/reconnect states, markdown/card sanitizers, and MCP/lifecycle edges', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!()
    }
  })

  it('validates markdown safety, boundary grammar, streaming token closure, and card/type helpers', () => {
    expect(isSafeUrl('https://famlr.dev/docs')).toBe(true)
    expect(isSafeUrl('mailto:dev@famlr.dev')).toBe(true)
    expect(isSafeUrl('')).toBe(false)
    expect(isSafeUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeUrl('data:text/html,hi')).toBe(false)
    expect(isSafeUrl('vbscript:evil()')).toBe(false)
    expect(isSafeUrl('plain-relative')).toBe(false)

    const inlines = parseInlineMarkdown(
      'A **b** __u__ *em* _i_ ~~s~~ `c` [wiki](https://en.wikipedia.org/wiki/Rust_(lang)) [x](javascript:1) `unclosed [bad]x [u](https://x **** ** *u',
    )
    expect(inlines.some(node => node.type === 'link')).toBe(true)
    expect(JSON.stringify(inlines)).not.toContain('javascript:')
    expect(parseInlineMarkdown('')).toEqual([])

    const mdBlocks = parseMarkdown([
      'para-1\n# Heading after para',
      'para-2\n---\n--not-hr\na | b\nplain-after-pipe',
      '>tight-quote\n> spaced-quote',
      'para-3\n- ul\n1. ol',
      '```\nraw\n```',
      'H1 | H2\n--- | ---\nC1 | C2',
    ].join('\n\n'))
    expect(mdBlocks.length).toBeGreaterThanOrEqual(8)
    expect(parseMarkdown('   \n  ')).toEqual([])

    expect(prepareStreamingMarkdown('Hi **b')).toBe('Hi **b**')
    expect(prepareStreamingMarkdown('Trailing **   ')).toBe('Trailing **   ')
    expect(prepareStreamingMarkdown('Hi *i')).toBe('Hi *i')
    expect(prepareStreamingMarkdown('Hi ~~s')).toBe('Hi ~~s~~')
    expect(prepareStreamingMarkdown('Hi `c')).toBe('Hi `c`')
    expect(prepareStreamingMarkdown('See [partial')).toBe('See [partial')
    expect(prepareStreamingMarkdown('See [ok](https://x) done')).toBe('See [ok](https://x) done')
    expect(prepareStreamingMarkdown('See [doc](https://x')).toBe('See doc')
    expect(prepareStreamingMarkdown('```ts\nx=1')).toBe('```ts\nx=1')
    expect(parseMarkdown('Hi **b', { streaming: true })).toHaveLength(1)
    expect(nextStreamLength(0, 40)).toBeGreaterThan(0)
    expect(nextStreamLength(40, 40)).toBe(40)

    const sanitized = sanitizeUserText('[FAMLR WORKER INPUTS]\nticketId: tkt_99\noc_2bdc32e193061838f28dcbadb9d7fe85 **Clean**')
    expect(sanitized).toBe('Clean')
    expect(['feishu', 'cron', 'local', 'telemetry', 'custom'].map(s => formatSourceLabel(s, t))).toEqual(['Feishu', 'Cron', 'Local', 'Telemetry', 'custom'])
    expect([truncateText('short', 10), truncateText('0123456789abcdef', 8), formatCardTitle('tkt_only', 'Fallback')]).toEqual(['short', '0123456…', 'Fallback'])
    const answeredTicket: Ticket = { id: 'tkt_ans', title: '', attention: { question: 'Q?', answeredAt: '2026-01-01T00:00:00Z' }, scope: 'Scope fallback' }
    expect(formatCardSummary(answeredTicket, t)).toBe('Scope fallback')
    expect(ticketSummary(answeredTicket)).toBe('Scope fallback')
    expect(ticketSummary({ id: 'tkt_bare', title: '' })).toBe('tkt_bare')
    expect(ticketDriver({ id: 'tkt_bare', title: '' }, createEmptyOverview())).toBe('claude')
    expect(formatCardSummary({ id: 'tkt_1', title: '', scope: 'ticketId: tkt_1' }, t)).toBe('Processing in background')
    expect(formatGoalInboxSummary({ id: 'g1', slug: 's', title: 'T', status: 'paused', wikiPath: 'w', consecutiveFailures: 3 }, t)).toBe('3 consecutive failures')
    expect(formatInboxStepText(undefined)).toBe('')
  })

  it('handles App offline boot, malformed SSE payloads, visibility reconnect, and modal-to-terminal jump', async () => {
    const dom = installMiniDomEnvironment({ language: 'fr-FR', reducedMotion: true, url: 'http://127.0.0.1:4310/?token=' })
    cleanups.push(dom.cleanup)
    expect(resolveInitialLang()).toBe('en')
    dom.sessionStorage.setItem('famlr.webToken', 'qtok')
    expect(buildSseUrl('/api/events?mode=1')).toContain('&token=qtok')
    dom.sessionStorage.removeItem('famlr.webToken')

    let shouldFailOverview = true
    const rich = createRichOverview()
    setMockFetch(async (url: string) => {
      if (url === '/api/overview' && shouldFailOverview) {
        return { ok: false, status: 503, json: async () => ({ error: { message: 'Daemon booting' } }) }
      }
      if (url === '/api/chat/messages') {
        return { ok: false, status: 503, json: async () => ({}) }
      }
      if (url === '/api/hosts/sessions') {
        return { ok: true, status: 200, json: async () => ({ available: true, backend: 'tmux', allowTerminalInput: true, panes: [{ paneId: '%1', title: 'other-pane', state: 'idle' }] }) }
      }
      if (url.startsWith('/api/tickets/')) {
        return { ok: true, status: 200, json: async () => ({ ticket: rich.tickets[0], traces: [] }) }
      }
      return { ok: true, status: 200, json: async () => rich }
    })

    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    await act(async () => {
      root.render(createElement(App))
    })
    expect(dom.document.querySelector('.sidebar-foot')!.textContent).toContain('Daemon Disconnected')
    expect(dom.document.querySelector('#toast')!.textContent).toContain('Daemon booting')

    // Hidden visibility change is ignored; visible triggers reconnect recovery
    shouldFailOverview = false
    dom.document.visibilityState = 'hidden'
    await act(async () => {
      dom.document.dispatchEvent(new MiniEvent('visibilitychange', { bubbles: false }))
    })
    dom.document.visibilityState = 'visible'
    await act(async () => {
      dom.document.dispatchEvent(new MiniEvent('visibilitychange', { bubbles: false }))
    })
    expect(dom.document.querySelector('.sidebar-foot')!.textContent).toContain('Policy Paused')

    // Malformed SSE frames & empty chat SSE messages fallback
    const appSse = MockEventSource.instances.find(item => item.url === '/api/events')!
    await act(async () => {
      appSse.emit('overview', '{not-json')
      appSse.emit('chat', '{not-json')
      appSse.emit('chat', '{}')
    })

    // Navigate through inbox, goals, chat via Sidebar
    for (const viewId of ['inbox', 'goals', 'chat', 'board']) {
      await act(async () => {
        dom.document.querySelector(`button[data-view="${CSS.escape(viewId)}"]`)!.click()
      })
    }

    // Open ticket modal from board card, jump to Live Terminal -> shows missing-agent banner
    await act(async () => {
      dom.document.querySelector('.card')!.click()
    })
    await act(async () => {
      dom.document.querySelector('#modal-terminal-btn')!.click()
    })
    expect(dom.document.querySelector('#view-terminals')!.textContent).toContain('worker-tkt_edge_1')
  })

  it('asserts empty states and error recovery across Terminals, Wiki, Logs, Control, Goals, Inbox, Board, and TicketModal', async () => {
    const dom = installMiniDomEnvironment({ language: 'en' })
    cleanups.push(dom.cleanup)
    dom.localStorage.throwOnAccess = true

    const toasts: string[] = []
    const pushToast = (message: string): void => {
      toasts.push(message)
    }
    const emptyOverview = createEmptyOverview()
    const richOverview = createRichOverview()

    setMockFetch(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method !== 'GET') {
        return { ok: false, status: 500, json: async () => ({ error: { message: `Write failed: ${url}` } }) }
      }
      if (url === '/api/hosts/sessions') {
        return { ok: true, status: 200, json: async () => ({ available: true, backend: 'herdr', allowTerminalInput: true, sessions: [{ paneId: 'p1', agentName: 'famlr-main', state: 'idle' }, { paneId: 'p2', title: 'worker-2', state: 'working' }] }) }
      }
      if (url === '/api/wiki') {
        return { ok: true, status: 200, json: async () => ({ files: [] }) }
      }
      if (url.startsWith('/api/tickets/')) {
        return { ok: true, status: 200, json: async () => ({ ticket: richOverview.tickets[1], traces: [] }) }
      }
      return { ok: false, status: 500, json: async () => ({ error: { message: `Load failed: ${url}` } }) }
    })

    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    await act(async () => {
      root.render(
        createElement('div', null, createElement(TerminalsView, { t, onToast: pushToast }), createElement(WikiView, { t, onToast: pushToast }), createElement(LogsView, { t, onToast: pushToast }), createElement(ControlView, { overview: emptyOverview, t, onRefresh: async () => {}, onToast: pushToast }), createElement(GoalsView, { overview: emptyOverview, t, onOpenTicket: () => {}, onRefresh: async () => {}, onToast: pushToast }), createElement(InboxView, { overview: emptyOverview, t, onOpenTicket: () => {}, onRefresh: async () => {}, onToast: pushToast }), createElement(BoardView, { overview: richOverview, t, onOpenTicket: () => {} }), createElement(TicketModal, { ticketId: 'tkt_ended_1', overview: richOverview, t, onClose: () => { toasts.push('modal-closed') }, onRefresh: async () => {}, onToast: pushToast })),
      )
    })

    // Wiki empty state & no-op save when activePath is null; Logs error toast
    expect(dom.document.querySelector('#wiki-list')!.textContent).toContain('No Markdown files')
    await act(async () => {
      dom.document.querySelector('#wiki-save-btn')!.click()
      dom.document.querySelector('#logs-refresh-btn')!.click()
    })
    expect(toasts.some(m => m.includes('Load failed: /api/logs'))).toBe(true)

    // ControlView default selects + failed write toast
    await act(async () => {
      setNativeFormValue(dom.document.querySelector('#ctrl-driver')!, 'codex')
      setNativeFormValue(dom.document.querySelector('#ctrl-accept-mode')!, 'auto')
    })
    expect(toasts.some(m => m.includes('Write failed: /api/policy'))).toBe(true)

    // TerminalsView: select second pane, malformed SSE frames, unlock, Ctrl-C, Esc, failed input toast
    const terminalSection = dom.document.querySelector('#view-terminals')!
    await act(async () => {
      terminalSection.querySelectorAll(':scope .split-item')[1].click()
    })
    const paneSse = MockEventSource.instances.at(-1)!
    await act(async () => {
      paneSse.emit('snapshot', 'bad-json')
      paneSse.emit('delta', 'bad-json')
      dom.document.querySelector('#terminal-lock-toggle')!.click()
      setNativeFormValue(dom.document.querySelector('#terminal-theme-select')!, 'tokyo-night')
    })
    await act(async () => {
      terminalSection.querySelectorAll(':scope button').find(b => b.textContent === 'Ctrl-C')!.click()
      terminalSection.querySelectorAll(':scope button').find(b => b.textContent === 'Esc')!.click()
    })
    expect(toasts.some(m => m.includes('/api/hosts/sessions/p2/input'))).toBe(true)

    // BoardView filter to Cron -> empty board note; TicketModal ended ticket has no live terminal button & backdrop closes
    const boardButtons = dom.document.querySelector('#view-board')!.querySelectorAll(':scope .board-bar button')
    await act(async () => {
      boardButtons.find(b => b.textContent === 'Cron')!.click()
    })
    expect(dom.document.querySelector('#view-board')!.textContent).toContain('No tickets')
    expect(dom.document.querySelector('#modal-terminal-btn')).toBeNull()
    await act(async () => {
      dom.document.querySelector('#ticket-modal')!.click()
    })
    expect(toasts).toContain('modal-closed')
  })

  it('covers GoalsView/InboxView/ChatView error rollbacks and McpServer + DaemonLifecycle edge branches', async () => {
    const dom = installMiniDomEnvironment({ language: 'en' })
    cleanups.push(dom.cleanup)
    const rich = createRichOverview()
    const toasts: string[] = []
    let openedTicket: string | undefined
    let messages: ChatMessage[] = []

    setMockFetch(async () => ({
      ok: false,
      status: 502,
      json: async () => ({ error: { message: 'Upstream rejected' } }),
    }))

    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    const renderInteractive = async (isLoaded: boolean): Promise<void> => {
      await act(async () => {
        root.render(
          createElement('div', null, createElement(GoalsView, {
            overview: rich,
            t,
            onOpenTicket: (id) => {
              openedTicket = id
            },
            onRefresh: async () => {},
            onToast: (m) => {
              toasts.push(m)
            },
          }), createElement(InboxView, {
            overview: rich,
            t,
            onOpenTicket: (id) => {
              openedTicket = id
            },
            onRefresh: async () => {},
            onToast: (m) => {
              toasts.push(m)
            },
          }), createElement(ChatView, {
            messages,
            isChatLoaded: isLoaded,
            overview: rich,
            t,
            onAppendMessage: (m) => { messages = [...messages, m] },
            onRemoveMessage: (id) => { messages = messages.filter(item => item.id !== id) },
            onRefreshChat: async () => {},
            onOpenTicket: (id) => { openedTicket = id },
            onRefresh: async () => {},
            onToast: (m) => { toasts.push(m) },
          })),
        )
      })
    }

    await renderInteractive(false)
    await renderInteractive(true)

    // GoalsView: wiki fallback on error, filter pills, resume/achieve/cancel, linked ticket click, empty form submit
    expect(dom.document.querySelector('#goal-wiki-ta')!.value).toContain('# Goal:')
    const goalsSection = dom.document.querySelector('#view-goals')!
    await act(async () => {
      goalsSection.querySelector(':scope button[data-filter="paused"]')!.click()
      goalsSection.querySelector(':scope button[data-action="resume"]')!.click()
      goalsSection.querySelector(':scope button[data-action="achieve"]')!.click()
      goalsSection.querySelector(':scope button[data-action="cancel"]')!.click()
      goalsSection.querySelector(':scope .mini-row')!.click()
      dom.document.querySelector('#create-goal-btn')!.click()
    })
    expect(openedTicket).toBe('tkt_edge_1')
    await act(async () => {
      dom.document.querySelector('#new-goal-form')!.requestSubmit()
    })

    // InboxView: empty reply guard, viewTicket & stopTicket buttons
    const inboxSection = dom.document.querySelector('#view-inbox')!
    await act(async () => {
      inboxSection.querySelector(':scope form')!.requestSubmit()
      inboxSection.querySelectorAll(':scope button').find(b => b.textContent.includes('Stop'))!.click()
    })

    // ChatView: welcome text, Shift+Enter & isComposing guards, failed send rolls back optimistic user bubble
    expect(dom.document.querySelector('#chat-log')!.textContent).toContain('Send a message to famlr-main')
    const chatInput = dom.document.querySelector('#chat-input')!
    await act(async () => {
      chatInput.dispatchEvent(new MiniEvent('keydown', { bubbles: true, key: 'Enter', shiftKey: true }))
      chatInput.dispatchEvent(new MiniEvent('keydown', { bubbles: true, key: 'Enter', isComposing: true }))
      setNativeFormValue(chatInput, 'Will fail and rollback')
    })
    await act(async () => {
      dom.document.querySelector('#chat-form')!.requestSubmit()
    })
    expect(messages).toEqual([])
    expect(toasts).toContain('Upstream rejected')

    // DaemonLifecycle & McpServer remaining branches
    const fatalWithCause = new DaemonFatalError('corrupt', { code: 'CUSTOM_FATAL', cause: new Error('disk') })
    expect(fatalWithCause.code).toBe('CUSTOM_FATAL')
    expect(classifyDaemonPassError({ errstr: 'database disk image is malformed' })).toBe('fatal')
    expect(classifyDaemonPassError(new Error('file is not a database'))).toBe('fatal')
    expect(classifyDaemonPassError('plain-string-err')).toBe('retryable')

    const tracker = new DaemonPassTracker()
    expect(tracker.recordFailure('interval', 'plain-retry')).toBe('retryable')
    expect(tracker.recordFailure('immediate', new DaemonFatalError('fatal-boom'))).toBe('fatal')
    tracker.recordCompleted()
    expect(tracker.snapshot().consecutiveErrors).toBe(0)

    const input = new PassThrough()
    const output = new PassThrough()
    const errors: string[] = []
    const mcp = new McpServer({
      input,
      output,
      logError: (line) => { errors.push(line) },
      tools: [{
        name: 'echo_num',
        description: 'Echo number',
        inputSchema: { type: 'object' },
        schema: z.object({ count: z.number() }),
        handler: async (raw) => {
          const { count } = raw as { count: number }
          if (count < 0) {
            throw new Error('negative count')
          }
          return { count }
        },
      }],
    })
    mcp.start()
    mcp.start()
    input.emit('error', new Error('broken pipe'))
    input.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'unknown/method' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {} })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'missing' } })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo_num', arguments: { count: 'bad' } } })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'echo_num', arguments: { count: -1 } } })}\n`)
    input.end(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }))
    await new Promise(resolve => setTimeout(resolve, 25))
    mcp.close()
    mcp.close()
    expect(errors.some(line => line.includes('broken pipe'))).toBe(true)
  })
})
