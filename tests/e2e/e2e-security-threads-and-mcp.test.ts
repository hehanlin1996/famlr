import type { TerminalHost } from '../../src/agent/terminal-host.ts'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createBuiltinDrivers } from '../../src/agent/driver.ts'
import { BusClient } from '../../src/bus/client.ts'
import { sendLocalMessage } from '../../src/bus/local-chat.ts'
import {
  classifyDaemonPassError,
  DaemonFatalError,
  DaemonResourceStack,
  FamlrDaemon,
} from '../../src/daemon/daemon.ts'
import { resolveMcpConnectionOptions } from '../../src/mcp/config.ts'
import { McpServer } from '../../src/mcp/server.ts'
import { createMcpTools, toMcpInputSchema } from '../../src/mcp/tools.ts'
import {
  assertWebBindAllowed,
  isBusHttpRouteAllowed,
  isBusRpcAllowed,
  isConstantTimeTokenMatch,
  isLoopbackHost,
  isMcpToolAllowed,
  verifyWebAccess,
  WEB_AUTH_COOKIE_NAME,
  WEB_AUTH_HEADER_NAME,
} from '../../src/shared/permissions.ts'
import { MAX_UNIX_SOCKET_PATH_BYTES, resolveSocketPath, sleep } from '../../src/shared/runtime.ts'
import { resolveConfiguredWebAuthToken, startWebServer } from '../../src/web/server.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

const MAIN_AGENT_ID = 'famlr-main'
const LOOPBACK_IPV4 = '127.0.0.1'
const WILDCARD_HOST = '0.0.0.0'
const BIND_REFUSAL_SNIPPET = 'Refusing to bind Web console'
const REMOTE_SECRET = 'my-remote-secret'
const OVERVIEW_PATH = '/api/overview'
const WEB_MAIN_THREAD = 'web-main'
const STATIC_HTML = '<!doctype html><html><body>ok</body></html>'

function createTrackingHost(): {
  host: TerminalHost
  closedPanes: string[]
  setPreexistingMainPane: (paneId: string) => void
} {
  const panes = new Map<string, { paneId: string, state: 'idle' | 'working' }>()
  const closedPanes: string[] = []
  let seq = 0

  return {
    closedPanes,
    setPreexistingMainPane: (paneId: string) => {
      panes.set(MAIN_AGENT_ID, { paneId, state: 'idle' })
    },
    host: {
      ensureSession: async () => {},
      ensureAgentPane: async (spec) => {
        const existing = panes.get(spec.agentName)
        if (existing) {
          return { paneId: existing.paneId, agentName: spec.agentName, state: existing.state }
        }
        seq += 1
        const paneId = `managed-pane-${seq}`
        panes.set(spec.agentName, { paneId, state: 'idle' })
        return { paneId, agentName: spec.agentName, state: 'idle' }
      },
      getAgentState: async name => panes.get(name)?.state ?? 'missing',
      getAgentInfo: async (name) => {
        const found = panes.get(name)
        return found ? { paneId: found.paneId, agentName: name, state: found.state } : undefined
      },
      submitPrompt: async () => {},
      sendKeys: async () => {},
      readOutput: async () => '',
      reportMetadata: async () => {},
      closePane: async (paneId) => {
        closedPanes.push(paneId)
        for (const [agentName, entry] of panes) {
          if (entry.paneId === paneId) {
            panes.delete(agentName)
          }
        }
      },
      attachCommand: name => ['herdr', 'attach', name],
    },
  }
}

function assertAgyMcpSettings(agyRuntime: string, agyCwd: string): void {
  const settings = JSON.parse(fs.readFileSync(path.join(agyRuntime, 'agy-settings.json'), 'utf8')) as {
    trustedWorkspaces?: string[]
    mcpServers?: unknown
    security?: unknown
  }
  expect(settings.trustedWorkspaces).toContain(agyCwd)
  expect(settings.mcpServers).toBeUndefined()
  expect(settings.security).toBeUndefined()

  const pluginMcp = JSON.parse(
    fs.readFileSync(path.join(agyCwd, '.agents', 'plugins', 'famlr', 'mcp_config.json'), 'utf8'),
  ) as {
    mcpServers: Record<string, { type: string, command: string, env: Record<string, string> }>
  }
  const server = pluginMcp.mcpServers.famlr
  expect(server.type).toBe('stdio')
  expect(server.command).toBe('famlr-mcp')
  expect(server.env.FAMLR_ROLE).toBe('main')
  expect(server.env.PATH).toBeTruthy()
}

function sortedToolNames(tools: Array<{ name: string }>): string[] {
  return tools.map(tool => tool.name).toSorted((left, right) => left.localeCompare(right))
}

function assertSanitizedMcpSchemas(client: BusClient): void {
  const mainTools = createMcpTools({ client, role: 'main' })
  const executorTools = createMcpTools({ client, role: 'executor', ticketId: 'tkt_pin_1' })
  const cliTools = createMcpTools({ client, role: 'cli' })

  expect(sortedToolNames(mainTools)).toEqual([
    'famlr_configure',
    'famlr_context',
    'famlr_decide_candidate',
    'famlr_dispatch_ticket',
    'famlr_followup_ticket',
    'famlr_goal',
    'famlr_query',
    'famlr_reply',
    'famlr_wiki_save',
  ])
  expect(sortedToolNames(executorTools)).toEqual([
    'famlr_complete',
    'famlr_context',
    'famlr_handback',
    'famlr_progress',
    'famlr_wiki_save',
  ])
  expect(cliTools).toHaveLength(12)

  for (const tool of cliTools) {
    const serialized = JSON.stringify(tool.inputSchema)
    expect(serialized).not.toContain('"$schema"')
    expect(serialized).not.toContain('"propertyNames"')
    expect(serialized).not.toContain('"const"')
    expect(serialized).not.toContain('"exclusiveMinimum"')
    expect(serialized).not.toContain('"default":{"description":"Arbitrary JSON value"}')
  }

  const recordSchema = z.record(z.string(), z.unknown())
  const optionalDefaultRecord = recordSchema.default({}).optional()
  const defaultedObjectSchema = z.object({ id: z.string(), config: optionalDefaultRecord })
  const defaultedSchema = toMcpInputSchema(defaultedObjectSchema)
  const properties = defaultedSchema.properties as Record<string, Record<string, unknown>>
  expect(properties.config.default).toEqual({})

  const modeAlpha = z.literal('a')
  const modeBeta = z.literal('b')
  const alphaBranch = z.object({ mode: modeAlpha, value: z.string() })
  const betaBranch = z.object({ mode: modeBeta, count: z.number() })
  const unionSchema = toMcpInputSchema(z.discriminatedUnion('mode', [alphaBranch, betaBranch]))
  expect(unionSchema.type).toBe('object')
  expect(Array.isArray(unionSchema.oneOf)).toBe(true)
}

describe('e2e security boundaries, multi-thread chat pagination, daemon lifecycle, and MCP loading fixes', () => {
  const cleanupTasks: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      const task = cleanupTasks.pop()!
      await task()
    }
  })

  it('verifies unified Bus/MCP/Web permission matrices and loopback host rules', () => {
    const mappedLoopback = ['::', 'ffff:', LOOPBACK_IPV4].join('')
    const privateLanHost = ['192.168', '1.20'].join('.')
    expect(isLoopbackHost(LOOPBACK_IPV4)).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('[::1]')).toBe(true)
    expect(isLoopbackHost(mappedLoopback)).toBe(true)
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('')).toBe(false)
    expect(isLoopbackHost(WILDCARD_HOST)).toBe(false)
    expect(isLoopbackHost('[::]')).toBe(false)
    expect(isLoopbackHost(privateLanHost)).toBe(false)

    expect(() => assertWebBindAllowed(WILDCARD_HOST, undefined)).toThrow(BIND_REFUSAL_SNIPPET)
    expect(() => assertWebBindAllowed(WILDCARD_HOST, ' '.repeat(3))).toThrow(BIND_REFUSAL_SNIPPET)
    expect(() => assertWebBindAllowed(LOOPBACK_IPV4, undefined)).not.toThrow()
    expect(() => assertWebBindAllowed(WILDCARD_HOST, REMOTE_SECRET)).not.toThrow()

    expect(isConstantTimeTokenMatch('', 'a')).toBe(false)
    expect(isConstantTimeTokenMatch('short', 'longer')).toBe(false)
    expect(isConstantTimeTokenMatch(REMOTE_SECRET, REMOTE_SECRET)).toBe(true)
    expect(isBusHttpRouteAllowed('executor', 'POST', '/v1/triggers')).toBe(false)
    expect(isBusHttpRouteAllowed('executor', 'POST', '/v1/rpc')).toBe(true)
    expect(isBusHttpRouteAllowed('admin', 'GET', '/v1/sources/feishu/cursor')).toBe(true)
    expect(isBusRpcAllowed('executor', { method: 'route' })).toBe(false)
    expect(isBusRpcAllowed('executor', { method: 'decideCandidate' })).toBe(false)
    expect(isBusRpcAllowed('executor', { method: 'handback' })).toBe(true)
    expect(isBusRpcAllowed('executor', { method: 'wikiSave' })).toBe(true)
    expect(isBusRpcAllowed('executor', { method: 'fetchContext' })).toBe(true)
    expect(isBusRpcAllowed('executor', { method: 'subscription', action: 'unsubscribe' })).toBe(false)
    expect(isBusRpcAllowed('executor', { method: 'subscription', action: 'followForContext' })).toBe(true)
    expect(isMcpToolAllowed('famlr_decide_candidate', 'main')).toBe(true)
    expect(isMcpToolAllowed('famlr_decide_candidate', undefined)).toBe(true)
    expect(isMcpToolAllowed('famlr_decide_candidate', 'executor')).toBe(false)
    expect(isMcpToolAllowed('famlr_complete', 'executor')).toBe(true)
    expect(isMcpToolAllowed('famlr_complete', 'main')).toBe(false)
    expect(isMcpToolAllowed('famlr_complete', 'cli')).toBe(true)
    expect(isMcpToolAllowed('famlr_context', 'executor')).toBe(true)
    expect(isMcpToolAllowed('famlr_wiki_save', 'executor')).toBe(true)
    expect(
      verifyWebAccess({
        requiredAccess: 'owner',
        configuredToken: 'tok',
        cookieHeader: 'other=1; malformed; famlr_web_token=%E0%A4%A',
      }).allowed,
    ).toBe(false)
  })

  it('enforces Web gateway auth across REST, unknown routes, and cookie bootstrap on live WebServer', async () => {
    const root = createShortTestTemporaryDirectory('famlr-web-sec-')
    cleanupTasks.push(() => fs.rmSync(root, { recursive: true, force: true }))
    const webDirectory = path.join(root, 'web-static')
    fs.mkdirSync(webDirectory, { recursive: true })
    fs.writeFileSync(path.join(webDirectory, 'index.html'), STATIC_HTML, 'utf8')

    const { host } = createTrackingHost()
    const daemon = new FamlrDaemon({ famlrHome: root, host, evalWindowMs: 10, passIntervalMs: 5000 })
    await daemon.start()
    cleanupTasks.push(async () => daemon.stop())

    await expect(startWebServer({ famlrHome: root, host: WILDCARD_HOST, port: 0, webDir: webDirectory }))
      .rejects
      .toThrow(BIND_REFUSAL_SNIPPET)

    const web = await startWebServer({
      famlrHome: root,
      host: LOOPBACK_IPV4,
      port: 0,
      authToken: REMOTE_SECRET,
      webDir: webDirectory,
    })
    cleanupTasks.push(async () => web.close())

    const unauthOverview = await fetch(`${web.url}${OVERVIEW_PATH}`)
    expect(unauthOverview.status).toBe(401)
    expect(unauthOverview.headers.get('www-authenticate')).toContain('Bearer')

    const unauthUnknown = await fetch(`${web.url}/api/future-admin-endpoint`, { method: 'POST' })
    expect(unauthUnknown.status).toBe(401)

    const bootstrapPage = await fetch(`${web.url}/?token=${REMOTE_SECRET}`)
    expect(bootstrapPage.status).toBe(200)
    const cookieHeaderValue = bootstrapPage.headers.get('set-cookie') ?? ''
    expect(cookieHeaderValue).toContain(`${WEB_AUTH_COOKIE_NAME}=${REMOTE_SECRET}`)
    expect(cookieHeaderValue).toContain('HttpOnly')

    const cookieOverview = await fetch(`${web.url}${OVERVIEW_PATH}`, {
      headers: { cookie: `${WEB_AUTH_COOKIE_NAME}=${REMOTE_SECRET}` },
    })
    expect(cookieOverview.status).toBe(200)

    const bearerOverview = await fetch(`${web.url}${OVERVIEW_PATH}`, {
      headers: { authorization: `Bearer ${REMOTE_SECRET}` },
    })
    expect(bearerOverview.status).toBe(200)

    const headerOverview = await fetch(`${web.url}${OVERVIEW_PATH}`, {
      headers: { [WEB_AUTH_HEADER_NAME]: REMOTE_SECRET },
    })
    expect(headerOverview.status).toBe(200)
  })

  it('keeps web-main chat history intact even after another local thread writes >220 newer messages', async () => {
    const root = createShortTestTemporaryDirectory('famlr-chat-threads-')
    cleanupTasks.push(() => fs.rmSync(root, { recursive: true, force: true }))
    const webDirectory = path.join(root, 'web-static')
    fs.mkdirSync(webDirectory, { recursive: true })
    fs.writeFileSync(path.join(webDirectory, 'index.html'), STATIC_HTML, 'utf8')

    const { host } = createTrackingHost()
    const daemon = new FamlrDaemon({ famlrHome: root, host, passIntervalMs: 5000 })
    await daemon.start()
    cleanupTasks.push(async () => daemon.stop())
    const adminToken = fs.readFileSync(daemon.busTokenPath, 'utf8').trim()
    const client = new BusClient(daemon.socketPath, { token: adminToken })

    const webSent = await sendLocalMessage(client, 'hello from web-main', { threadId: WEB_MAIN_THREAD, waitTimeoutMs: 0 })
    expect(webSent.triggerId).toBeTruthy()
    await client.rpc({
      method: 'reply',
      request: {
        channel: { source: 'local', thread: { source: 'local', id: WEB_MAIN_THREAD } },
        purpose: 'direct_reply',
        text: 'reply on web-main',
        idempotencyKey: 'idem_web_main_reply_1',
      },
    })

    for (let index = 0; index < 225; index += 1) {
      const cliThread = { source: 'local', id: 'cli-batch' }
      await client.submitTrigger({
        id: `trg_cli_flood_${String(index).padStart(4, '0')}`,
        source: 'local',
        externalId: `ext_cli_${index}`,
        actor: { source: 'local', id: 'owner' },
        threads: [cliThread],
        channel: { source: 'local', thread: cliThread },
        text: `flood message ${index}`,
        at: new Date(Date.now() + index + 1000).toISOString(),
        meta: {},
      })
      await client.rpc({
        method: 'reply',
        request: {
          channel: { source: 'local', thread: cliThread },
          purpose: 'direct_reply',
          text: `flood reply ${index}`,
          idempotencyKey: `idem_cli_flood_${index}`,
        },
      })
    }

    const web = await startWebServer({ famlrHome: root, host: LOOPBACK_IPV4, port: 0, webDir: webDirectory })
    cleanupTasks.push(async () => web.close())

    const response = await fetch(`${web.url}/api/chat/messages?thread=${WEB_MAIN_THREAD}`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { thread: string, messages: Array<{ role: string, text: string }> }
    expect(body.thread).toBe(WEB_MAIN_THREAD)
    expect(body.messages.map(item => item.text)).toEqual([
      'hello from web-main',
      'reply on web-main',
    ])
  })

  it('verifies Agy settings MCP config, CLI role flags, and stale main pane recycling', async () => {
    const root = createShortTestTemporaryDirectory('famlr-mcp-agy-')
    cleanupTasks.push(() => fs.rmSync(root, { recursive: true, force: true }))

    const drivers = createBuiltinDrivers()
    const agyRuntime = path.join(root, 'runtime', MAIN_AGENT_ID)
    const agyCwd = path.join(root, 'wiki')
    const agySpec = drivers.agy.prepareLaunch({
      agentName: MAIN_AGENT_ID,
      role: 'main',
      famlrHome: root,
      runtimeDir: agyRuntime,
      socketPath: path.join(root, 'famlr.sock'),
      busToken: 'admin-tok',
      systemPrompt: 'Main coordinator',
      cwd: agyCwd,
    })
    assertAgyMcpSettings(agyRuntime, agyCwd)
    expect(agySpec.args).toContain('--settings')

    const parsedOptions = resolveMcpConnectionOptions(
      ['--home', root, '--role', 'executor', '--ticket-id=tkt_abc'],
      {},
    )
    expect(parsedOptions.role).toBe('executor')
    expect(parsedOptions.ticketId).toBe('tkt_abc')

    const tracking = createTrackingHost()
    tracking.setPreexistingMainPane('unmanaged-pane-0')
    fs.rmSync(path.join(agyRuntime, 'mcp.json'), { force: true })

    const daemon = new FamlrDaemon({ famlrHome: root, host: tracking.host, passIntervalMs: 40 })
    await daemon.start()
    cleanupTasks.push(async () => daemon.stop())

    await daemon.sessionManager.deliverMainNotice('check main mcp bootstrap')
    expect(tracking.closedPanes).toContain('unmanaged-pane-0')
    expect(fs.existsSync(path.join(root, 'runtime', MAIN_AGENT_ID, 'mcp.json'))).toBe(true)
  })

  it('verifies Draft-07 schema sanitization, Content-Length MCP framing, and daemon lifecycle helpers', async () => {
    const root = createShortTestTemporaryDirectory('famlr-mcp-framed-')
    cleanupTasks.push(() => fs.rmSync(root, { recursive: true, force: true }))

    const tracking = createTrackingHost()
    const daemon = new FamlrDaemon({ famlrHome: root, host: tracking.host, passIntervalMs: 35 })
    await daemon.start()
    cleanupTasks.push(async () => daemon.stop())

    let didThrowOnce = false
    const originalPoll = daemon.sessionManager.pollAgents.bind(daemon.sessionManager)
    daemon.sessionManager.pollAgents = async () => {
      if (!didThrowOnce) {
        didThrowOnce = true
        throw new Error('transient e2e poll failure')
      }
      await originalPoll()
    }
    daemon.scheduleImmediatePass()
    await sleep(90)
    expect(daemon.passStats.retryableErrors).toBe(1)

    const client = new BusClient(daemon.socketPath, {
      token: fs.readFileSync(daemon.busTokenPath, 'utf8').trim(),
    })
    assertSanitizedMcpSchemas(client)
    const tools = createMcpTools({ client, role: 'main' })

    const input = new PassThrough()
    const output = new PassThrough()
    const chunks: Buffer[] = []
    output.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    const mcpServer = new McpServer({ tools, input, output })
    mcpServer.start()
    cleanupTasks.push(() => mcpServer.close())

    const sendFramed = (payload: Record<string, unknown>): void => {
      const body = JSON.stringify(payload)
      input.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    }

    sendFramed({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })
    sendFramed({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} })
    sendFramed({ jsonrpc: '2.0', id: 3, method: 'resources/templates/list', params: {} })
    sendFramed({ jsonrpc: '2.0', id: 4, method: 'prompts/list', params: {} })
    sendFramed({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} })
    input.write('Content-Length: ')
    const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' })
    input.write(`${Buffer.byteLength(pingBody)}\n\n${pingBody}`)
    input.write('Content-Length: invalid\r\n\r\n')
    await sleep(30)

    const rawFramedOutput = Buffer.concat(chunks).toString('utf8')
    expect(rawFramedOutput).toContain('Content-Length:')
    expect(rawFramedOutput).toContain('"famlr_decide_candidate"')
    expect(rawFramedOutput).toContain('"famlr_dispatch_ticket"')
    expect(rawFramedOutput).toContain('"resources":[]')
    expect(rawFramedOutput).toContain('"resourceTemplates":[]')
    expect(rawFramedOutput).toContain('"prompts":[]')

    const resourceStack = new DaemonResourceStack()
    resourceStack.own('teardown-err', () => {
      throw new Error('simulated resource error')
    })
    expect(resourceStack.labels()).toEqual(['teardown-err'])
    await resourceStack.unwindAll('shutdown')
    expect(classifyDaemonPassError(new DaemonFatalError('boom'))).toBe('fatal')
    expect(classifyDaemonPassError({ code: 'SQLITE_NOTADB' })).toBe('fatal')
    const longSocket = resolveSocketPath(path.join(root, 'x'.repeat(110)))
    expect(Buffer.byteLength(longSocket)).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES)
  })

  it('covers permission edge matrix, FAMLR_WEB_TOKEN env resolution, static root/traversal guards, and main spec mismatches', async () => {
    expect(isBusHttpRouteAllowed('executor', 'DELETE', '/unknown')).toBe(false)
    expect(isBusRpcAllowed('executor', { method: 'ack' })).toBe(true)
    expect(verifyWebAccess({ requiredAccess: 'owner', configuredToken: REMOTE_SECRET, cookieHeader: `${WEB_AUTH_COOKIE_NAME}=` }).allowed).toBe(false)
    expect(verifyWebAccess({ requiredAccess: 'owner', configuredToken: REMOTE_SECRET, queryToken: REMOTE_SECRET })).toEqual({ allowed: true, shouldSetCookie: true })

    const root = createShortTestTemporaryDirectory('famlr-perm-edges-')
    cleanupTasks.push(() => fs.rmSync(root, { recursive: true, force: true }))
    expect(resolveConfiguredWebAuthToken(root, undefined, { FAMLR_WEB_TOKEN: 'env-tok-1' })).toBe('env-tok-1')

    const webDirectory = path.join(root, 'web-dist')
    fs.mkdirSync(webDirectory, { recursive: true })
    fs.writeFileSync(path.join(webDirectory, 'index.html'), STATIC_HTML, 'utf8')

    const tracking = createTrackingHost()
    const daemon = new FamlrDaemon({ famlrHome: root, host: tracking.host, passIntervalMs: 60 })
    await daemon.start()
    cleanupTasks.push(async () => daemon.stop())

    const web = await startWebServer({ famlrHome: root, port: 0, webDir: webDirectory })
    cleanupTasks.push(async () => web.close())
    const rootHtml = await fetch(`${web.url}/`)
    expect(rootHtml.status).toBe(200)
    const traversal = await fetch(`${web.url}/..%2fpackage.json`)
    expect(traversal.status).toBe(404)

    await daemon.sessionManager.deliverMainNotice('bootstrap-1')
    await daemon.sessionManager.deliverMainNotice('reuse-clean-2')
    const mainDirectory = path.join(root, 'runtime', MAIN_AGENT_ID)
    const specFile = path.join(mainDirectory, 'launch.json')
    const validSpec = JSON.parse(fs.readFileSync(specFile, 'utf8')) as Record<string, unknown>

    fs.writeFileSync(specFile, '"not-an-object"', 'utf8')
    await daemon.sessionManager.syncMainPolicy()

    await daemon.sessionManager.deliverMainNotice('recreate-after-non-object')
    const refreshedSpec = JSON.parse(fs.readFileSync(specFile, 'utf8')) as Record<string, unknown>
    fs.writeFileSync(specFile, JSON.stringify({ ...refreshedSpec, socketPath: path.join(root, 'other.sock') }), 'utf8')
    await daemon.sessionManager.syncMainPolicy()

    await daemon.sessionManager.deliverMainNotice('recreate-after-socket-mismatch')
    const thirdSpec = JSON.parse(fs.readFileSync(specFile, 'utf8')) as Record<string, unknown>
    fs.writeFileSync(specFile, JSON.stringify({ ...thirdSpec, paneId: 'stale-pane-id' }), 'utf8')
    await daemon.sessionManager.syncMainPolicy()

    await daemon.sessionManager.deliverMainNotice('recreate-after-pane-mismatch')
    fs.rmSync(path.join(mainDirectory, 'mcp.json'), { force: true })
    await daemon.sessionManager.syncMainPolicy()
    expect(validSpec.driver).toBe('claude')
  })
})
