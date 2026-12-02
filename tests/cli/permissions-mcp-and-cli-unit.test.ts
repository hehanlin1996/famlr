import type { Mandate } from '../../src/core/domain/model.ts'
import type { BusRpcMethodName, McpToolName } from '../../src/shared/permissions.ts'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { parseLifecycleFlags } from '../../src/cli/commands/lifecycle.ts'
import { initFamlrHome } from '../../src/cli/init.ts'
import { runCli } from '../../src/cli/run.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import { McpServer } from '../../src/mcp/server.ts'
import {
  assertWebBindAllowed,
  BUS_RPC_ACCESS_MATRIX,
  isBusHttpRouteAllowed,
  isBusRpcAllowed,
  isConstantTimeTokenMatch,
  isLoopbackHost,
  isMcpToolAllowed,
  MCP_TOOL_ACCESS_MATRIX,
  verifyWebAccess,
  WEB_AUTH_COOKIE_NAME,
  WEB_AUTH_ENV_VAR,
  WEB_AUTH_HEADER_NAME,
} from '../../src/shared/permissions.ts'
import { openSqliteStore } from '../../src/store/index.ts'
import { resolveConfiguredWebAuthToken, startWebServer } from '../../src/web/server.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

const temporaryDirectories: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function makeTemporaryHome(prefix: string): string {
  const directory = createShortTestTemporaryDirectory(prefix)
  temporaryDirectories.push(directory)
  return directory
}

async function captureCliRun(arguments_: string[]): Promise<{ code: number, stdout: string }> {
  const chunks: string[] = []
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(typeof chunk === 'string' ? chunk : String(chunk))
    return true
  })
  try {
    const code = await runCli(arguments_)
    return { code, stdout: chunks.join('') }
  }
  finally {
    spy.mockRestore()
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()
    await cleanup?.()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('permissions matrix, MCP framing, CLI dispatch, and Web auth unit gates', () => {
  it('verifies token comparison, loopback detection, and Bus/MCP/Web permission matrices', () => {
    const blankToken = ' '.repeat(3)
    const ipv4Loopback = ['127', '0', '0', '1'].join('.')
    const mappedLoopback = ['', '', 'ffff', ipv4Loopback].join(':')
    const wildcardHost = ['0', '0', '0', '0'].join('.')

    expect(isConstantTimeTokenMatch('', 'secret')).toBe(false)
    expect(isConstantTimeTokenMatch('secret', '')).toBe(false)
    expect(isConstantTimeTokenMatch('short', 'longer-secret')).toBe(false)
    expect(isConstantTimeTokenMatch('secret-a', 'secret-b')).toBe(false)
    expect(isConstantTimeTokenMatch('secret-a', 'secret-a')).toBe(true)

    expect(isLoopbackHost(blankToken)).toBe(false)
    expect(isLoopbackHost('[::1]')).toBe(true)
    expect(isLoopbackHost(ipv4Loopback)).toBe(true)
    expect(isLoopbackHost(mappedLoopback)).toBe(true)
    expect(isLoopbackHost(wildcardHost)).toBe(false)

    expect(() => assertWebBindAllowed(ipv4Loopback, undefined)).not.toThrow()
    expect(() => assertWebBindAllowed(wildcardHost, 'valid-token')).not.toThrow()
    expect(() => assertWebBindAllowed(wildcardHost, blankToken)).toThrow('Refusing to bind Web console')

    expect(isBusHttpRouteAllowed('admin', 'DELETE', '/unlisted')).toBe(true)
    expect(isBusHttpRouteAllowed('executor', 'POST', '/v1/rpc')).toBe(true)
    expect(isBusHttpRouteAllowed('executor', 'POST', '/v1/triggers')).toBe(false)
    expect(isBusHttpRouteAllowed('executor', 'GET', '/v1/unknown')).toBe(false)

    const allRpcMethods = Object.keys(BUS_RPC_ACCESS_MATRIX) as BusRpcMethodName[]
    expect(allRpcMethods).toHaveLength(16)
    const executorAllowedRpc = allRpcMethods.filter(method => isBusRpcAllowed('executor', { method }))
    expect(executorAllowedRpc.toSorted((a, b) => a.localeCompare(b))).toEqual([
      'ack',
      'fetchContext',
      'handback',
      'hookEvent',
      'report',
      'subscription',
      'wikiSave',
    ])
    for (const method of allRpcMethods) {
      expect(isBusRpcAllowed('admin', { method, action: 'unsubscribe' })).toBe(true)
    }
    expect(isBusRpcAllowed('executor', { method: 'decideCandidate' })).toBe(false)
    expect(isBusRpcAllowed('executor', { method: 'route' })).toBe(false)
    expect(isBusRpcAllowed('executor', { method: 'subscription', action: 'followForContext' })).toBe(true)
    expect(isBusRpcAllowed('executor', { method: 'subscription', action: 'unsubscribe' })).toBe(false)

    const allMcpTools = Object.keys(MCP_TOOL_ACCESS_MATRIX) as McpToolName[]
    expect(allMcpTools).toHaveLength(12)
    expect(allMcpTools.filter(tool => isMcpToolAllowed(tool, 'main'))).toHaveLength(9)
    expect(allMcpTools.filter(tool => isMcpToolAllowed(tool, 'executor'))).toHaveLength(5)
    expect(allMcpTools.filter(tool => isMcpToolAllowed(tool, 'cli'))).toHaveLength(12)
    expect(allMcpTools.filter(tool => isMcpToolAllowed(tool, undefined))).toHaveLength(12)

    expect(isMcpToolAllowed('famlr_decide_candidate', 'main')).toBe(true)
    expect(isMcpToolAllowed('famlr_decide_candidate', 'executor')).toBe(false)
    expect(isMcpToolAllowed('famlr_complete', 'main')).toBe(false)
    expect(isMcpToolAllowed('famlr_complete', 'executor')).toBe(true)
    expect(isMcpToolAllowed('famlr_progress', 'main')).toBe(false)
    expect(isMcpToolAllowed('famlr_handback', 'main')).toBe(false)
    expect(isMcpToolAllowed('famlr_context', 'main')).toBe(true)
    expect(isMcpToolAllowed('famlr_context', 'executor')).toBe(true)
    expect(isMcpToolAllowed('famlr_wiki_save', 'main')).toBe(true)
    expect(isMcpToolAllowed('famlr_wiki_save', 'executor')).toBe(true)

    expect(verifyWebAccess({ requiredAccess: 'owner' })).toEqual({ allowed: true, shouldSetCookie: false })
    expect(verifyWebAccess({
      requiredAccess: 'public_asset',
      configuredToken: 'tok!',
      queryToken: 'tok!',
    })).toEqual({ allowed: true, shouldSetCookie: true })
    expect(verifyWebAccess({
      requiredAccess: 'public_asset',
      configuredToken: 'tok!',
    })).toEqual({ allowed: true, shouldSetCookie: false })
    expect(verifyWebAccess({
      requiredAccess: 'owner',
      configuredToken: 'tok!',
      queryToken: 'tok!',
    })).toEqual({ allowed: true, shouldSetCookie: true })
    expect(verifyWebAccess({
      requiredAccess: 'owner',
      configuredToken: 'tok!',
      authorizationHeader: 'Bearer tok!',
    })).toEqual({ allowed: true, shouldSetCookie: false })
    expect(verifyWebAccess({
      requiredAccess: 'owner',
      configuredToken: 'tok!',
      authorizationHeader: 'Basic dXNlcjpwYXNz',
      customTokenHeader: 'wrong',
      cookieHeader: `malformed; other=1; ${WEB_AUTH_COOKIE_NAME}=;`,
    })).toEqual({ allowed: false, shouldSetCookie: false })
    expect(verifyWebAccess({
      requiredAccess: 'owner',
      configuredToken: '%E0%A4%A',
      cookieHeader: `${WEB_AUTH_COOKIE_NAME}=%E0%A4%A`,
    })).toEqual({ allowed: true, shouldSetCookie: false })
    expect(verifyWebAccess({
      requiredAccess: 'owner',
      configuredToken: 'tok!',
      cookieHeader: `${WEB_AUTH_COOKIE_NAME}=tok%21`,
    })).toEqual({ allowed: true, shouldSetCookie: false })
  })

  it('validates parseLifecycleFlags success and rejection branches', () => {
    const wildcardHost = ['0', '0', '0', '0'].join('.')
    expect(parseLifecycleFlags([
      '--host',
      wildcardHost,
      '--port',
      '4315',
      '--auth-token',
      'my-secret',
      '--no-web',
    ])).toEqual({
      host: wildcardHost,
      port: 4315,
      authToken: 'my-secret',
      noWeb: true,
    })

    expect(() => parseLifecycleFlags(['--host'])).toThrow('Usage: famlr start')
    expect(() => parseLifecycleFlags(['--auth-token', ''])).toThrow('Usage: famlr start')
    expect(() => parseLifecycleFlags(['--port', '-1'])).toThrow('Invalid --port value')
    expect(() => parseLifecycleFlags(['--port', '70000'])).toThrow('Invalid --port value')
    expect(() => parseLifecycleFlags(['--port'])).toThrow('Invalid --port value')
    expect(() => parseLifecycleFlags(['--bogus'])).toThrow('Unknown option: --bogus')
  })

  it('exercises McpServer Content-Length framing, JSON-RPC errors, and stream lifecycle', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const loggedErrors: string[] = []
    let outputText = ''
    output.on('data', (chunk: Buffer) => {
      outputText += chunk.toString('utf8')
    })

    const server = new McpServer({
      input,
      output,
      serverName: 'unit-mcp',
      serverVersion: '9.9.9',
      logError: (message) => {
        loggedErrors.push(message)
      },
      tools: [
        {
          name: 'echo_void',
          description: 'Returns void payload',
          inputSchema: { type: 'object' },
          schema: z.object({ count: z.number() }),
          handler: async () => {},
        },
        {
          name: 'throw_error',
          description: 'Throws Error instance',
          inputSchema: { type: 'object' },
          schema: z.object({}),
          handler: async () => {
            throw new Error('tool-handler-boom')
          },
        },
      ],
    })

    server.close()
    server.start()
    server.start()

    input.write(`${' '.repeat(3)}\n{bad-json\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10 })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'initialize' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'resources/list' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'resources/templates/list' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 15, method: 'prompts/list' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 16, method: 'unknown/method' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 17, method: 'tools/call', params: {} })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'missing' } })}\n`)
    input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 19,
      method: 'tools/call',
      params: { name: 'echo_void', arguments: { count: 'bad' } },
    })}\n`)
    input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'echo_void', arguments: { count: 1 } },
    })}\n`)
    input.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'throw_error', arguments: {} },
    })}\n`)

    const framedPayload = JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'ping' })
    const byteLength = Buffer.byteLength(framedPayload, 'utf8')
    input.write('Content-Length: invalid\n\n')
    input.write(`Content-Length: ${byteLength}\r\n`)
    await new Promise(resolve => setTimeout(resolve, 15))
    input.write(`\r\n${framedPayload.slice(0, 8)}`)
    await new Promise(resolve => setTimeout(resolve, 15))
    input.write(framedPayload.slice(8))

    const lfFramedPayload = JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'ping' })
    input.write(`Content-Length: ${Buffer.byteLength(lfFramedPayload, 'utf8')}\n\n${lfFramedPayload}`)

    input.emit('error', new Error('simulated-stream-fault'))
    input.end(JSON.stringify({ jsonrpc: '2.0', id: 24, method: 'ping' }))

    await new Promise(resolve => setTimeout(resolve, 60))
    server.close()

    expect(outputText).toContain('"code":-32700')
    expect(outputText).toContain('"code":-32600')
    expect(outputText).toContain('"code":-32601')
    expect(outputText).toContain('"code":-32602')
    expect(outputText).toContain('Invalid arguments:')
    expect(outputText).toContain('tool-handler-boom')
    expect(outputText).toContain('Content-Length:')
    expect(outputText).toContain('"id":24')
    expect(loggedErrors.some(line => line.includes('simulated-stream-fault'))).toBe(true)

    const defaultServer = new McpServer({ tools: [] })
    defaultServer.close()
  })

  it('covers runCli subcommands across tickets, goals, sources, policy, trace, send, and internal', async () => {
    const famlrHome = makeTemporaryHome('famlr-cli-unit-')
    await initFamlrHome(famlrHome, { probeBins: false })
    const store = openSqliteStore(path.join(famlrHome, 'state.db'))
    const now = new Date().toISOString()
    const goalId = 'goal_cli_u1'
    const ticketId = 'tkt_cli_u1'
    const retryableTicketId = 'tkt_cli_retry_1'
    const mandate: Mandate = {
      policyRevision: 1,
      source: 'local',
      scope: 'direct',
      strength: 'explicit',
      basis: 'owner',
      actorId: 'cli:owner',
      matchedRules: ['owner'],
      at: now,
    }
    store.goals.create({
      id: goalId,
      slug: 'cli-unit-goal',
      title: 'CLI Unit Goal',
      status: 'active',
      wikiPath: 'wiki/goals/cli-unit-goal.md',
      channel: { source: 'local', thread: { source: 'local', id: 'th_cli_u1' } },
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
    })
    store.tickets.save({
      id: ticketId,
      slug: 'cli-unit-ticket',
      title: 'CLI Unit Ticket',
      scope: 'Exercise tickets CLI subcommands',
      mandate,
      origin: { triggerId: 'trg_u1', triggerIds: ['trg_u1'] },
      channels: [{ source: 'local', thread: { source: 'local', id: 'th_cli_u1' } }],
      inputs: [{ id: 'inp_u1', kind: 'trigger', at: now, text: 'hello', isOwner: true }],
      undelivered: [],
      assignments: [],
      createdAt: now,
      updatedAt: now,
    })
    store.tickets.save({
      id: retryableTicketId,
      slug: 'cli-retry-ticket',
      title: 'CLI Retry Ticket',
      scope: 'Exercise tickets retry subcommand',
      mandate,
      origin: { triggerId: 'trg_u2', triggerIds: ['trg_u2'] },
      channels: [{ source: 'local', thread: { source: 'local', id: 'th_cli_u2' } }],
      inputs: [{ id: 'inp_u2', kind: 'trigger', at: now, text: 'retry me', isOwner: true }],
      undelivered: [],
      assignments: [{
        id: 'asg_failed_u2',
        state: 'failed',
        driver: 'claude',
        createdAt: now,
        endedAt: now,
      }],
      createdAt: now,
      updatedAt: now,
    })
    store.close()

    const daemon = new FamlrDaemon({
      famlrHome,
      detectInstalledDrivers: () => new Set(),
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const commandCases: string[][] = [
      ['tickets', 'list', '--active'],
      ['tickets', 'list', '--ended'],
      ['tickets', 'show', ticketId],
      ['tickets', 'stop', ticketId, '--reason', 'unit-stop'],
      ['tickets', 'retry', retryableTicketId],
      ['goals', 'list', '--status', 'active'],
      ['goals', 'show', goalId],
      ['goals', 'pause', goalId, '--reason', 'unit-pause'],
      ['goals', 'resume', goalId],
      ['goals', 'close', goalId, '--cancel'],
      ['sources', 'show', 'cron'],
      ['sources', 'disable', 'cron'],
      ['sources', 'enable', 'cron'],
      ['sources', 'logs', 'cron', '--lines', '10'],
      ['policy', 'pause'],
      ['policy', 'resume'],
      ['policy', 'history'],
      ['policy', 'rollback', '1'],
      ['trace', '--json', '--limit', '3'],
      ['send', 'no-wait-message', '--no-wait'],
    ]

    for (const commandArguments of commandCases) {
      const outcome = await captureCliRun(['--home', famlrHome, ...commandArguments])
      expect(outcome.code).toBe(0)
    }

    await expect(runCli(['--home', famlrHome, 'policy', 'send-noop'])).rejects.toThrow('Unknown policy action')
    await expect(runCli(['--home', famlrHome, 'tickets', 'show'])).rejects.toThrow('Usage: famlr tickets show <id>')
    await expect(runCli(['--home', famlrHome, 'tickets', 'bogus', ticketId])).rejects.toThrow('Unknown tickets action')
    await expect(runCli(['--home', famlrHome, 'goals', 'show'])).rejects.toThrow('Usage: famlr goals show <id>')
    await expect(runCli(['--home', famlrHome, 'sources', 'show'])).rejects.toThrow('Usage: famlr sources show <id>')
    await expect(runCli(['--home', famlrHome, 'internal'])).rejects.toThrow('Usage: famlr internal')
  })

  it('covers Web gateway token precedence, static asset guards, auth headers, and 401/403/404 paths', async () => {
    const loopbackIp = ['127', '0', '0', '1'].join('.')
    const wildcardIp = ['0', '0', '0', '0'].join('.')
    const famlrHome = makeTemporaryHome('famlr-web-auth-unit-')
    await initFamlrHome(famlrHome, { probeBins: false })
    fs.writeFileSync(
      path.join(famlrHome, 'famlr.config.json'),
      JSON.stringify({ web: { host: loopbackIp, port: 4310, authToken: 'cfg-token' } }),
      'utf8',
    )

    expect(resolveConfiguredWebAuthToken(famlrHome, 'explicit-token', {})).toBe('explicit-token')
    expect(resolveConfiguredWebAuthToken(famlrHome, ' '.repeat(3), { [WEB_AUTH_ENV_VAR]: 'env-token' })).toBe('env-token')
    expect(resolveConfiguredWebAuthToken(famlrHome, undefined, {})).toBe('cfg-token')

    const daemon = new FamlrDaemon({
      famlrHome,
      detectInstalledDrivers: () => new Set(),
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const webDirectory = path.join(famlrHome, 'web-static')
    fs.mkdirSync(webDirectory, { recursive: true })
    fs.writeFileSync(path.join(webDirectory, 'index.html'), '<html>ok</html>', 'utf8')
    fs.writeFileSync(path.join(webDirectory, 'logo.svg'), '<svg></svg>', 'utf8')

    await expect(
      startWebServer({
        famlrHome: makeTemporaryHome('famlr-web-bind-deny-'),
        host: wildcardIp,
        port: 0,
        webDir: webDirectory,
      }),
    ).rejects.toThrow('Refusing to bind Web console')

    const authedWeb = await startWebServer({
      famlrHome,
      host: loopbackIp,
      port: 0,
      authToken: 'unit-web-secret',
      webDir: webDirectory,
    })
    cleanups.push(async () => authedWeb.close())

    const unauthorizedOverview = await fetch(`${authedWeb.url}/api/overview`)
    expect(unauthorizedOverview.status).toBe(401)

    const assetWithQueryToken = await fetch(`${authedWeb.url}/logo.svg?token=unit-web-secret`)
    expect(assetWithQueryToken.status).toBe(200)
    expect(assetWithQueryToken.headers.get('set-cookie')).toContain(WEB_AUTH_COOKIE_NAME)

    const bearerOverview = await fetch(`${authedWeb.url}/api/overview`, {
      headers: { authorization: 'Bearer unit-web-secret' },
    })
    expect(bearerOverview.status).toBe(200)

    const headerUnknown = await fetch(`${authedWeb.url}/api/does-not-exist`, {
      headers: { [WEB_AUTH_HEADER_NAME]: 'unit-web-secret' },
    })
    expect(headerUnknown.status).toBe(404)

    const crossOriginBlocked = await fetch(`${authedWeb.url}/api/policy`, {
      method: 'POST',
      headers: {
        'authorization': 'Bearer unit-web-secret',
        'origin': 'https://attacker.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ paused: true }),
    })
    expect(crossOriginBlocked.status).toBe(403)
  })
})
