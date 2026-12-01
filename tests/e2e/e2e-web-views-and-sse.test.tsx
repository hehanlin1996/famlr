import type http from 'node:http'
import type { TerminalHost } from '../../src/agent/terminal-host.ts'
import type { InstalledDomEnvironment, MiniElement } from '../helpers/mini-dom.ts'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import httpModule from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { act, createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { TmuxHost } from '../../src/agent/terminal/tmux.ts'
import { BusClient } from '../../src/bus/client.ts'
import { initFamlrHome } from '../../src/cli/init.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import { sleep } from '../../src/shared/runtime.ts'
import { startWebServer } from '../../src/web/server.ts'
import { App } from '../../web/src/app.tsx'
import { translate } from '../../web/src/i18n.ts'
import { TerminalsView } from '../../web/src/views/terminals-view.tsx'
import { installMiniDomEnvironment, MiniEvent, mountMiniRoot, setNativeFormValue } from '../helpers/mini-dom.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

const REAL_FETCH = fetch
const E2E_WEB_TOKEN = 'views-sse-live-secret-token-2026'

function tEn(key: Parameters<typeof translate>[1], parameters?: Record<string, string | number>): string {
  return translate('en', key, parameters)
}

class LiveHttpEventSource {
  static readonly activeInstances: LiveHttpEventSource[] = []

  static closeAll(): void {
    for (const instance of this.activeInstances.splice(0)) {
      instance.close()
    }
  }

  private readonly listeners = new Map<string, Set<(event: MessageEvent<string>) => void>>()
  private request?: http.ClientRequest
  private response?: http.IncomingMessage
  private buffer = ''
  closed = false
  readonly url: string

  constructor(rawUrl: string, baseUrl: string) {
    this.url = new URL(rawUrl, baseUrl).href
    LiveHttpEventSource.activeInstances.push(this)
    this.connect()
  }

  private connect(): void {
    const request = httpModule.get(this.url, (response) => {
      this.response = response
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        if (this.closed) {
          return
        }
        this.consumeChunk(chunk)
      })
    })
    request.on('error', () => {})
    this.request = request
  }

  private consumeChunk(chunk: string): void {
    this.buffer += chunk
    let boundaryIndex = this.buffer.indexOf('\n\n')
    while (boundaryIndex !== -1) {
      const frame = this.buffer.slice(0, boundaryIndex)
      this.buffer = this.buffer.slice(boundaryIndex + 2)
      this.dispatchFrame(frame)
      boundaryIndex = this.buffer.indexOf('\n\n')
    }
  }

  private dispatchFrame(frame: string): void {
    let eventName = 'message'
    const dataLines: string[] = []
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim()
      }
      else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
    }
    if (dataLines.length === 0) {
      return
    }
    const callbacks = this.listeners.get(eventName)
    if (!callbacks) {
      return
    }
    const payload = { data: dataLines.join('\n') } as MessageEvent<string>
    for (const callback of callbacks) {
      callback(payload)
    }
  }

  addEventListener(type: string, handler: (event: MessageEvent<string>) => void): void {
    const set = this.listeners.get(type) ?? new Set<(event: MessageEvent<string>) => void>()
    set.add(handler)
    this.listeners.set(type, set)
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.response?.destroy()
    this.request?.destroy()
  }
}

function installLiveEventSource(baseUrl: string): () => void {
  const globals = globalThis as Record<string, unknown>
  const previous = globals.EventSource
  class BoundLiveEventSource extends LiveHttpEventSource {
    constructor(url: string) {
      super(url, baseUrl)
    }
  }
  globals.EventSource = BoundLiveEventSource
  return () => {
    LiveHttpEventSource.closeAll()
    globals.EventSource = previous
  }
}

function resolveInputUrl(input: string | URL | Request): string {
  if (typeof input === 'string') {
    return input
  }
  return input instanceof URL ? input.href : input.url
}

function bindLiveHttpFetch(baseUrl: string): () => void {
  const previousFetch = fetch
  const origin = new URL(baseUrl).origin
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async (input: string | URL | Request, init?: RequestInit) => {
      const resolvedUrl = new URL(resolveInputUrl(input), baseUrl).href
      const headers = new Headers(init?.headers)
      if (!headers.has('origin') && (init?.method ?? 'GET').toUpperCase() !== 'GET') {
        headers.set('origin', origin)
        headers.set('sec-fetch-site', 'same-origin')
      }
      return REAL_FETCH(resolvedUrl, { ...init, headers })
    },
  })
  return () => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: previousFetch,
    })
  }
}

function createNoopHost(): TerminalHost {
  return {
    ensureSession: async () => {},
    ensureAgentPane: async spec => ({ paneId: `pane-${spec.agentName}`, agentName: spec.agentName, state: 'idle' }),
    getAgentState: async () => 'idle',
    getAgentInfo: async name => ({ paneId: `pane-${name}`, agentName: name, state: 'idle' }),
    submitPrompt: async () => {},
    sendKeys: async () => {},
    readOutput: async () => '',
    reportMetadata: async () => {},
    closePane: async () => {},
    attachCommand: name => ['herdr', 'attach', name],
  }
}

async function waitForUi(isReady: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isReady()) {
      return
    }
    await act(async () => {
      await sleep(25)
    })
  }
  throw new Error(`UI condition not met within ${timeoutMs}ms`)
}

function clickElement(element: MiniElement | null): void {
  expect(element).not.toBeNull()
  element!.dispatchEvent(new MiniEvent('click', { bubbles: true }))
}

function writeExternalOpsPlugin(famlrHome: string): void {
  const pluginDirectory = path.join(famlrHome, 'plugins', 'ops-metrics')
  fs.mkdirSync(pluginDirectory, { recursive: true })
  const pluginSource = [
    'export default {',
    '  id: "ops-metrics",',
    '  version: "1.0.0",',
    '  prompts: [{ id: "ops-prompt", role: "both", content: "Verify invariant gates." }],',
    '  webPanels: [',
    '    { id: "cards-p", title: "Ops Cards", fetchData: async () => ({ kind: "cards", items: [{ label: "SLA", value: "99.9%", detail: "Rolling 7d" }] }) },',
    '    { id: "list-p", title: "Ops Checklist", fetchData: async () => ({ kind: "list", items: ["Check WAL", "Verify Outbox"] }) },',
    '    { id: "md-p", title: "Ops Notes", fetchData: async () => ({ kind: "markdown", content: "All nodes healthy" }) },',
    '  ],',
    '}',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(pluginDirectory, 'index.mjs'), pluginSource, 'utf8')
}

function writeSampleLogFiles(famlrHome: string): void {
  fs.mkdirSync(path.join(famlrHome, 'logs', 'sources'), { recursive: true })
  fs.writeFileSync(path.join(famlrHome, 'logs', 'daemon.log'), '[daemon] live e2e log line\n', 'utf8')
  fs.writeFileSync(path.join(famlrHome, 'logs', 'sources', 'feishu.log'), '[feishu] stream ready\n', 'utf8')
  fs.writeFileSync(path.join(famlrHome, 'logs', 'sources', 'cron.log'), '[cron] tick ok\n', 'utf8')
}

async function exerciseChatAndMarkdownFlow(dom: InstalledDomEnvironment, daemon: FamlrDaemon): Promise<string> {
  await act(async () => {
    clickElement(dom.document.querySelector('button[data-view="chat"]'))
  })
  await waitForUi(() => dom.document.querySelector('#view-chat') !== null)

  const richUserPrompt = [
    '# Architecture Review',
    '',
    '- **Bold** *italic* `inlineCode` ~~legacy~~ [Docs](https://example.com/docs)',
    '1. First item',
    '2. Second item',
    '',
    '| Gate | Score |',
    '| :--- | ---: |',
    '| Core | 96% |',
    '',
    '```ts',
    'export const verified = true',
    '```',
    '',
    '> Zero bypasses allowed',
  ].join('\n')

  await act(async () => {
    setNativeFormValue(dom.document.querySelector('#chat-input')!, richUserPrompt)
  })
  await act(async () => {
    dom.document.querySelector('#chat-form')!.requestSubmit()
  })
  await waitForUi(() => daemon.store.query.triggers({ limit: 10 }).items.some(t => t.text.includes('Architecture Review')))

  const client = new BusClient(daemon.socketPath, { famlrHome: daemon.famlrHome })
  const trigger = daemon.store.query.triggers({ limit: 10 }).items.find(t => t.text.includes('Architecture Review'))!
  await sleep(25)
  await daemon.runPass()
  const routed = await client.rpc<{ ticketId: string }>({
    method: 'route',
    triggerId: trigger.id,
    outcome: {
      kind: 'accept',
      title: 'Markdown & SSE Live Ticket',
      scope: 'Render rich markdown and embed card',
      slug: 'markdown-sse-live',
    },
  })
  await client.rpc({
    method: 'report',
    ticketId: routed.ticketId,
    report: {
      state: 'attention',
      summary: 'Needs owner sign-off',
      question: 'Proceed with deployment?',
      at: '2026-12-01T10:00:00.000Z',
    },
  })
  await client.rpc({
    method: 'reply',
    request: {
      channel: { source: 'local', thread: { source: 'local', id: 'web-main' } },
      purpose: 'result',
      ticketId: routed.ticketId,
      text: `Tracked in ${routed.ticketId}\n\n| Phase | Status |\n| --- | --- |\n| E2E | Green |\n\n\`\`\`sh\npnpm lint\n\`\`\``,
    },
  })
  await daemon.runPass()

  await waitForUi(() => {
    dom.flushAnimationFrames()
    return dom.document.querySelector('.embed-card') !== null
  })
  expect(dom.document.querySelector('#chat-log')?.querySelector(':scope table') ?? null).not.toBeNull()
  expect(dom.document.querySelector('#chat-log')?.querySelector(':scope pre') ?? null).not.toBeNull()
  expect(dom.document.querySelector('#chat-log')?.querySelector(':scope blockquote') ?? null).not.toBeNull()

  await act(async () => {
    clickElement(dom.document.querySelector('.embed-card'))
  })
  await waitForUi(() => (dom.document.querySelector('#ticket-modal')?.textContent ?? '').includes('Markdown & SSE Live Ticket'))
  await act(async () => {
    clickElement(dom.document.querySelector('#ticket-modal')?.querySelector(':scope button') ?? null)
  })
  return routed.ticketId
}

async function exerciseGoalsAndInboxViews(dom: InstalledDomEnvironment, daemon: FamlrDaemon): Promise<void> {
  await act(async () => {
    clickElement(dom.document.querySelector('button[data-view="goals"]'))
  })
  await waitForUi(() => dom.document.querySelector('#view-goals') !== null)

  await act(async () => {
    clickElement(dom.document.querySelector('#create-goal-btn'))
  })
  await act(async () => {
    setNativeFormValue(dom.document.querySelector('#new-goal-form')?.querySelector(':scope input') ?? null!, 'Sustained Full-Repo E2E Quality')
  })
  await act(async () => {
    dom.document.querySelector('#new-goal-form')!.requestSubmit()
  })
  await waitForUi(() => daemon.store.goals.list().some(g => g.title === 'Sustained Full-Repo E2E Quality'))
  await waitForUi(() => (dom.document.querySelector('#view-goals')?.textContent ?? '').includes('Sustained Full-Repo E2E Quality'))

  const wikiTextarea = dom.document.querySelector('#goal-wiki-ta')!
  await act(async () => {
    setNativeFormValue(wikiTextarea, '# Goal Wiki\n\nUpdated over live HTTP.\n')
  })
  const saveGoalWikiButton = (dom.document.querySelector('#view-goals')?.querySelectorAll(':scope button') ?? []).find(b => b.textContent.includes('Save')) ?? null
  await act(async () => {
    clickElement(saveGoalWikiButton)
  })
  await act(async () => {
    clickElement(dom.document.querySelector('button[data-action="pause"]'))
  })
  await waitForUi(() => daemon.store.goals.list()[0]?.status === 'paused')

  for (const filter of ['paused', 'active', 'all']) {
    await act(async () => {
      clickElement(dom.document.querySelector(`button[data-filter="${CSS.escape(filter)}"]`))
    })
  }

  await act(async () => {
    clickElement(dom.document.querySelector('button[data-view="inbox"]'))
  })
  await waitForUi(() => dom.document.querySelector('#view-inbox') !== null)
  const inboxItems = (dom.document.querySelector('#view-inbox')?.querySelectorAll(':scope .split-item') ?? [])
  expect(inboxItems.length).toBeGreaterThanOrEqual(2)

  await act(async () => {
    clickElement(inboxItems.at(-1) ?? null)
  })
  const resumeGoalButton = (dom.document.querySelector('#view-inbox')?.querySelectorAll(':scope button') ?? []).find(b => b.textContent.includes('Resume')) ?? null
  await act(async () => {
    clickElement(resumeGoalButton)
  })
  await waitForUi(() => daemon.store.goals.list()[0]?.status === 'active')

  await waitForUi(() => (dom.document.querySelector('#view-inbox')?.querySelector(':scope form')?.querySelector(':scope input') ?? null) !== null)
  await act(async () => {
    setNativeFormValue((dom.document.querySelector('#view-inbox')?.querySelector(':scope form')?.querySelector(':scope input') ?? null)!, 'Ship the release now')
  })
  await act(async () => {
    (dom.document.querySelector('#view-inbox')?.querySelector(':scope form') ?? null)!.requestSubmit()
  })
  await waitForUi(() => daemon.store.query.triggers({ limit: 20 }).items.some(t => t.text === 'Ship the release now'))
}

async function exerciseControlWikiAndLogsViews(dom: InstalledDomEnvironment, serverUrl: string): Promise<void> {
  await act(async () => {
    clickElement(dom.document.querySelector('button[data-view="control"]'))
  })
  await waitForUi(() => (dom.document.querySelector('#view-control')?.textContent ?? '').includes('Ops Cards'))
  const controlText = dom.document.querySelector('#view-control')!.textContent
  expect(controlText).toContain('99.9%')
  expect(controlText).toContain('Verify Outbox')
  expect(controlText).toContain('All nodes healthy')

  await act(async () => {
    setNativeFormValue(dom.document.querySelector('#ctrl-max-workers')!, '4')
  })
  await waitForUi(() => dom.document.querySelector('#ctrl-rollback-btn') !== null)
  await act(async () => {
    clickElement(dom.document.querySelector('#ctrl-rollback-btn'))
  })

  const invalidPolicyResponse = await REAL_FETCH(`${serverUrl}/api/policy`, {
    method: 'POST',
    headers: {
      'authorization': `Bearer ${E2E_WEB_TOKEN}`,
      'content-type': 'application/json',
      'origin': serverUrl,
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify({ maxWorkers: -5 }),
  })
  expect(invalidPolicyResponse.status).toBe(400)

  await act(async () => {
    clickElement(dom.document.querySelector('button[data-view="wiki"]'))
  })
  await waitForUi(() => dom.document.querySelector('#wiki-editor') !== null && dom.document.querySelector('#wiki-name')?.textContent !== '-')
  await act(async () => {
    setNativeFormValue(dom.document.querySelector('#wiki-editor')!, '# Updated Wiki Index\n\nCommitted from WikiView E2E.\n')
  })
  await act(async () => {
    clickElement(dom.document.querySelector('#wiki-save-btn'))
  })

  await act(async () => {
    clickElement(dom.document.querySelector('button[data-view="logs"]'))
  })
  await waitForUi(() => (dom.document.querySelector('#logs-pre')?.textContent ?? '').includes('live e2e log line'))
  const logPills = (dom.document.querySelector('#log-target-pills')?.querySelectorAll(':scope button') ?? [])
  for (const pill of logPills) {
    await act(async () => {
      clickElement(pill)
    })
  }
  await waitForUi(() => (dom.document.querySelector('#logs-pre')?.textContent ?? '').includes('[cron] tick ok'))
}

function createIsolatedTmuxWrapper(rootDirectory: string, socketName: string): { wrapperPath: string, killServer: () => void } {
  const binDirectory = path.join(rootDirectory, 'tmux-bin')
  fs.mkdirSync(binDirectory, { recursive: true })
  const wrapperPath = path.join(binDirectory, 'tmux')
  fs.writeFileSync(
    wrapperPath,
    `#!/usr/bin/env bash\nexec /usr/bin/tmux -L "${socketName}" -f /dev/null "$@"\n`,
    { mode: 0o755 },
  )
  fs.writeFileSync(
    path.join(binDirectory, 'claude'),
    '#!/usr/bin/env bash\nexec cat\n',
    { mode: 0o755 },
  )
  return {
    wrapperPath,
    killServer: () => {
      try {
        execFileSync('/usr/bin/tmux', ['-L', socketName, 'kill-server'], { stdio: 'ignore' })
      }
      catch {
        // already stopped
      }
    },
  }
}

describe('full-stack Web views, Markdown, SSE streams, and real tmux terminal host E2E', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    LiveHttpEventSource.closeAll()
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('exercises Board, Chat Markdown, Goals, Inbox, Control, Plugin Panels, Wiki git commits, and Logs over live HTTP + SSE', async () => {
    const home = createShortTestTemporaryDirectory('famlr-views-e2e-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    await initFamlrHome(home, { probeBins: false })
    writeExternalOpsPlugin(home)
    writeSampleLogFiles(home)

    const webDirectory = path.join(home, 'web-dist')
    fs.mkdirSync(webDirectory, { recursive: true })
    fs.writeFileSync(path.join(webDirectory, 'index.html'), '<!doctype html><div id="root"></div>', 'utf8')

    const daemon = new FamlrDaemon({
      famlrHome: home,
      host: createNoopHost(),
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const server = await startWebServer({
      famlrHome: home,
      host: '127.0.0.1',
      port: 0,
      webDir: webDirectory,
      authToken: E2E_WEB_TOKEN,
    })
    cleanups.push(async () => {
      LiveHttpEventSource.closeAll()
      await server.close()
    })

    const dom = installMiniDomEnvironment({ url: `${server.url}/?token=${E2E_WEB_TOKEN}`, language: 'en' })
    cleanups.push(dom.cleanup, bindLiveHttpFetch(server.url), installLiveEventSource(server.url))

    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    await act(async () => {
      root.render(createElement(App))
    })
    await waitForUi(() => dom.document.querySelector('#view-board') !== null)

    await act(async () => {
      clickElement(dom.document.querySelector('#lang-toggle'))
    })
    await act(async () => {
      clickElement(dom.document.querySelector('#lang-toggle'))
    })
    await act(async () => {
      clickElement(dom.document.querySelector('#pause-btn'))
    })
    await waitForUi(() => dom.document.querySelector('.dot.paused') !== null)
    await act(async () => {
      clickElement(dom.document.querySelector('#pause-btn'))
    })
    await waitForUi(() => dom.document.querySelector('.dot.paused') === null && daemon.store.policyVersions.current()?.value.paused === false)

    await exerciseChatAndMarkdownFlow(dom, daemon)
    await exerciseGoalsAndInboxViews(dom, daemon)
    await exerciseControlWikiAndLogsViews(dom, server.url)
  })

  it('streams real /usr/bin/tmux ANSI snapshots and pane deltas to TerminalsView and delivers live terminal input', async () => {
    const home = createShortTestTemporaryDirectory('famlr-tmux-e2e-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    const socketName = `famlr-e2e-${process.pid}-${Date.now()}`
    const tmuxSetup = createIsolatedTmuxWrapper(home, socketName)
    cleanups.push(tmuxSetup.killServer)

    const previousPath = process.env.PATH ?? ''
    process.env.PATH = `${path.dirname(tmuxSetup.wrapperPath)}${path.delimiter}${previousPath}`
    cleanups.push(() => {
      process.env.PATH = previousPath
    })

    await initFamlrHome(home, { probeBins: false })
    fs.writeFileSync(
      path.join(home, 'famlr.config.json'),
      JSON.stringify({ terminalHost: 'tmux', web: { allowTerminalInput: true } }, null, 2),
      'utf8',
    )

    const tmuxHost = new TmuxHost({
      sessionName: 'famlr-live-tmux',
      defaultCwd: home,
      tmuxBin: tmuxSetup.wrapperPath,
      quiescenceMs: 50,
    })
    await tmuxHost.ensureSession()
    const mainPane = await tmuxHost.ensureAgentPane({
      agentName: 'famlr-main',
      cwd: home,
      args: [],
      kind: 'claude',
    })
    await tmuxHost.reportMetadata('famlr-main', { title: 'famlr-main', displayAgent: 'claude' })
    await tmuxHost.submitPrompt('famlr-main', '\u{1B}[32mTMUX_SNAPSHOT_READY\u{1B}[0m')
    await sleep(120)
    const capturedInitial = await tmuxHost.readOutput('famlr-main', 50)
    expect(capturedInitial).toContain('TMUX_SNAPSHOT_READY')
    const agentInfo = await tmuxHost.getAgentInfo('famlr-main')
    expect(agentInfo?.paneId).toBe(mainPane.paneId)

    const webDirectory = path.join(home, 'web-dist')
    fs.mkdirSync(webDirectory, { recursive: true })
    fs.writeFileSync(path.join(webDirectory, 'index.html'), '<!doctype html><div id="root"></div>', 'utf8')

    const server = await startWebServer({
      famlrHome: home,
      host: '127.0.0.1',
      port: 0,
      webDir: webDirectory,
      authToken: E2E_WEB_TOKEN,
      herdrSession: 'famlr-live-tmux',
    })
    cleanups.push(async () => {
      LiveHttpEventSource.closeAll()
      await server.close()
    })

    const dom = installMiniDomEnvironment({ url: `${server.url}/?token=${E2E_WEB_TOKEN}`, language: 'en' })
    cleanups.push(dom.cleanup, bindLiveHttpFetch(server.url), installLiveEventSource(server.url))

    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    await act(async () => {
      root.render(createElement(TerminalsView, { initialAgentName: 'famlr-main', t: tEn, onToast: () => {} }))
    })
    await waitForUi(() => (dom.document.querySelector('#view-terminals')?.textContent ?? '').includes('TMUX_SNAPSHOT_READY'))

    await tmuxHost.submitPrompt('famlr-main', 'TMUX_DELTA_LINE_TWO')
    await waitForUi(
      () => (dom.document.querySelector('#view-terminals')?.textContent ?? '').includes('TMUX_DELTA_LINE_TWO'),
      5000,
    )

    await act(async () => {
      setNativeFormValue(dom.document.querySelector('#terminal-theme-select')!, 'tokyo-night')
    })
    const copyButton = (dom.document.querySelector('#view-terminals')?.querySelectorAll(':scope button') ?? []).find(b => b.textContent === 'Copy') ?? null
    await act(async () => {
      clickElement(copyButton)
    })
    expect(dom.clipboardWrites.at(-1)).toContain('TMUX_DELTA_LINE_TWO')

    await act(async () => {
      clickElement(dom.document.querySelector('#terminal-lock-toggle'))
    })
    const termForm = (dom.document.querySelector('#view-terminals')?.querySelector(':scope form') ?? null)!
    const termInput = termForm.querySelector(':scope input')!
    await act(async () => {
      setNativeFormValue(termInput, 'INTERACTIVE_FROM_WEB_UI')
    })
    await act(async () => {
      termForm.requestSubmit()
    })
    await sleep(150)
    const updatedTmuxOutput = await tmuxHost.readOutput('famlr-main', 80)
    expect(updatedTmuxOutput).toContain('INTERACTIVE_FROM_WEB_UI')

    await tmuxHost.sendKeys('famlr-main', ['C-c'])
    await tmuxHost.closePane(mainPane.paneId)
  })
})
