import type { ChatMessage, OverviewData, Ticket } from '../../web/src/types.ts'
import { act, createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from '../../web/src/app.tsx'
import { TicketModal } from '../../web/src/components/ticket-modal.tsx'
import { resolveInitialLang, translate } from '../../web/src/i18n.ts'
import { BoardView } from '../../web/src/views/board-view.tsx'
import { ChatView } from '../../web/src/views/chat-view.tsx'
import { ControlView } from '../../web/src/views/control-view.tsx'
import { GoalsView } from '../../web/src/views/goals-view.tsx'
import { InboxView } from '../../web/src/views/inbox-view.tsx'
import { LogsView } from '../../web/src/views/logs-view.tsx'
import { WikiView } from '../../web/src/views/wiki-view.tsx'
import {
  installMiniDomEnvironment,
  MockEventSource,
  mountMiniRoot,
  setMockFetch,
  setNativeFormValue,
} from '../helpers/mini-dom.ts'

const API_GOALS = '/api/goals'
const API_WIKI_FILE = '/api/wiki/file'
const GOAL_FORM_SEL = '#new-goal-form'
const CREATE_GOAL_BTN_SEL = '#create-goal-btn'
const SCOPE_INPUT_SEL = ':scope input'

function tEn(key: Parameters<typeof translate>[1], parameters?: Record<string, string | number>): string {
  return translate('en', key, parameters)
}

function buildMinimalOverview(): OverviewData {
  const noInputsAttentionTicket: Ticket = {
    id: 'tkt_no_inputs',
    title: 'Attention without steps',
    goalId: 'g_alpha',
    channels: [{ source: 'webhook-x' }],
    attention: { question: 'Proceed with deploy?' },
  }
  return {
    daemonStatus: { status: 'ok' },
    policy: null,
    versions: { policy: [], sources: [] },
    sources: [{ id: 'probe-alpha', title: 'Alpha Probe', kind: 'cron', enabled: false, config: { goalId: 'g_alpha' } }],
    goals: [
      { id: 'g_alpha', slug: 'alpha', title: 'Alpha Goal', status: 'active', wikiPath: 'wiki/goals/alpha.md', consecutiveFailures: 0 },
      { id: 'g_beta', slug: 'beta', title: 'Beta Goal', status: 'paused', wikiPath: 'wiki/goals/beta.md', consecutiveFailures: 1 },
    ],
    tickets: [noInputsAttentionTicket],
    inboxCount: 1,
  }
}

describe('web UI write-error branches, zh-CN locale detection, and optimistic chat preservation', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('covers zh-CN language detection, Goals/Wiki/TicketModal write failures, and Logs/Control/Inbox empty fallbacks', async () => {
    const dom = installMiniDomEnvironment({ language: 'zh-CN', reducedMotion: false })
    cleanups.push(dom.cleanup)
    expect(resolveInitialLang()).toBe('zh-CN')

    const toasts: string[] = []
    const pushToast = (message: string): void => {
      toasts.push(message)
    }
    const overview = buildMinimalOverview()
    let isFailWikiRead = false

    setMockFetch(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method !== 'GET') {
        return { ok: false, status: 500, json: async () => ({ error: { message: `Mutate err: ${url}` } }) }
      }
      if (url === '/api/wiki') {
        return { ok: true, status: 200, json: async () => ({ files: ['wiki/a.md', 'wiki/b.md'] }) }
      }
      if (url.startsWith(`${API_WIKI_FILE}?`)) {
        if (isFailWikiRead) {
          return { ok: false, status: 404, json: async () => ({ error: { message: 'Missing wiki file' } }) }
        }
        return { ok: true, status: 200, json: async () => ({ path: 'wiki/a.md', content: '' }) }
      }
      if (url.startsWith('/api/logs')) {
        return { ok: true, status: 200, json: async () => ({ target: 'daemon', path: 'logs/daemon.log', lines: 0, content: '' }) }
      }
      if (url === '/api/plugins/panels') {
        return { ok: true, status: 200, json: async () => ({ panels: [] }) }
      }
      if (url.startsWith('/api/tickets/')) {
        return { ok: true, status: 200, json: async () => ({ ticket: overview.tickets[0], traces: [], terminal: null, diff: null, worktreePath: null }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    })

    const chatMessages: ChatMessage[] = [
      { id: 'a-stream', role: 'assistant', text: 'Streaming assistant reply text for animation frame.', at: '2026-11-30T12:00:00Z' },
    ]
    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    await act(async () => {
      root.render(createElement('div', null, createElement(GoalsView, {
        overview,
        t: tEn,
        onOpenTicket: () => {},
        onRefresh: async () => {},
        onToast: pushToast,
      }), createElement(WikiView, {
        t: tEn,
        onToast: pushToast,
      }), createElement(LogsView, {
        t: tEn,
        onToast: pushToast,
      }), createElement(ControlView, {
        overview,
        t: tEn,
        onRefresh: async () => {},
        onToast: pushToast,
      }), createElement(InboxView, {
        overview,
        t: tEn,
        onOpenTicket: () => {},
        onRefresh: async () => {},
        onToast: pushToast,
      }), createElement(BoardView, {
        overview,
        t: tEn,
        onOpenTicket: () => {},
      }), createElement(ChatView, {
        messages: chatMessages,
        isChatLoaded: true,
        overview,
        t: tEn,
        onAppendMessage: () => {},
        onRemoveMessage: () => {},
        onRefreshChat: async () => {},
        onOpenTicket: () => {},
        onRefresh: async () => {},
        onToast: pushToast,
      }), createElement(TicketModal, {
        ticketId: 'tkt_no_inputs',
        overview,
        t: tEn,
        onClose: () => {},
        onRefresh: async () => {},
        onToast: pushToast,
      })))
    })

    await act(async () => {
      dom.flushAnimationFrames()
    })

    const goalsSection = dom.document.querySelector('#view-goals')!
    await act(async () => {
      goalsSection.querySelectorAll(':scope .split-item')[1].click()
      setNativeFormValue(dom.document.querySelector('#goal-wiki-ta')!, '# Updated Goal Wiki')
      dom.document.querySelector(CREATE_GOAL_BTN_SEL)!.click()
    })
    const newGoalForm = dom.document.querySelector(GOAL_FORM_SEL)!
    await act(async () => {
      goalsSection.querySelector(':scope button[data-action="resume"]')!.click()
      goalsSection.querySelectorAll(':scope button').find(b => b.textContent.includes('Save'))!.click()
      setNativeFormValue(newGoalForm.querySelector(SCOPE_INPUT_SEL)!, 'Ship v1.0')
    })
    await act(async () => {
      newGoalForm.requestSubmit()
    })

    isFailWikiRead = true
    await act(async () => {
      dom.document.querySelector('#wiki-save-btn')!.click()
      dom.document.querySelectorAll('.wiki-item')[1].click()
    })

    const boardSection = dom.document.querySelector('#view-board')!
    const modal = dom.document.querySelector('#ticket-modal')!
    await act(async () => {
      setNativeFormValue(boardSection.querySelector(':scope select')!, 'g_alpha')
      modal.querySelector(':scope #modal-stop-btn')!.click()
      setNativeFormValue(modal.querySelector(SCOPE_INPUT_SEL)!, 'Followup fail check')
    })
    await act(async () => {
      modal.querySelector(':scope form')!.requestSubmit()
    })

    expect(toasts.some(m => m.includes(`Mutate err: ${API_GOALS}`))).toBe(true)
    expect(toasts.some(m => m.includes('/api/goals/g_beta/status'))).toBe(true)
    expect(toasts.some(m => m.includes(`Mutate err: ${API_WIKI_FILE}`))).toBe(true)
    expect(toasts.some(m => m.includes('Missing wiki file'))).toBe(true)
    expect(toasts.some(m => m.includes('/api/tickets/tkt_no_inputs/stop'))).toBe(true)
    expect(toasts.some(m => m.includes('/api/tickets/tkt_no_inputs/followup'))).toBe(true)
  })

  it('covers App pause failure and pending local message preservation across SSE', async () => {
    const dom = installMiniDomEnvironment({ language: 'en' })
    cleanups.push(dom.cleanup)
    const overview = buildMinimalOverview()
    let isFailPolicyPost = true

    setMockFetch(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method !== 'GET' && url === '/api/policy' && isFailPolicyPost) {
        return { ok: false, status: 500, json: async () => ({ error: { message: 'Pause rejected' } }) }
      }
      if (url === '/api/chat/messages') {
        return { ok: true, status: 200, json: async () => ({ thread: 'web-main', messages: [] }) }
      }
      if (method === 'POST' && url === '/api/chat') {
        return { ok: true, status: 200, json: async () => ({ triggerId: 'trg_pending', thread: 'web-main', replies: [] }) }
      }
      return { ok: true, status: 200, json: async () => overview }
    })

    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    await act(async () => {
      root.render(createElement(App))
    })
    expect(dom.document.querySelector('.sidebar-foot')!.textContent).toContain('0/3')

    await act(async () => {
      dom.document.querySelector('#pause-btn')!.click()
      dom.document.querySelector('button[data-view="chat"]')!.click()
    })
    expect(dom.document.querySelector('#toast')!.textContent).toContain('Pause rejected')
    isFailPolicyPost = false

    await act(async () => {
      setNativeFormValue(dom.document.querySelector('#chat-input')!, 'Keep pending bubble')
    })
    await act(async () => {
      dom.document.querySelector('#chat-form')!.requestSubmit()
    })
    const appSse = MockEventSource.instances.find(item => item.url === '/api/events')!
    await act(async () => {
      appSse.emit('chat', JSON.stringify({
        messages: [{ id: 'a-other', role: 'assistant', text: 'Unrelated notice', at: '2026-11-30T12:05:00Z' }],
      }))
    })
    expect(dom.document.querySelector('#chat-log')!.textContent).toContain('Keep pending bubble')
  })

  it('covers GoalsView happy-path mutations and empty goal list state', async () => {
    const dom = installMiniDomEnvironment({ language: 'en' })
    cleanups.push(dom.cleanup)
    const toasts: string[] = []
    let refreshes = 0
    const overview = buildMinimalOverview()

    setMockFetch(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'POST' && url === API_GOALS) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: 'g_beta', slug: 'ship-v2', title: 'Ship v2', status: 'active', wikiPath: 'wiki/goals/ship-v2.md', consecutiveFailures: 0 }),
        }
      }
      if (url.startsWith(`${API_WIKI_FILE}?`)) {
        return { ok: true, status: 200, json: async () => ({ path: 'wiki/goals/alpha.md', content: '# Loaded Goal Spec\n' }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    })

    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))
    await act(async () => {
      root.render(createElement(GoalsView, {
        overview,
        t: tEn,
        onOpenTicket: () => {},
        onRefresh: async () => { refreshes += 1 },
        onToast: (message) => { toasts.push(message) },
      }))
    })

    const goalsSection = dom.document.querySelector('#view-goals')!
    expect(dom.document.querySelector('#goal-wiki-ta')!.value).toContain('# Loaded Goal Spec')
    await act(async () => {
      goalsSection.querySelectorAll(':scope button').find(b => b.textContent.includes('Save'))!.click()
      goalsSection.querySelector(':scope button[data-action="pause"]')!.click()
      dom.document.querySelector(CREATE_GOAL_BTN_SEL)!.click()
    })
    const form = dom.document.querySelector(GOAL_FORM_SEL)!
    await act(async () => {
      form.requestSubmit()
      setNativeFormValue(form.querySelector(SCOPE_INPUT_SEL)!, '  Ship v2  ')
    })
    await act(async () => {
      form.requestSubmit()
    })
    expect(refreshes).toBe(2)
    expect(toasts.some(m => m.includes('Ship v2'))).toBe(true)

    await act(async () => {
      root.render(createElement(GoalsView, {
        overview: { ...overview, goals: [] },
        t: tEn,
        onOpenTicket: () => {},
        onRefresh: async () => {},
        onToast: () => {},
      }))
    })
    expect(dom.document.querySelector('#view-goals')!.textContent).toContain(tEn('goals.empty'))
  })
})
