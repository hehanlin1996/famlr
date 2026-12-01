import type { ChatMessage, OverviewData, Ticket } from '../../web/src/types.ts'
import { act, createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { apiFetch } from '../../web/src/api.ts'
import { App } from '../../web/src/app.tsx'
import { TicketModal } from '../../web/src/components/ticket-modal.tsx'
import { translate } from '../../web/src/i18n.ts'
import { BoardView } from '../../web/src/views/board-view.tsx'
import { ChatView } from '../../web/src/views/chat-view.tsx'
import { TerminalsView } from '../../web/src/views/terminals-view.tsx'
import {
  installMiniDomEnvironment,
  MockEventSource,
  mountMiniRoot,
  setMockFetch,
  setMockLocation,
  setNativeFormValue,
} from '../helpers/mini-dom.ts'

const TERMINALS_NAV_SELECTOR = 'button[data-view="terminals"]'

function tEn(key: Parameters<typeof translate>[1], parameters?: Record<string, string | number>): string {
  return translate('en', key, parameters)
}

function createLiveOverview(): OverviewData {
  return {
    daemonStatus: { status: 'ok', slots: { active: 2, max: 4 } },
    policy: {
      revision: 4,
      value: {
        paused: false,
        maxWorkers: 4,
        defaultMainDriver: 'claude',
        defaultExecutorDriver: 'codex',
        acceptMode: 'auto',
      },
    },
    versions: {
      policy: [
        { revision: 4, value: { maxWorkers: 4 } },
        { revision: 3, value: { maxWorkers: 2 } },
      ],
      sources: [],
    },
    sources: [
      { id: 'feishu', title: 'Feishu', kind: 'daemon', enabled: true },
    ],
    goals: [
      { id: 'g1', slug: 'rel', title: 'Reliability', status: 'active', wikiPath: 'wiki/goals/rel.md', consecutiveFailures: 0 },
    ],
    tickets: [
      {
        id: 'tkt_app_1',
        title: 'Verify Web Console Coverage',
        assignments: [{ driver: 'claude', report: { state: 'progress', summary: 'Testing App container' } }],
      },
    ],
    inboxCount: 0,
  }
}

interface MockAppBackendState {
  overview: OverviewData
  wikiFiles: string[]
  wikiContents: Map<string, string>
  sentTerminalPayloads: Array<Record<string, unknown>>
}

const STATIC_PANELS = {
  panels: [
    { id: 'p-cards', pluginId: 'rt', title: 'Runtime Metrics', payload: { kind: 'cards', items: [{ label: 'Node', value: 'v24', detail: 'LTS' }] } },
    { id: 'p-list', pluginId: 'rt', title: 'Active Hooks', payload: { kind: 'list', items: ['turn_end'] } },
    { id: 'p-md', pluginId: 'rt', title: 'Notes', payload: { kind: 'markdown', content: 'Ready' } },
  ],
}

const STATIC_GET_HANDLERS: Readonly<Partial<Record<string, (state: MockAppBackendState) => unknown>>> = {
  '/api/overview': state => state.overview,
  '/api/chat/messages': () => ({
    thread: 'web-main',
    messages: [
      { id: 'u1', role: 'user', text: 'Hello famlr', at: '2026-11-30T10:00:00Z' },
      { id: 'a1', role: 'assistant', text: 'Ready on **tkt_app_1**.', at: '2026-11-30T10:00:02Z', ticketIds: ['tkt_app_1'] },
    ],
  }),
  '/api/plugins/panels': () => STATIC_PANELS,
  '/api/hosts/sessions': () => ({
    available: true,
    backend: 'herdr',
    allowTerminalInput: true,
    sessions: [
      { paneId: 'w0:p0', agentName: 'famlr-main', title: 'Main Coordinator', state: 'idle', cwd: '/repo/wiki' },
      { paneId: 'w0:p1', agentName: 'worker-tkt_app_1', title: 'Worker 1', state: 'working', cwd: '/repo/work' },
    ],
  }),
  '/api/wiki': state => ({ files: state.wikiFiles }),
}

function handleGetEndpoint(url: string, state: MockAppBackendState): unknown {
  const direct = STATIC_GET_HANDLERS[url]
  if (direct) {
    return direct(state)
  }
  if (url.startsWith('/api/wiki/file?')) {
    const filePath = new URL(url, 'http://127.0.0.1').searchParams.get('path') ?? ''
    return { path: filePath, content: state.wikiContents.get(filePath) ?? '' }
  }
  if (url.startsWith('/api/logs')) {
    const target = new URL(url, 'http://127.0.0.1').searchParams.get('target') ?? 'daemon'
    return { target, content: target === 'daemon' ? '[daemon] line 1\n[daemon] line 2' : '' }
  }
  return {
    ticket: state.overview.tickets[0],
    traces: [{
      trigger: { id: 'tr_app_1', at: '2026-11-30T10:00:00Z', source: 'local', text: 'Hello famlr' },
      evalId: 'eval_app_1',
      decision: { id: 'dec_app_1', at: '2026-11-30T10:00:01Z', kind: 'accept', reason: 'background work' },
    }],
  }
}

function applyPostMutation(url: string, parsedBody: Record<string, unknown>, state: MockAppBackendState): void {
  switch (url) {
    case '/api/policy/pause': {
      state.overview = { ...state.overview, policy: { revision: 5, value: { ...state.overview.policy?.value, paused: Boolean(parsedBody.paused) } } }
      return
    }
    case '/api/policy': {
      state.overview = { ...state.overview, policy: { revision: 6, value: { ...state.overview.policy?.value, ...parsedBody } } }
      return
    }
    case '/api/sources/feishu/toggle': {
      state.overview = { ...state.overview, sources: state.overview.sources.map(s => ({ ...s, enabled: !s.enabled })) }
      return
    }
    case '/api/wiki/file': {
      state.wikiContents.set(String(parsedBody.path), String(parsedBody.content))
      return
    }
    default: {
      if (url.endsWith('/input')) {
        state.sentTerminalPayloads.push(parsedBody)
      }
    }
  }
}

function installAppMockBackend(state: MockAppBackendState): void {
  setMockFetch(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (method === 'GET') {
      return { ok: true, status: 200, json: async () => handleGetEndpoint(url, state) }
    }
    const parsedBody = typeof init?.body === 'string' && init.body !== ''
      ? (JSON.parse(init.body) as Record<string, unknown>)
      : {}
    applyPostMutation(url, parsedBody, state)
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  })
}

describe('e2e Web UI App shell, SSE live sync, navigation, Terminals, Wiki, Control, and Logs', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!()
    }
  })

  it('persists ?token= query parameter into sessionStorage and injects Authorization + SSE token URLs', async () => {
    const dom = installMiniDomEnvironment({ url: 'http://127.0.0.1:4310/?token=my-web-secret' })
    cleanups.push(dom.cleanup)

    const seenHeaders: Array<Record<string, string>> = []
    setMockFetch(async (_url: string, init?: RequestInit) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>)
      return { ok: true, status: 200, json: async () => createLiveOverview() }
    })

    await apiFetch('/api/overview')
    expect(dom.sessionStorage.getItem('famlr.webToken')).toBe('my-web-secret')
    expect(seenHeaders[0].authorization).toBe('Bearer my-web-secret')

    // Subsequent calls without query parameter still read from sessionStorage
    setMockLocation('http://127.0.0.1:4310/')
    await apiFetch('/api/overview', { method: 'POST', body: JSON.stringify({ ping: 1 }) })
    expect(seenHeaders[1].authorization).toBe('Bearer my-web-secret')
    expect(seenHeaders[1]['content-type']).toBe('application/json')

    // HTTP error surfaces structured error message
    setMockFetch(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: { message: 'Missing bearer token' } }),
    }))
    await expect(apiFetch('/api/policy')).rejects.toThrow('Missing bearer token')

    // Non-JSON error body falls back to HTTP status string
    setMockFetch(async () => ({
      ok: false,
      status: 502,
      json: async () => {
        throw new Error('invalid json')
      },
    }))
    await expect(apiFetch('/api/policy')).rejects.toThrow('HTTP 502')
  })

  it('drives App container across Sidebar, SSE updates, ControlView, TerminalsView, WikiView, and LogsView', async () => {
    const dom = installMiniDomEnvironment({ url: 'http://127.0.0.1:4310/?token=app-tok', language: 'en' })
    cleanups.push(dom.cleanup)

    const state: MockAppBackendState = {
      overview: createLiveOverview(),
      wikiFiles: ['wiki/index.md', 'wiki/projects/famlr.md'],
      wikiContents: new Map([
        ['wiki/index.md', '# Durable Memory\n- System ready'],
        ['wiki/projects/famlr.md', '# Famlr Project\n- Architecture notes'],
      ]),
      sentTerminalPayloads: [],
    }
    installAppMockBackend(state)

    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    await act(async () => {
      root.render(createElement(App))
    })

    // Sidebar status, pause toggle, & language toggle
    expect(dom.document.querySelector('.sidebar-foot')!.textContent).toContain('Daemon Running')
    expect(dom.document.querySelector('.sidebar-foot')!.textContent).toContain('2/4')
    const sse = MockEventSource.instances.find(item => item.url.startsWith('/api/events'))!
    expect(sse.url).toContain('token=app-tok')

    await act(async () => {
      dom.document.querySelector('#pause-btn')!.click()
      dom.document.querySelector('#lang-toggle')!.click()
    })
    expect(dom.document.documentElement.lang).toBe('zh-CN')
    await act(async () => {
      dom.document.querySelector('#lang-toggle')!.click()
    })
    expect(dom.document.documentElement.lang).toBe('en')

    // Mobile drawer open + backdrop close
    await act(async () => {
      dom.document.querySelector('#mobile-menu-btn')!.click()
    })
    expect(dom.document.querySelector('#sidebar-backdrop')!.className).toContain('open')
    await act(async () => {
      dom.document.querySelector('#sidebar-backdrop')!.click()
    })
    expect(dom.document.querySelector('#sidebar-backdrop')!.className).not.toContain('open')

    // SSE live overview + chat update
    await act(async () => {
      sse.emit('overview', JSON.stringify({
        ...state.overview,
        inboxCount: 2,
      }))
      sse.emit('chat', JSON.stringify({
        messages: [
          { id: 'u1', role: 'user', text: 'Hello famlr', at: '2026-11-30T10:00:00Z' },
          { id: 'a2', role: 'assistant', text: 'Live SSE update received.', at: '2026-11-30T10:01:00Z' },
        ],
      }))
    })
    const inboxNav = dom.document.querySelector('button[data-view="inbox"]')!
    expect(inboxNav.querySelector(':scope .badge')!.textContent).toBe('2')

    // Navigate to ControlView and mutate policy + source toggle + rollback
    await act(async () => {
      dom.document.querySelector('button[data-view="control"]')!.click()
    })
    expect(dom.document.querySelector('#view-control')!.textContent).toContain('Runtime Metrics')
    await act(async () => {
      setNativeFormValue(dom.document.querySelector('#ctrl-max-workers')!, '6')
      setNativeFormValue(dom.document.querySelector('#ctrl-main-driver')!, 'agy')
      dom.document.querySelector('#ctrl-rollback-btn')!.click()
    })
    const controlButtons = dom.document.querySelector('#view-control')!.querySelectorAll(':scope button')
    await act(async () => {
      controlButtons.find(b => b.textContent === 'Enabled')!.click()
    })
    expect(dom.document.querySelector('#view-control')!.textContent).toContain('Disabled')

    // TerminalsView
    await act(async () => {
      dom.document.querySelector(TERMINALS_NAV_SELECTOR)!.click()
    })
    const streamSse = MockEventSource.instances.find(item => item.url.includes('/api/hosts/sessions/'))!
    expect(streamSse.url).toContain('token=app-tok')
    await act(async () => {
      streamSse.emit('snapshot', JSON.stringify({ text: '\u{1B}[32mline-1\u{1B}[0m\nline-2\n' }))
      streamSse.emit('delta', JSON.stringify({ segments: [{ copyStart: 0, copyLines: 1 }, { text: 'line-2-updated\n' }] }))
    })
    expect(dom.document.querySelector('pre.ansi-terminal')!.textContent).toBe('line-1\nline-2-updated\n')

    const terminalView = dom.document.querySelector('#view-terminals')!
    await act(async () => {
      setNativeFormValue(dom.document.querySelector('#terminal-theme-select')!, 'tokyo-night')
      terminalView.querySelectorAll(':scope button').find(b => b.textContent === 'Copy')!.click()
      dom.document.querySelector('#terminal-lock-toggle')!.click()
    })
    expect(dom.clipboardWrites).toContain('line-1\nline-2-updated\n')

    const terminalInput = dom.document.querySelector('#terminal-input-box')!
    await act(async () => {
      setNativeFormValue(terminalInput, 'status')
    })
    await act(async () => {
      terminalView.querySelector(':scope form')!.requestSubmit()
      terminalView.querySelectorAll(':scope button').find(b => b.textContent === 'Enter')!.click()
    })
    expect(state.sentTerminalPayloads).toEqual([{ text: 'status' }, { keys: ['Enter'] }])

    // WikiView
    await act(async () => {
      dom.document.querySelector('button[data-view="wiki"]')!.click()
    })
    expect(dom.document.querySelector('#wiki-editor')!.value).toContain('Durable Memory')
    await act(async () => {
      dom.document.querySelectorAll('.wiki-item')[1].click()
    })
    expect(dom.document.querySelector('#wiki-name')!.textContent).toBe('wiki/projects/famlr.md')
    await act(async () => {
      setNativeFormValue(dom.document.querySelector('#wiki-editor')!, '# Updated Architecture')
    })
    await act(async () => {
      dom.document.querySelector('#wiki-save-btn')!.click()
    })
    expect(state.wikiContents.get('wiki/projects/famlr.md')).toBe('# Updated Architecture')

    // LogsView
    await act(async () => {
      dom.document.querySelector('button[data-view="logs"]')!.click()
    })
    expect(dom.document.querySelector('#logs-pre')!.textContent).toContain('[daemon] line 1')
    const logPills = dom.document.querySelector('#log-target-pills')!.querySelectorAll(':scope button')
    await act(async () => {
      logPills.find(b => b.textContent === 'cron')!.click()
    })
    expect(dom.document.querySelector('#logs-pre')!.textContent).toBe('No log output.')
    await act(async () => {
      dom.document.querySelector('#logs-refresh-btn')!.click()
    })
  })

  it('covers TerminalsView stored theme, matched initialAgentName, bare panes, unavailable host, and delta defaults', async () => {
    const dom = installMiniDomEnvironment({ language: 'en' })
    cleanups.push(dom.cleanup)
    dom.localStorage.setItem('famlr.terminalTheme', 'tokyo-night')

    let isAvailable = true
    setMockFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => (isAvailable
        ? { available: true, sessions: [{ paneId: 'bare-1' }, { paneId: 'match-2', agentName: 'worker-target' }] }
        : { available: false }),
    }))

    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    await act(async () => {
      root.render(createElement(TerminalsView, { initialAgentName: 'worker-target', t: tEn, onToast: () => {} }))
    })
    expect(dom.document.querySelector('pre.ansi-terminal')!.className).toContain('theme-tokyo-night')

    const stream = MockEventSource.instances.at(-1)!
    await act(async () => {
      stream.emit('delta', JSON.stringify({}))
      stream.emit('snapshot', JSON.stringify({}))
      stream.emit('snapshot', JSON.stringify({ text: 'alpha\nbeta' }))
      stream.emit('delta', JSON.stringify({ segments: [{ copyLines: 1 }, { text: 'gamma' }] }))
      dom.document.querySelector('#terminal-lock-toggle')!.click()
      dom.document.querySelector('#terminals-refresh-btn')!.click()
    })
    expect(dom.document.querySelector('pre.ansi-terminal')!.textContent).toBe('alpha\ngamma')

    // Empty submit is ignored; switching to bare pane renders paneId fallback; refresh when unavailable shows empty-note
    const terminalSection = dom.document.querySelector('#view-terminals')!
    await act(async () => {
      terminalSection.querySelector(':scope form')!.requestSubmit()
      terminalSection.querySelector(':scope .split-item')!.click()
    })
    isAvailable = false
    await act(async () => {
      dom.document.querySelector('#terminals-refresh-btn')!.click()
    })
    expect(terminalSection.textContent).toContain('unavailable')
  })

  it('covers ChatView inline ticket extraction, paused waiting state, null TicketModal, and BoardView unlinked goal filter', async () => {
    const dom = installMiniDomEnvironment({ language: 'en', reducedMotion: true })
    cleanups.push(dom.cleanup)

    const bareTicket: Ticket = { id: 'ticket_bare_01', title: '' }
    const overview: OverviewData = {
      ...createLiveOverview(),
      policy: { revision: 2, value: { paused: true } },
      tickets: [...createLiveOverview().tickets, bareTicket],
    }
    setMockFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ticket: { ...bareTicket, inputs: [{ kind: 'user', text: '[FAMLR WORKER INPUTS]' }] },
        traces: [{
          trigger: { id: 'tr_empty', at: '', source: '', text: '[FAMLR WORKER INPUTS]' },
          evalId: 'ev_empty',
          decision: { id: 'd_empty', at: '', kind: '' },
        }],
      }),
    }))

    const chatMessages: ChatMessage[] = [
      { id: 'a-code', role: 'assistant', text: 'Ref ticket_bare_01 and ticket_missing_99\n```\nplain\n```', at: '2026-11-30T10:00:00Z' },
      { id: 'u-pend', role: 'user', text: 'Pending while paused', at: '2026-11-30T10:01:00Z' },
    ]
    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    await act(async () => {
      root.render(createElement('div', null, createElement(ChatView, {
        messages: chatMessages,
        isChatLoaded: true,
        overview,
        t: tEn,
        onAppendMessage: () => {},
        onRemoveMessage: () => {},
        onRefreshChat: async () => {},
        onOpenTicket: () => {},
        onRefresh: async () => {},
        onToast: () => {},
      }), createElement(BoardView, {
        overview,
        t: tEn,
        onOpenTicket: () => {},
      }), createElement(TicketModal, {
        ticketId: null,
        overview,
        t: tEn,
        onClose: () => {},
        onRefresh: async () => {},
        onToast: () => {},
      }), createElement(TicketModal, {
        ticketId: 'ticket_bare_01',
        overview,
        t: tEn,
        onClose: () => {},
        onRefresh: async () => {},
        onToast: () => {},
      })))
    })

    const modals = dom.document.querySelectorAll('.modal-bg')
    const boardSection = dom.document.querySelector('#view-board')!
    expect(dom.document.querySelector('#chat-log')!.textContent).toContain('paused')
    await act(async () => {
      dom.document.querySelector('#chat-form')!.requestSubmit()
      setNativeFormValue(boardSection.querySelector(':scope select')!, 'none')
      modals[0].querySelector(':scope #modal-stop-btn')!.click()
      modals[1].querySelector(':scope form')!.requestSubmit()
    })
    expect(modals[1].textContent).toContain('unknown')
  })

  it('mounts App cleanly via web/src/main.tsx entrypoint when #root exists', async () => {
    const dom = installMiniDomEnvironment({ language: 'en' })
    cleanups.push(dom.cleanup)

    setMockFetch(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (url.startsWith('/api/chat/messages') ? { thread: 'web-main', messages: [] } : createLiveOverview()),
    }))

    await act(async () => {
      await import('../../web/src/main.tsx')
      await new Promise(resolve => setTimeout(resolve, 15))
    })
    expect(dom.rootContainer.querySelector(':scope .app')).not.toBeNull()
  })
})
