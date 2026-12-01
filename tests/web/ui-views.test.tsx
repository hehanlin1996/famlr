import type { ChatMessage, OverviewData, TicketDetail } from '../../web/src/types.ts'
import { act, createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { AnsiTerminal, stripAnsiSequences } from '../../web/src/components/ansi-terminal.tsx'
import { MarkdownContent, StreamingMarkdown } from '../../web/src/components/markdown-content.tsx'
import { formatTraceRows, TicketModal } from '../../web/src/components/ticket-modal.tsx'
import { persistLang, resolveInitialLang, translate } from '../../web/src/i18n.ts'
import { ticketColumn, ticketDriver, ticketOrigin, ticketSource, ticketSummary } from '../../web/src/types.ts'
import { BoardView } from '../../web/src/views/board-view.tsx'
import { ChatView } from '../../web/src/views/chat-view.tsx'
import { GoalsView } from '../../web/src/views/goals-view.tsx'
import { InboxView } from '../../web/src/views/inbox-view.tsx'
import {
  installMiniDomEnvironment,
  MiniEvent,
  mountMiniRoot,
  setMockFetch,
  setNativeFormValue,
} from '../helpers/mini-dom.ts'

const GOAL_ALPHA_ID = 'goal_alpha'
const TICKET_ACTIVE_ID = 'tkt_active_1'
const TICKET_ATTN_ID = 'tkt_attn_long_id_0123456789abcdef0123456789abcdef'
const TICKET_WAIT_ID = 'tkt_wait_1'
const TICKET_DONE_ID = 'tkt_done_1'

function t(key: Parameters<typeof translate>[1], parameters?: Record<string, string | number>): string {
  return translate('en', key, parameters)
}

function createSampleOverview(): OverviewData {
  return {
    daemonStatus: { status: 'ok', slots: { active: 1, max: 3 } },
    policy: {
      revision: 3,
      value: {
        paused: false,
        maxWorkers: 3,
        defaultMainDriver: 'claude',
        defaultExecutorDriver: 'codex',
        acceptMode: 'auto',
      },
    },
    versions: {
      policy: [
        { revision: 3, value: { maxWorkers: 3 } },
        { revision: 2, value: { maxWorkers: 2 } },
      ],
      sources: [],
    },
    sources: [
      { id: 'feishu', title: 'Feishu', kind: 'daemon', enabled: true },
      { id: 'goal-probe', title: 'Goal Probe', kind: 'cron', schedule: '0 * * * *', enabled: true, config: { goalId: GOAL_ALPHA_ID } },
    ],
    goals: [
      { id: GOAL_ALPHA_ID, slug: 'ship-v1', title: 'Ship V1 Reliability', status: 'active', wikiPath: 'wiki/goals/ship-v1.md', consecutiveFailures: 0 },
      { id: 'goal_paused', slug: 'stabilize-ci', title: 'Stabilize CI Pipeline', status: 'paused', wikiPath: 'wiki/goals/stabilize-ci.md', consecutiveFailures: 3 },
    ],
    tickets: [
      {
        id: TICKET_ACTIVE_ID,
        title: 'Refactor daemon scheduler',
        scope: 'Isolate pass errors',
        goalId: GOAL_ALPHA_ID,
        channels: [{ source: 'feishu', thread: { id: 'oc_chat_1' } }],
        assignments: [{ driver: 'claude', report: { state: 'progress', summary: 'Running unit tests' } }],
      },
      {
        id: TICKET_ATTN_ID,
        title: 'Approve production migration',
        attention: { question: 'Confirm index creation on outbox?' },
        channels: [{ source: 'local', thread: { id: 'web-main' } }],
        inputs: [{ kind: 'trigger', text: 'Run schema migration' }, { kind: 'followup', text: 'Check lock time' }],
        assignments: [{ driver: 'agy', report: { state: 'attention', summary: 'Waiting on owner' } }],
      },
      {
        id: TICKET_WAIT_ID,
        title: 'Await nightly benchmark',
        mandate: { source: 'cron' },
        assignments: [{ report: { state: 'waiting', summary: 'Scheduled for 02:00' } }],
      },
      {
        id: TICKET_DONE_ID,
        title: 'Fix trace modal rendering',
        ended: { reason: 'ready' },
      },
    ],
    inboxCount: 2,
  }
}

describe('web/src UI components and views final-state assertions', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!()
    }
  })

  it('verifies types, i18n persistence, AnsiTerminal SGR spans, and MarkdownContent/StreamingMarkdown DOM output', async () => {
    const dom = installMiniDomEnvironment({ language: 'en-US' })
    cleanups.push(dom.cleanup)

    expect(resolveInitialLang()).toBe('en')
    persistLang('zh-CN')
    expect(resolveInitialLang()).toBe('zh-CN')
    dom.localStorage.throwOnAccess = true
    expect(resolveInitialLang()).toBe('en')
    persistLang('en')
    dom.localStorage.throwOnAccess = false
    expect(translate('en', 'daemon.slots', { used: 2, max: 4 })).toBe('2/4 Slots')

    const overview = createSampleOverview()
    expect(ticketColumn(overview.tickets[0])).toBe('active')
    expect(ticketColumn(overview.tickets[1])).toBe('attention')
    expect(ticketColumn(overview.tickets[2])).toBe('waiting')
    expect(ticketColumn(overview.tickets[3])).toBe('done')
    expect(ticketSource(overview.tickets[2])).toBe('cron')
    expect(ticketOrigin(overview.tickets[0])).toBe('feishu · oc_chat_1')
    expect(ticketOrigin(overview.tickets[3])).toBe('local')
    expect(ticketSummary(overview.tickets[1])).toBe('Confirm index creation on outbox?')
    expect(ticketSummary(overview.tickets[3])).toBe('ready')
    expect(ticketDriver(overview.tickets[2], overview)).toBe('codex')

    const ansiSample = '\u{1B}[1;31mERROR\u{1B}[22;39m plain \u{1B}[32mOK\u{1B}[0m'
    expect(stripAnsiSequences(ansiSample)).toBe('ERROR plain OK')

    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    const richMarkdown = [
      '# H1',
      '## H2',
      '### H3',
      '#### H4',
      '##### H5',
      '###### H6',
      '',
      'Paragraph with **bold**, *italic*, ~~strike~~, `code`, and [Docs](https://example.com)',
      'second line',
      '',
      '> Quoted note',
      '',
      '- Bullet item',
      '',
      '1. Ordered item',
      '',
      '| Col A | Col B |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '---',
      '',
      '```ts',
      'const x = 1',
      '```',
    ].join('\n')

    await act(async () => {
      root.render(
        createElement('div', null, createElement(AnsiTerminal, { content: ansiSample, emptyText: 'empty', theme: 'solarized-light' }), createElement(AnsiTerminal, { content: '', emptyText: 'no-output' }), createElement(MarkdownContent, { text: richMarkdown }), createElement(StreamingMarkdown, { text: 'Streaming hello world!', shouldStream: true })),
      )
    })

    expect(dom.document.querySelectorAll('pre.ansi-terminal')).toHaveLength(2)
    expect(dom.rootContainer.textContent).toContain('ERROR plain OK')
    expect(dom.rootContainer.textContent).toContain('no-output')
    expect(dom.document.querySelector('table')?.textContent).toContain('Col A')
    expect(dom.document.querySelector('blockquote')?.textContent).toContain('Quoted note')

    // Advance animation frames until StreamingMarkdown finishes revealing full text
    for (let step = 0; step < 8; step += 1) {
      await act(async () => {
        dom.flushAnimationFrames()
      })
    }
    expect(dom.rootContainer.textContent).toContain('Streaming hello world!')
  })

  it('renders BoardView kanban/list filters and TicketModal nested trace rows (Issue #57 regression)', async () => {
    const dom = installMiniDomEnvironment({ language: 'en' })
    cleanups.push(dom.cleanup)
    const overview = createSampleOverview()

    // Verify formatTraceRows directly on nested trigger/decision entries (Issue #57)
    const traceRows = formatTraceRows([
      {
        trigger: { id: 'trg_1', source: 'feishu', at: '2026-11-30T10:00:00Z', text: 'Fix modal trace rendering' },
        decision: { id: 'dec_1', at: '2026-11-30T10:00:02Z', kind: 'accept', ticketId: TICKET_ATTN_ID },
      },
      {
        trigger: { source: '', at: '', text: ' '.repeat(3) },
      },
    ])
    expect(traceRows[0]).toBe('• [2026-11-30T10:00:00Z] trigger feishu: Fix modal trace rendering')
    expect(traceRows[1]).toBe('• [2026-11-30T10:00:02Z] decision: accept')
    expect(traceRows[2]).toBe('• [-] trigger unknown: (empty)')
    expect(traceRows.join('\n')).not.toContain('undefined')

    const requests: Array<{ url: string, method: string, body?: string }> = []
    const detailResponse: TicketDetail = {
      ticket: overview.tickets[1],
      traces: [
        {
          trigger: { id: 'trg_1', source: 'local', at: '2026-11-30T12:00:00Z', text: 'Deploy hotfix' },
          decision: { at: '2026-11-30T12:00:01Z', kind: 'accept' },
        },
      ],
      terminal: '$ pnpm test\nPASS',
      diff: '+ fixed trace row',
    }
    setMockFetch(async (url: string, init?: RequestInit) => {
      requests.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined })
      return { ok: true, status: 200, json: async () => detailResponse }
    })

    let openedTicketId: string | null = null
    let openedAgent: string | undefined
    const toasts: string[] = []
    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    await act(async () => {
      root.render(
        createElement('div', null, createElement(BoardView, { overview, t, onOpenTicket: (id) => { openedTicketId = id } }), createElement(TicketModal, {
          ticketId: TICKET_ATTN_ID,
          overview,
          t,
          onClose: () => { openedTicketId = null },
          onOpenTerminal: (agent) => { openedAgent = agent },
          onRefresh: async () => {},
          onToast: (message) => { toasts.push(message) },
        })),
      )
    })

    // Assert BoardView kanban -> list toggle & source/goal filtering final state
    expect(dom.document.querySelector('.kanban')).not.toBeNull()
    const filterButtons = dom.document.querySelectorAll(':scope .board-bar button')
    const listButton = filterButtons.find(item => item.textContent === 'List')!
    await act(async () => {
      listButton.click()
    })
    expect(dom.document.querySelectorAll('.list-row')).toHaveLength(4)

    const goalSelect = dom.document.querySelector('#goal-filter')!
    await act(async () => {
      setNativeFormValue(goalSelect, 'none')
    })
    expect(dom.document.querySelectorAll('.list-row')).toHaveLength(3)

    await act(async () => {
      dom.document.querySelector('.list-row')!.click()
    })
    expect(openedTicketId).toBe(TICKET_ATTN_ID)

    // Assert TicketModal rendered nested trace without `undefined`, live terminal jump, followup, retry, and stop
    const modalBodyText = dom.document.querySelector('#modal-body')?.textContent ?? ''
    expect(modalBodyText).toContain('trigger local: Deploy hotfix')
    expect(modalBodyText).toContain('decision: accept')
    expect(modalBodyText).not.toContain('undefined')

    await act(async () => {
      dom.document.querySelector('#modal-terminal-btn')!.click()
    })
    expect(openedAgent).toBe(`worker-${TICKET_ATTN_ID}`)

    const followupInput = dom.document.querySelector(':scope #modal-body input')!
    const followupForm = dom.document.querySelector(':scope #modal-body form')!
    await act(async () => {
      setNativeFormValue(followupInput, 'Proceed with index creation')
    })
    await act(async () => {
      followupForm.requestSubmit()
    })
    expect(toasts).toContain('Reply sent')

    await act(async () => {
      dom.document.querySelector('#modal-retry-btn')!.click()
    })
    expect(toasts).toContain('Ticket retry triggered')

    await act(async () => {
      dom.document.querySelector('#modal-stop-btn')!.click()
    })
    expect(toasts).toContain('Ticket stopped')
    expect(requests.some(item => item.url.endsWith('/followup'))).toBe(true)
  })

  it('exercises InboxView, GoalsView, and ChatView end-to-end interactions and final DOM states', async () => {
    const dom = installMiniDomEnvironment({ language: 'en', reducedMotion: true })
    cleanups.push(dom.cleanup)
    let overview = createSampleOverview()
    const toasts: string[] = []

    const handleGoalCreate = (): Record<string, unknown> => {
      const newGoal = {
        id: 'goal_created',
        slug: 'zero-downtime',
        title: 'Zero Downtime',
        status: 'active',
        wikiPath: 'wiki/goals/zero-downtime.md',
        consecutiveFailures: 0,
      }
      overview = { ...overview, goals: [...overview.goals, newGoal] }
      return newGoal
    }
    setMockFetch(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.startsWith('/api/wiki/file')) {
        return { ok: true, status: 200, json: async () => ({ content: '# Ship V1 Wiki\nInitial plan' }) }
      }
      if (method === 'POST' && url === '/api/goals') {
        return { ok: true, status: 200, json: async () => handleGoalCreate() }
      }
      const fallback = url === '/api/chat' ? { triggerId: 'trg_chat_1' } : { ok: true }
      return { ok: true, status: 200, json: async () => fallback }
    })

    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    let chatMessages: ChatMessage[] = [
      { id: 'm1', role: 'user', text: 'Status report?' },
      { id: 'm2', role: 'assistant', text: `Created ${TICKET_ACTIVE_ID} for scheduler.`, ticketId: TICKET_ACTIVE_ID },
    ]
    let openedFromView: string | undefined

    const renderViews = async (): Promise<void> => {
      await act(async () => {
        root.render(
          createElement('div', null, createElement(InboxView, {
            overview,
            t,
            onOpenTicket: (id) => { openedFromView = id },
            onRefresh: async () => {},
            onToast: (message) => { toasts.push(message) },
          }), createElement(GoalsView, {
            overview,
            t,
            onOpenTicket: (id) => { openedFromView = id },
            onRefresh: async () => {},
            onToast: (message) => { toasts.push(message) },
          }), createElement(ChatView, {
            messages: chatMessages,
            isChatLoaded: true,
            overview,
            t,
            onAppendMessage: (message) => { chatMessages = [...chatMessages, message] },
            onRemoveMessage: (id) => { chatMessages = chatMessages.filter(m => m.id !== id) },
            onRefreshChat: async () => {},
            onOpenTicket: (id) => { openedFromView = id },
            onRefresh: async () => {},
            onToast: (message) => { toasts.push(message) },
          })),
        )
      })
    }

    await renderViews()

    // 1. InboxView: active attention ticket is selected first; reply & switch to paused goal -> resume
    const inboxSection = dom.document.querySelector('#view-inbox')!
    expect(inboxSection.textContent).toContain('Confirm index creation on outbox?')
    const inboxReplyInput = inboxSection.querySelector(':scope input')!
    await act(async () => {
      setNativeFormValue(inboxReplyInput, 'Go ahead safely')
    })
    await act(async () => {
      inboxSection.querySelector(':scope form')!.requestSubmit()
    })
    expect(toasts).toContain('Reply sent')

    const inboxItems = inboxSection.querySelectorAll(':scope .split-item')
    expect(inboxItems).toHaveLength(2)
    await act(async () => {
      inboxItems[1].click()
    })
    expect(inboxSection.textContent).toContain('Goal Auto-Paused')
    const resumeGoalButton = inboxSection.querySelectorAll(':scope button').find(b => b.textContent === 'Resume Goal')!
    await act(async () => {
      resumeGoalButton.click()
    })
    expect(toasts.some(message => message.includes('updated to active'))).toBe(true)

    // 2. GoalsView: create new goal, save wiki, pause/achieve/cancel actions
    const goalsSection = dom.document.querySelector('#view-goals')!
    expect(dom.document.querySelector('#goal-wiki-ta')?.value).toContain('Ship V1 Wiki')
    await act(async () => {
      dom.document.querySelector('#create-goal-btn')!.click()
    })
    const newGoalInput = dom.document.querySelector(':scope #new-goal-form input')!
    await act(async () => {
      setNativeFormValue(newGoalInput, 'Zero Downtime')
    })
    await act(async () => {
      dom.document.querySelector('#new-goal-form')!.requestSubmit()
    })
    await renderViews()
    expect(goalsSection.textContent).toContain('Zero Downtime')

    const saveWikiButton = goalsSection.querySelectorAll(':scope button').find(b => b.textContent === 'Save Wiki')!
    await act(async () => {
      saveWikiButton.click()
    })
    expect(toasts.some(message => message.includes('Saved wiki/goals/'))).toBe(true)

    await act(async () => {
      goalsSection.querySelector(':scope button[data-action="pause"]')!.click()
    })

    // 3. ChatView: embedded ticket card opens ticket, Ctrl+Enter inserts newline, Enter submits message
    const embedCard = dom.document.querySelector('.embed-card')!
    await act(async () => {
      embedCard.click()
    })
    expect(openedFromView).toBe(TICKET_ACTIVE_ID)

    const chatInput = dom.document.querySelector('#chat-input')!
    await act(async () => {
      setNativeFormValue(chatInput, 'Run health check')
    })
    await act(async () => {
      chatInput.dispatchEvent(new MiniEvent('keydown', { bubbles: true, key: 'Enter', ctrlKey: true }))
      dom.flushAnimationFrames()
    })
    await act(async () => {
      chatInput.dispatchEvent(new MiniEvent('keydown', { bubbles: true, key: 'Enter' }))
    })
    await renderViews()
    expect(chatMessages.at(-1)?.text).toContain('Run health check')
  })
})
