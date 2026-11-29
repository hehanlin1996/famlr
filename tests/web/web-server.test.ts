import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { initFamlrHome } from '../../src/cli/init.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import { resolveSocketPath } from '../../src/shared/runtime.ts'
import { startWebServer } from '../../src/web/index.ts'

describe('famlr web server', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const function_ = cleanups.pop()
      await function_?.()
    }
  })

  it('serves static assets, overview, goals, policy, wiki, logs, and SSE events', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-web-test-'))
    cleanups.push(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }))

    await initFamlrHome(temporaryDirectory)
    fs.mkdirSync(path.join(temporaryDirectory, 'logs'), { recursive: true })
    fs.writeFileSync(path.join(temporaryDirectory, 'logs', 'daemon.log'), '[daemon] line 1\n[daemon] line 2\n', 'utf8')

    const daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      detectInstalledDrivers: () => new Set(),
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const webDirectory = path.join(temporaryDirectory, 'web-dist')
    fs.mkdirSync(path.join(webDirectory, 'assets'), { recursive: true })
    fs.writeFileSync(
      path.join(webDirectory, 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-test.css" /></head><body><div id="root">famlr</div><script type="module" src="/assets/index-test.js"></script></body></html>',
      'utf8',
    )
    fs.writeFileSync(path.join(webDirectory, 'assets', 'index-test.js'), 'console.log("famlr-react");\n', 'utf8')
    fs.writeFileSync(path.join(webDirectory, 'assets', 'index-test.css'), 'body { margin: 0; }\n', 'utf8')

    const web = await startWebServer({ famlrHome: temporaryDirectory, host: '127.0.0.1', port: 0, webDir: webDirectory })
    cleanups.push(async () => web.close())

    await fetch(`${web.url}/api/policy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    })

    // 1. Static assets
    const htmlResponse = await fetch(`${web.url}/`)
    expect(htmlResponse.status).toBe(200)
    expect(htmlResponse.headers.get('content-type')).toContain('text/html')
    const htmlBody = await htmlResponse.text()
    expect(htmlBody).toContain('famlr')

    const jsResponse = await fetch(`${web.url}/assets/index-test.js`)
    expect(jsResponse.status).toBe(200)
    expect(jsResponse.headers.get('content-type')).toContain('application/javascript')
    expect(await jsResponse.text()).toContain('famlr-react')

    const cssResponse = await fetch(`${web.url}/assets/index-test.css`)
    expect(cssResponse.status).toBe(200)
    expect(cssResponse.headers.get('content-type')).toContain('text/css')

    const missingResponse = await fetch(`${web.url}/nope-missing`)
    expect(missingResponse.status).toBe(404)

    // 2. GET /api/overview
    const overviewResponse = await fetch(`${web.url}/api/overview`)
    expect(overviewResponse.status).toBe(200)
    const overview = await overviewResponse.json() as {
      daemonStatus: { status: string }
      policy: { revision: number }
      goals: unknown[]
      tickets: unknown[]
      inboxCount: number
    }
    expect(overview.daemonStatus.status).toBe('ok')
    expect(overview.policy.revision).toBeGreaterThanOrEqual(1)
    expect(Array.isArray(overview.goals)).toBe(true)
    expect(Array.isArray(overview.tickets)).toBe(true)
    expect(typeof overview.inboxCount).toBe('number')

    // 3. POST /api/goals + POST /api/goals/:id/status
    const goalCreateResponse = await fetch(`${web.url}/api/goals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Web Test Goal', slug: 'web-test-goal' }),
    })
    expect(goalCreateResponse.status).toBe(200)
    const createdGoal = await goalCreateResponse.json() as { id: string, status: string }
    expect(createdGoal.status).toBe('active')

    const pauseGoalResponse = await fetch(`${web.url}/api/goals/${encodeURIComponent(createdGoal.id)}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'paused', reason: 'test pause' }),
    })
    expect(pauseGoalResponse.status).toBe(200)
    const pausedPayload = await pauseGoalResponse.json() as { goal: { status: string } }
    expect(pausedPayload.goal.status).toBe('paused')

    // 4. POST /api/policy + POST /api/policy/rollback
    const initialRev = overview.policy.revision
    const policyUpdateResponse = await fetch(`${web.url}/api/policy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxWorkers: 5 }),
    })
    expect(policyUpdateResponse.status).toBe(200)
    const updatedPolicy = await policyUpdateResponse.json() as { revision: number, value: { maxWorkers: number } }
    expect(updatedPolicy.value.maxWorkers).toBe(5)
    expect(updatedPolicy.revision).toBeGreaterThan(initialRev)

    const rollbackResponse = await fetch(`${web.url}/api/policy/rollback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: initialRev }),
    })
    expect(rollbackResponse.status).toBe(200)
    const rolledBack = await rollbackResponse.json() as { value: { maxWorkers: number } }
    expect(rolledBack.value.maxWorkers).not.toBe(5)

    // 5. GET/PUT /api/wiki/file + 400 on path traversal
    const putWikiResponse = await fetch(`${web.url}/api/wiki/file`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'notes/web-test.md', content: '# Web Test\nHello\n' }),
    })
    expect(putWikiResponse.status).toBe(200)
    const putWikiPayload = await putWikiResponse.json() as { ok: boolean, path: string }
    expect(putWikiPayload.ok).toBe(true)

    const wikiReadResponse = await fetch(`${web.url}/api/wiki/file?path=notes/web-test.md`)
    expect(wikiReadResponse.status).toBe(200)
    const wikiReadPayload = await wikiReadResponse.json() as { content: string }
    expect(wikiReadPayload.content).toContain('# Web Test')

    const traversalResponse = await fetch(`${web.url}/api/wiki/file?path=../state.db`)
    expect(traversalResponse.status).toBe(400)

    const gitTraversalResponse = await fetch(`${web.url}/api/wiki/file?path=.git/HEAD`)
    expect(gitTraversalResponse.status).toBe(400)

    // 6. GET /api/logs
    const logsResponse = await fetch(`${web.url}/api/logs?target=daemon&lines=10`)
    expect(logsResponse.status).toBe(200)
    const logsPayload = await logsResponse.json() as { content: string }
    expect(logsPayload.content).toContain('[daemon] line 2')

    const badLogsResponse = await fetch(`${web.url}/api/logs?target=invalid`)
    expect(badLogsResponse.status).toBe(400)

    // 7. GET /api/events SSE headers & initial event
    const controller = new AbortController()
    const sseResponse = await fetch(`${web.url}/api/events`, { signal: controller.signal })
    expect(sseResponse.status).toBe(200)
    expect(sseResponse.headers.get('content-type')).toContain('text/event-stream')
    const reader = sseResponse.body?.getReader()
    expect(reader).toBeDefined()
    let sseText = ''
    if (reader) {
      const decoder = new TextDecoder()
      while (!sseText.includes('event: overview')) {
        const chunk = await reader.read()
        if (chunk.done)
          break
        sseText += decoder.decode(chunk.value, { stream: true })
      }
      controller.abort()
    }
    expect(sseText).toContain('event: overview')
    expect(sseText).toContain('"daemonStatus"')
  })

  it('hydrates chat history and pushes async local replies over SSE', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-web-chat-'))
    cleanups.push(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }))

    await initFamlrHome(temporaryDirectory)
    const daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      detectInstalledDrivers: () => new Set(),
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const webDirectory = path.join(temporaryDirectory, 'web-dist')
    fs.mkdirSync(webDirectory, { recursive: true })
    fs.writeFileSync(path.join(webDirectory, 'index.html'), '<html><body>ok</body></html>', 'utf8')

    const web = await startWebServer({ famlrHome: temporaryDirectory, host: '127.0.0.1', port: 0, webDir: webDirectory })
    cleanups.push(async () => web.close())

    await fetch(`${web.url}/api/policy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    })

    const controller = new AbortController()
    const sseResponse = await fetch(`${web.url}/api/events`, { signal: controller.signal })
    expect(sseResponse.status).toBe(200)
    const reader = sseResponse.body?.getReader()
    expect(reader).toBeDefined()

    const decoder = new TextDecoder()
    let sseBuffer = ''
    while (!sseBuffer.includes('event: chat')) {
      const chunk = await reader!.read()
      if (chunk.done)
        break
      sseBuffer += decoder.decode(chunk.value, { stream: true })
    }
    expect(sseBuffer).toContain('event: chat')

    const postResponse = await fetch(`${web.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello async mobile', wait: false }),
    })
    expect(postResponse.status).toBe(200)
    const postPayload = await postResponse.json() as { triggerId: string, thread: string }
    expect(postPayload.thread).toBe('web-main')

    const busClient = new BusClient(resolveSocketPath(temporaryDirectory))
    await busClient.rpc({
      method: 'reply',
      request: {
        channel: {
          source: 'local',
          thread: { source: 'local', id: 'web-main' },
          replyTo: postPayload.triggerId,
        },
        purpose: 'direct_reply',
        text: 'Async SSE reply ok',
      },
    })

    while (!sseBuffer.includes('Async SSE reply ok')) {
      const chunk = await reader!.read()
      if (chunk.done)
        break
      sseBuffer += decoder.decode(chunk.value, { stream: true })
    }
    controller.abort()

    const historyResponse = await fetch(`${web.url}/api/chat/messages`)
    expect(historyResponse.status).toBe(200)
    const history = await historyResponse.json() as { messages: Array<{ role: string, text: string }> }
    expect(history.messages.some(m => m.role === 'user' && m.text === 'hello async mobile')).toBe(true)
    expect(history.messages.some(m => m.role === 'assistant' && m.text === 'Async SSE reply ok')).toBe(true)
  }, 15_000)

  it('ignores inherited executor FAMLR_BUS_TOKEN and authenticates via runtime/bus.token', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-web-exec-env-'))
    cleanups.push(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }))

    await initFamlrHome(temporaryDirectory)
    const daemon = new FamlrDaemon({
      famlrHome: temporaryDirectory,
      detectInstalledDrivers: () => new Set(),
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const webDirectory = path.join(temporaryDirectory, 'web-dist')
    fs.mkdirSync(webDirectory, { recursive: true })
    fs.writeFileSync(path.join(webDirectory, 'index.html'), '<html><body>ok</body></html>', 'utf8')

    const busAuth = JSON.parse(
      fs.readFileSync(path.join(temporaryDirectory, 'runtime', 'bus-auth.json'), 'utf8'),
    ) as { executor: string }
    const previousBusToken = process.env.FAMLR_BUS_TOKEN
    process.env.FAMLR_BUS_TOKEN = busAuth.executor
    cleanups.push(() => {
      if (previousBusToken === undefined) {
        delete process.env.FAMLR_BUS_TOKEN
      }
      else {
        process.env.FAMLR_BUS_TOKEN = previousBusToken
      }
    })

    const web = await startWebServer({ famlrHome: temporaryDirectory, host: '127.0.0.1', port: 0, webDir: webDirectory })
    cleanups.push(async () => web.close())

    const overviewResponse = await fetch(`${web.url}/api/overview`)
    expect(overviewResponse.status).toBe(200)

    const chatMessagesResponse = await fetch(`${web.url}/api/chat/messages`)
    expect(chatMessagesResponse.status).toBe(200)

    const sendResponse = await fetch(`${web.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello with executor env', wait: false }),
    })
    expect(sendResponse.status).toBe(200)
  })
})
