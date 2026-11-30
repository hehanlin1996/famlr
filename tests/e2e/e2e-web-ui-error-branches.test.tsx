import type { TerminalHost } from '../../src/agent/terminal-host.ts'
import type { ChatMessage, OverviewData, Ticket } from '../../web/src/types.ts'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { act, createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { CONFIG_FILENAME, loadFamlrConfig } from '../../src/config/loader.ts'
import { DaemonFatalError, FamlrDaemon } from '../../src/daemon/daemon.ts'
import { sleep } from '../../src/shared/runtime.ts'
import { EffectsQueue } from '../../src/store/index.ts'
import { migrateGoalsSchema, migrateOutboxChannelIndex } from '../../src/store/migrations.ts'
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
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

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

function createPersistentReplayHost(submitted: Array<{ agentName: string, text: string }>): TerminalHost {
  const livePanes = new Map<string, 'idle' | 'working' | 'missing'>()
  return {
    ensureSession: async () => {},
    ensureAgentPane: async (spec) => {
      livePanes.set(spec.agentName, 'idle')
      return { paneId: `pane-${spec.agentName}`, agentName: spec.agentName, state: 'idle' }
    },
    getAgentState: async name => livePanes.get(name) ?? 'missing',
    getAgentInfo: async (name) => {
      const state = livePanes.get(name)
      return state ? { paneId: `pane-${name}`, agentName: name, state } : undefined
    },
    submitPrompt: async (agentName, text) => {
      submitted.push({ agentName, text })
      livePanes.set(agentName, 'working')
    },
    sendKeys: async () => {},
    readOutput: async () => '',
    reportMetadata: async () => {},
    closePane: async () => {},
    attachCommand: name => ['herdr', 'attach', name],
  }
}

async function verifyCrashWindowReplayAndMigrations(root: string): Promise<void> {
  const rawDatabase = new DatabaseSync(path.join(root, 'legacy-upgrade.db'))
  expect(migrateGoalsSchema(rawDatabase)).toEqual({ migrated: true })
  expect(migrateGoalsSchema(rawDatabase)).toEqual({ migrated: false })
  expect(migrateOutboxChannelIndex(rawDatabase)).toEqual({ migrated: false })
  rawDatabase.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, source TEXT NOT NULL, channel_key TEXT NOT NULL);')
  expect(migrateOutboxChannelIndex(rawDatabase)).toEqual({ migrated: true })
  expect(migrateOutboxChannelIndex(rawDatabase)).toEqual({ migrated: false })
  rawDatabase.close()

  const configDirectory = path.join(root, 'cfg-check')
  fs.mkdirSync(configDirectory, { recursive: true })
  const configFile = path.join(configDirectory, CONFIG_FILENAME)
  fs.writeFileSync(configFile, '[]\n', 'utf8')
  const overridden = loadFamlrConfig(configDirectory, {
    FAMLR_TERMINAL_HOST: 'tmux',
    FAMLR_DEFAULT_DRIVER: 'codex',
    FAMLR_ALLOW_TERMINAL_INPUT: '0',
  })
  expect(overridden.terminalHost).toBe('tmux')
  expect(overridden.defaultDriver).toBe('codex')
  expect(overridden.web.allowTerminalInput).toBe(false)
  expect(loadFamlrConfig(configDirectory, { FAMLR_ALLOW_TERMINAL_INPUT: 'invalid' }).web.allowTerminalInput).toBe(true)
  fs.writeFileSync(configFile, JSON.stringify({ web: { allowTerminalInput: false } }), 'utf8')
  expect(loadFamlrConfig(configDirectory, { FAMLR_ALLOW_TERMINAL_INPUT: '1' }).web.allowTerminalInput).toBe(true)

  const submitted: Array<{ agentName: string, text: string }> = []
  const host = createPersistentReplayHost(submitted)
  const daemonHome = path.join(root, 'replay-home')
  const daemon1 = new FamlrDaemon({ famlrHome: daemonHome, host, evalWindowMs: 10, passIntervalMs: 5000 })
  await daemon1.start()
  const client = new BusClient(daemon1.socketPath, { token: fs.readFileSync(daemon1.busTokenPath, 'utf8').trim() })
  const dispatched = await client.rpc<{ id?: string, ticket?: { id: string } }>({
    method: 'dispatch',
    action: 'create',
    title: 'Replay Check',
    scope: 'verify worker replay idempotency',
    channel: { source: 'local', thread: { source: 'local', id: 'web-main' } },
  })
  const ticketId = dispatched.id ?? dispatched.ticket!.id
  const assignmentId = daemon1.store.tickets.get(ticketId)!.assignments[0].id
  await daemon1.runPass()
  expect(submitted.filter(item => item.agentName === `worker-${ticketId}`)).toHaveLength(1)

  new EffectsQueue(daemon1.store).enqueue('executor.start', `replay-${ticketId}`, { ticketId, assignmentId })
  daemon1.store.db.prepare('UPDATE effects SET state = \'running\' WHERE key = ?').run(`replay-${ticketId}`)
  await daemon1.stop()

  const daemon2 = new FamlrDaemon({ famlrHome: daemonHome, host, passIntervalMs: 5000 })
  await daemon2.start()
  await daemon2.runPass()
  expect(submitted.filter(item => item.agentName === `worker-${ticketId}`)).toHaveLength(1)
  await daemon2.stop()
}

describe('e2e Web UI write-error branches, zh-CN locale detection, and fatal daemon shutdown', () => {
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
        return { ok: true, status: 200, json: async () => ({}) }
      }
      if (url.startsWith('/api/tickets/')) {
        return { ok: true, status: 200, json: async () => ({ ticket: overview.tickets[0] }) }
      }
      return { ok: true, status: 200, json: async () => ({}) }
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

  it('covers App pause failure, pending local message preservation across SSE, and DaemonFatalError auto-shutdown', async () => {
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
        return { ok: true, status: 200, json: async () => ({ messages: [] }) }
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

    const home = createShortTestTemporaryDirectory('famlr-e2e-fatal-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    const fatalObserved: unknown[] = []
    const daemon = new FamlrDaemon({
      famlrHome: home,
      passIntervalMs: 30,
      onFatalError: (error) => { fatalObserved.push(error) },
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())
    await Promise.all([daemon.start(), Promise.resolve()])

    daemon.sessionManager.pollAgents = async () => {
      throw new DaemonFatalError('SQLite disk image corrupted')
    }
    daemon.scheduleImmediatePass()
    await sleep(90)
    expect(daemon.lifecycleState).toBe('failed')
    expect(fatalObserved).toHaveLength(1)

    const daemon2 = new FamlrDaemon({ famlrHome: createShortTestTemporaryDirectory('famlr-e2e-stop2-'), passIntervalMs: 100 })
    cleanups.push(() => fs.rmSync(daemon2.famlrHome, { recursive: true, force: true }))
    await daemon2.start()
    await Promise.all([daemon2.stop(), daemon2.stop()])
    expect(daemon2.lifecycleState).toBe('stopped')
  })

  it('covers GoalsView happy-path mutations, crash-window replay reconciliation, and schema/config upgrades', async () => {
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
        return { ok: true, status: 200, json: async () => ({ content: '# Loaded Goal Spec\n' }) }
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

    const upgradeRoot = createShortTestTemporaryDirectory('famlr-e2e-upg-')
    cleanups.push(() => fs.rmSync(upgradeRoot, { recursive: true, force: true }))
    await verifyCrashWindowReplayAndMigrations(upgradeRoot)
  })
})
