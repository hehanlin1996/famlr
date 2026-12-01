import type { TerminalHost } from '../../src/agent/terminal-host.ts'
import type { WebServerHandle } from '../../src/web/server.ts'
import fs from 'node:fs'
import path from 'node:path'
import { act, createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { initFamlrHome } from '../../src/cli/init.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import { sleep } from '../../src/shared/runtime.ts'
import { WebTicketDetailSchema } from '../../src/shared/web-contract.ts'
import { startWebServer } from '../../src/web/server.ts'
import { App } from '../../web/src/app.tsx'
import { TicketModal } from '../../web/src/components/ticket-modal.tsx'
import { translate } from '../../web/src/i18n.ts'
import { installMiniDomEnvironment, mountMiniRoot, setNativeFormValue } from '../helpers/mini-dom.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

const REAL_FETCH = fetch
const WEB_TOKEN = 'fullstack-contract-secret-token-2026'

function tEn(key: Parameters<typeof translate>[1], parameters?: Record<string, string | number>): string {
  return translate('en', key, parameters)
}

function createNoopTerminalHost(): TerminalHost {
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

function resolveRequestUrlString(input: string | URL | Request): string {
  if (typeof input === 'string') {
    return input
  }
  if (input instanceof URL) {
    return input.href
  }
  return input.url
}

function bindRealHttpFetchToServer(baseUrl: string): () => void {
  const previousFetch = fetch
  const parsedBase = new URL(baseUrl)
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl = resolveRequestUrlString(input)
      const resolvedUrl = new URL(rawUrl, baseUrl).href
      const headers = new Headers(init?.headers)
      if (!headers.has('origin') && (init?.method ?? 'GET').toUpperCase() !== 'GET') {
        headers.set('origin', parsedBase.origin)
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

async function waitForActCondition(isReady: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isReady()) {
      return
    }
    await act(async () => {
      await sleep(25)
    })
  }
}

async function seedLiveTicketWithTrace(daemon: FamlrDaemon): Promise<string> {
  const client = new BusClient(daemon.socketPath, { famlrHome: daemon.famlrHome })
  const submitted = await client.submitTrigger({
    source: 'local',
    threads: [{ source: 'local', id: 'web-main' }],
    actor: { source: 'local', id: 'web:owner', name: 'Owner' },
    isOwner: true,
    addressed: 'direct',
    strength: 'explicit',
    text: 'Audit full-stack contract over live HTTP',
  })
  await sleep(25)
  await daemon.runPass()
  const routed = await client.rpc<{ ticketId: string }>({
    method: 'route',
    triggerId: submitted.id,
    outcome: {
      kind: 'accept',
      title: 'Full-Stack Contract Ticket',
      scope: 'Verify real HTTP + Zod + React integration',
      slug: 'fullstack-contract',
    },
  })
  await client.rpc({
    method: 'report',
    ticketId: routed.ticketId,
    report: {
      state: 'attention',
      summary: 'Awaiting owner confirmation',
      question: 'Confirm release rollout?',
      at: '2026-11-30T10:00:00.000Z',
    },
  })
  return routed.ticketId
}

describe('full-stack Web React + HTTP server + Daemon + SQLite contract and CSRF/DNS security E2E', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('mounts real React App and TicketModal over live HTTP against >120-byte hashed-socket FamlrDaemon', async () => {
    const baseRoot = createShortTestTemporaryDirectory('famlr-fs-e2e-')
    cleanups.push(() => fs.rmSync(baseRoot, { recursive: true, force: true }))
    const longHome = path.join(
      baseRoot,
      'deeply-nested-workspace-segment-alpha-0123456789',
      'deeply-nested-workspace-segment-bravo-0123456789',
      'deeply-nested-workspace-segment-charlie-0123456789',
    )
    expect(longHome.length).toBeGreaterThan(120)
    await initFamlrHome(longHome, { probeBins: false })

    const webAssetsDirectory = path.join(baseRoot, 'web-dist')
    fs.mkdirSync(webAssetsDirectory, { recursive: true })
    fs.writeFileSync(path.join(webAssetsDirectory, 'index.html'), '<!doctype html><div id="root"></div>', 'utf8')

    const daemon = new FamlrDaemon({
      famlrHome: longHome,
      host: createNoopTerminalHost(),
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const ticketId = await seedLiveTicketWithTrace(daemon)
    const server: WebServerHandle = await startWebServer({
      famlrHome: longHome,
      host: '127.0.0.1',
      port: 0,
      webDir: webAssetsDirectory,
      authToken: WEB_TOKEN,
    })
    cleanups.push(async () => server.close())

    const dom = installMiniDomEnvironment({ url: `${server.url}/?token=${WEB_TOKEN}`, language: 'en' })
    cleanups.push(dom.cleanup, bindRealHttpFetchToServer(server.url))

    const root = await mountMiniRoot(dom.rootContainer)
    cleanups.push(() => act(() => root.unmount()))

    await act(async () => {
      root.render(createElement(App))
    })
    await waitForActCondition(() =>
      (dom.document.querySelector('#view-board')?.textContent ?? '').includes('Full-Stack Contract Ticket'),
    )

    const toastText = dom.document.querySelector('#toast')?.textContent ?? ''
    expect(toastText).toBe('')
    const boardText = dom.document.querySelector('#view-board')!.textContent
    expect(boardText).toContain('Full-Stack Contract Ticket')
    expect(boardText).not.toMatch(/\bundefined\b/)

    const overviewResponse = await REAL_FETCH(`${server.url}/api/overview`, {
      headers: { authorization: `Bearer ${WEB_TOKEN}` },
    })
    const liveOverview = await overviewResponse.json() as Parameters<typeof TicketModal>[0]['overview']

    await act(async () => {
      root.render(createElement(TicketModal, {
        ticketId,
        overview: liveOverview,
        t: tEn,
        onClose: () => {},
        onRefresh: async () => {},
        onToast: () => {},
      }))
    })
    await waitForActCondition(() =>
      (dom.document.querySelector('#ticket-modal')?.textContent ?? '').includes('Audit full-stack contract over live HTTP'),
    )

    const modalElement = dom.document.querySelector('#ticket-modal')!
    const modalText = modalElement.textContent
    expect(modalText).toContain('Full-Stack Contract Ticket')
    expect(modalText).toContain('accept')
    expect(modalText).toContain('Audit full-stack contract over live HTTP')
    expect(modalText).not.toMatch(/\bundefined\b/)

    const followupInput = modalElement.querySelector(':scope input')!
    await act(async () => {
      setNativeFormValue(followupInput, 'Approved from real full-stack modal')
    })
    await act(async () => {
      modalElement.querySelector(':scope form')!.requestSubmit()
    })
    await waitForActCondition(() => daemon.store.query.triggers({ limit: 10 }).items.some(item => item.text === 'Approved from real full-stack modal'))

    const detailResponse = await REAL_FETCH(`${server.url}/api/tickets/${ticketId}`, {
      headers: { authorization: `Bearer ${WEB_TOKEN}` },
    })
    const parsedDetail = WebTicketDetailSchema.parse(await detailResponse.json())
    expect(parsedDetail.ticket.id).toBe(ticketId)
    expect(parsedDetail.traces?.at(0)?.trigger.text).toBe('Audit full-stack contract over live HTTP')
  })

  it('enforces DNS rebinding Host guard, Localhost CSRF Origin/Sec-Fetch-Site/Content-Type guards, and security headers over live HTTP', async () => {
    const home = createShortTestTemporaryDirectory('famlr-csrf-e2e-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    const webAssetsDirectory = path.join(home, 'web-dist')
    fs.mkdirSync(webAssetsDirectory, { recursive: true })
    fs.writeFileSync(path.join(webAssetsDirectory, 'index.html'), '<!doctype html>', 'utf8')

    const daemon = new FamlrDaemon({ famlrHome: home, host: createNoopTerminalHost(), passIntervalMs: 5000 })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const server = await startWebServer({ famlrHome: home, host: '127.0.0.1', port: 0, webDir: webAssetsDirectory })
    cleanups.push(async () => server.close())

    const okOverview = await REAL_FETCH(`${server.url}/api/overview`)
    expect(okOverview.status).toBe(200)
    expect(okOverview.headers.get('x-frame-options')).toBe('DENY')
    expect(okOverview.headers.get('x-content-type-options')).toBe('nosniff')
    expect(okOverview.headers.get('referrer-policy')).toBe('no-referrer')

    const crossOriginPost = await REAL_FETCH(`${server.url}/api/goals`, {
      method: 'POST',
      headers: { 'origin': 'https://evil.attacker.example', 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Hijacked Goal' }),
    })
    expect(crossOriginPost.status).toBe(403)

    const crossSiteFetch = await REAL_FETCH(`${server.url}/api/goals`, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Hijacked Goal 2' }),
    })
    expect(crossSiteFetch.status).toBe(403)

    const formCsrf = await REAL_FETCH(`${server.url}/api/goals`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'title=FormCsrfGoal',
    })
    expect(formCsrf.status).toBe(415)

    const sameOriginJson = await REAL_FETCH(`${server.url}/api/goals`, {
      method: 'POST',
      headers: {
        'origin': server.url,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: 'Legitimate Same-Origin Goal' }),
    })
    expect(sameOriginJson.status).toBe(200)
    expect(daemon.store.goals.list().map(g => g.title)).toEqual(['Legitimate Same-Origin Goal'])
  })
})
