import type { Buffer } from 'node:buffer'
import type {
  AssessorPort,
  Candidate,
  ExecutorPort,
  Goal,
  PolicyView,
  Trigger,
} from '../../src/core/index.ts'
import type { ProbeResult, ProbeRunner } from '../../src/sources/cron.ts'
import type { SourceRecord, SqliteStore } from '../../src/store/index.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { BusServer } from '../../src/bus/server.ts'
import { buildPolicyView, Engine } from '../../src/core/index.ts'
import { resolveMcpConnectionOptions } from '../../src/mcp/config.ts'
import { McpServer } from '../../src/mcp/server.ts'
import { createMcpTools } from '../../src/mcp/tools.ts'
import { EffectState, OutboxStatusValue, SourceKind, SourceMode } from '../../src/shared/constants.ts'
import {
  createDefaultCronSourceRecord,
  createWaitingWakeupJob,
  CronJobSpecSchema,
  evaluateAllJobs,
  runCronSourceCli,
  runCronTick,
  runProbeCommand,
  scheduleWaitingWakeup,
  upsertCronJobInSource,
} from '../../src/sources/cron.ts'
import { resolveJobs } from '../../src/sources/cron/evaluator.ts'
import {
  createDefaultTelemetrySourceRecord,
  filterAnomaliesByCooldown,
  inspectFamlrHealth,
  runTelemetrySourceCli,
  runTelemetryTick,
} from '../../src/sources/telemetry/index.ts'
import { DurableOutbox, openSqliteStore, PolicyConfigSchema } from '../../src/store/index.ts'

interface JsonRpcResponseMessage {
  jsonrpc: string
  id: string | number | null
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

interface ToolCallResultPayload {
  content: Array<{ type: string, text: string }>
  isError?: boolean
}

interface LiveBusHarness {
  famlrHome: string
  socketPath: string
  store: SqliteStore
  outbox: DurableOutbox
  engine: Engine
  server: BusServer
  client: BusClient
  close: () => Promise<void>
}

const temporaryDirectories: string[] = []
const activeHarnesses: LiveBusHarness[] = []

function makeTemporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

async function createLiveBusHarness(prefix = 'famlr-e2e-mct-'): Promise<LiveBusHarness> {
  const famlrHome = makeTemporaryDirectory(prefix)
  const databasePath = path.join(famlrHome, 'state.db')
  const socketPath = path.join(famlrHome, 'famlr.sock')
  const store = openSqliteStore(databasePath)
  store.sources.save({
    id: 'local',
    title: 'Local',
    kind: SourceKind.Stream,
    command: 'local',
    schedule: '',
    mode: SourceMode.Auto,
    config: {},
    enabled: true,
  })
  const outbox = new DurableOutbox(store)

  const resolvePolicyView = (): PolicyView => {
    const current = store.policyVersions.current()
    const policy = current?.value ?? PolicyConfigSchema.parse({})
    const revision = current?.revision ?? 1
    const sources = new Map<string, SourceRecord>(store.sources.list().map(s => [s.id, s]))
    return buildPolicyView(policy, sources, revision)
  }

  const assessor: AssessorPort = {
    enqueue(_candidate: Candidate): void {},
    cancel(_evalId: string): void {},
  }
  const executor: ExecutorPort = {
    startTicket(): void {},
    deliverInputs(): void {},
    stopTicket(): void {},
    resumeTicket(): void {},
  }

  const engine = new Engine({
    repo: store,
    policy: resolvePolicyView(),
    assessor,
    executor,
    outbox,
  })

  const server = new BusServer({
    store,
    outbox,
    engine,
    policyView: resolvePolicyView,
    unlinkStaleSocket: true,
  })
  await server.listen(socketPath)
  const client = new BusClient(socketPath)

  const harness: LiveBusHarness = {
    famlrHome,
    socketPath,
    store,
    outbox,
    engine,
    server,
    client,
    close: async () => {
      await server.close()
      store.close()
    },
  }
  activeHarnesses.push(harness)
  return harness
}

async function waitForLineCount(lines: readonly unknown[], expectedCount: number, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (lines.length >= expectedCount) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for ${expectedCount} JSON-RPC responses (got ${lines.length})`)
}

function createMcpPipe(serverOptions: {
  tools: ReturnType<typeof createMcpTools>
  serverName?: string
  serverVersion?: string
}): {
  input: PassThrough
  output: PassThrough
  responses: JsonRpcResponseMessage[]
  errors: string[]
  server: McpServer
  sendLine: (payload: string) => Promise<JsonRpcResponseMessage>
} {
  const input = new PassThrough()
  const output = new PassThrough()
  const responses: JsonRpcResponseMessage[] = []
  const errors: string[] = []
  let buffer = ''

  output.on('data', (chunk: Buffer | string) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    const parts = buffer.split('\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) {
      const trimmed = part.trim()
      if (trimmed !== '') {
        responses.push(JSON.parse(trimmed) as JsonRpcResponseMessage)
      }
    }
  })

  const server = new McpServer({
    tools: serverOptions.tools,
    input,
    output,
    logError: (message: string) => {
      errors.push(message)
    },
    serverName: serverOptions.serverName,
    serverVersion: serverOptions.serverVersion,
  })
  server.start()
  server.start()

  const sendLine = async (payload: string): Promise<JsonRpcResponseMessage> => {
    const before = responses.length
    input.write(`${payload}\n`)
    await waitForLineCount(responses, before + 1)
    return responses[before]
  }

  return { input, output, responses, errors, server, sendLine }
}

function parseToolOutput<T>(response: JsonRpcResponseMessage): { payload: T, raw: ToolCallResultPayload } {
  const raw = response.result as ToolCallResultPayload
  return {
    payload: JSON.parse(raw.content[0].text) as T,
    raw,
  }
}

function seedTriggerAndTicket(harness: LiveBusHarness, options: {
  triggerId: string
  ticketId: string
  withChannel?: boolean
  goalId?: string
}): void {
  const nowIso = new Date().toISOString()
  const trigger: Trigger = {
    id: options.triggerId,
    source: 'local',
    threads: [{ source: 'local', id: `thread-${options.triggerId}` }],
    actor: { source: 'local', id: 'owner', name: 'Owner' },
    isOwner: true,
    addressed: 'direct',
    strength: 'explicit',
    human: true,
    mode: 'auto',
    at: nowIso,
    text: 'Test trigger',
    meta: {},
  }
  harness.store.triggers.save(trigger)
  harness.store.tickets.save({
    id: options.ticketId,
    slug: options.ticketId,
    title: `Ticket ${options.ticketId}`,
    scope: 'default',
    ...(options.goalId !== undefined && { goalId: options.goalId }),
    origin: {
      triggerId: options.triggerId,
      triggerIds: [options.triggerId],
    },
    channels: options.withChannel === false
      ? []
      : [{ source: 'local', thread: { source: 'local', id: `thread-${options.triggerId}` } }],
    inputs: [],
    undelivered: [],
    assignments: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  })
}

const runMockProbe: ProbeRunner = async (command: string): Promise<ProbeResult> => {
  if (command === 'echo SILENT') {
    return { exitCode: 0, stdout: 'SILENT\n' }
  }
  if (command === 'echo ALERT') {
    return { exitCode: 0, stdout: 'disk at 95%\n' }
  }
  throw new Error('probe crashed')
}

afterEach(async () => {
  for (const harness of activeHarnesses.splice(0)) {
    await harness.close()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('e2e MCP, Cron, and Telemetry coverage', () => {
  it('resolves MCP connection options from CLI flags and environment', () => {
    const defaultHome = path.join(os.homedir(), '.famlr')
    const defaultResolved = resolveMcpConnectionOptions([], {})
    expect(defaultResolved).toEqual({
      famlrHome: defaultHome,
      socketPath: path.join(defaultHome, 'famlr.sock'),
    })

    const flagResolved = resolveMcpConnectionOptions(
      ['--home', '/var/famlr-custom-home', '--socket', '/var/famlr-custom.sock'],
      { HOME: '/var/famlr-home-a' },
    )
    expect(flagResolved).toEqual({
      famlrHome: '/var/famlr-custom-home',
      socketPath: '/var/famlr-custom.sock',
    })

    const equalsResolved = resolveMcpConnectionOptions(
      ['--home=/var/famlr-eq-home', '--socket=/var/famlr-eq.sock'],
      {},
    )
    expect(equalsResolved).toEqual({
      famlrHome: '/var/famlr-eq-home',
      socketPath: '/var/famlr-eq.sock',
    })

    const emptyFlagResolved = resolveMcpConnectionOptions(
      ['--home=', '--socket', ''],
      { FAMLR_HOME: '/var/famlr-env-home', FAMLR_SOCKET: '/var/famlr-env.sock' },
    )
    expect(emptyFlagResolved).toEqual({
      famlrHome: '/var/famlr-env-home',
      socketPath: '/var/famlr-env.sock',
    })
  })

  it('exercises full McpServer stdio JSON-RPC lifecycle for main and executor roles', async () => {
    const harness = await createLiveBusHarness('famlr-e2e-mcp-')
    harness.store.sources.save(createDefaultCronSourceRecord())
    harness.store.sources.save({
      id: 'local',
      title: 'Local',
      kind: SourceKind.Stream,
      command: 'local',
      schedule: '',
      mode: SourceMode.Auto,
      config: {},
      enabled: true,
    })
    await harness.client.submitTrigger({
      id: 'trg-route-1',
      source: 'local',
      threads: [{ source: 'local', id: 'thread-trg-route-1' }],
      actor: { source: 'local', id: 'owner', name: 'Owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      human: true,
      mode: 'auto',
      text: 'Route me',
      meta: {},
    })
    await harness.client.submitTrigger({
      id: 'trg-attach-1',
      source: 'local',
      threads: [{ source: 'local', id: 'thread-trg-attach-1' }],
      actor: { source: 'local', id: 'owner', name: 'Owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      human: true,
      mode: 'auto',
      text: 'Attach me',
      meta: {},
    })
    await harness.client.submitTrigger({
      id: 'trg-accept-1',
      source: 'local',
      threads: [{ source: 'local', id: 'thread-trg-accept-1' }],
      channel: { source: 'local', thread: { source: 'local', id: 'thread-trg-accept-1' } },
      actor: { source: 'local', id: 'owner', name: 'Owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      human: true,
      mode: 'auto',
      text: 'Create ticket',
      meta: {},
    })
    seedTriggerAndTicket(harness, { triggerId: 'trg-ticket-2', ticketId: 'tkt-no-chan', withChannel: false })

    const mainTools = createMcpTools({ client: harness.client, role: 'main' })
    expect(mainTools.map(t => t.name)).toEqual([
      'famlr_route',
      'famlr_reply',
      'famlr_ack',
      'famlr_report',
      'famlr_subscription',
      'famlr_query',
      'famlr_configure',
      'famlr_goal',
      'famlr_dispatch',
    ])

    const mainPipe = createMcpPipe({
      tools: mainTools,
      serverName: 'famlr-mcp-test',
      serverVersion: '1.2.3',
    })

    // Blank line & notifications produce no response
    mainPipe.input.write('   \n')
    mainPipe.input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    mainPipe.input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 123 })}\n`)

    // Malformed JSON -> -32700
    const parseError = await mainPipe.sendLine('{bad json')
    expect(parseError.error?.code).toBe(-32_700)

    // Invalid request (non-string method with id) -> -32600
    const invalidRequest = await mainPipe.sendLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 42 }))
    expect(invalidRequest.error?.code).toBe(-32_600)

    // Initialize & ping
    const initDefault = await mainPipe.sendLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize' }))
    expect(initDefault.result).toEqual({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'famlr-mcp-test', version: '1.2.3' },
    })

    const initCustom = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    }))
    expect((initCustom.result as { protocolVersion: string }).protocolVersion).toBe('2025-03-26')

    const pingResult = await mainPipe.sendLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }))
    expect(pingResult.result).toEqual({})

    // Unknown method -> -32601
    const unknownMethod = await mainPipe.sendLine(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'nope/method' }))
    expect(unknownMethod.error?.code).toBe(-32_601)

    // tools/list
    const listed = await mainPipe.sendLine(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list' }))
    expect((listed.result as { tools: unknown[] }).tools).toHaveLength(9)

    // tools/call errors: missing name & unknown tool
    const missingName = await mainPipe.sendLine(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} }))
    expect(missingName.error?.code).toBe(-32_602)
    const unknownTool = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'does_not_exist' },
    }))
    expect(unknownTool.error?.code).toBe(-32_602)

    // Invalid zod args -> isError: true
    const invalidArguments = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'famlr_route', arguments: { triggerId: '' } },
    }))
    expect((invalidArguments.result as ToolCallResultPayload).isError).toBe(true)
    expect((invalidArguments.result as ToolCallResultPayload).content[0].text).toContain('Invalid arguments:')

    // 1. famlr_route (direct_reply, accept, & attachTicketId)
    const routeDirect = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'famlr_route',
        arguments: {
          triggerId: 'trg-route-1',
          outcome: { kind: 'direct_reply', text: 'Hello directly' },
        },
      },
    }))
    expect((routeDirect.result as ToolCallResultPayload).isError).toBeUndefined()

    const routeAccept = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 1010,
      method: 'tools/call',
      params: {
        name: 'famlr_route',
        arguments: {
          triggerId: 'trg-accept-1',
          outcome: { kind: 'accept', title: 'Main Ticket', scope: 'test' },
        },
      },
    }))
    expect((routeAccept.result as ToolCallResultPayload).isError).toBeUndefined()
    const mainTicket = harness.store.tickets.list().find(ticket => ticket.title === 'Main Ticket')
    expect(mainTicket).toBeDefined()
    const mainTicketId = mainTicket!.id

    const routeAttach = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'famlr_route',
        arguments: {
          triggerId: 'trg-attach-1',
          attachTicketId: mainTicketId,
          note: 'attached via mcp',
        },
      },
    }))
    expect((routeAttach.result as ToolCallResultPayload).isError).toBeUndefined()

    // 2. famlr_ack & error when ticketId missing
    const ackMissing = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'famlr_ack', arguments: { triggerId: 'trg-route-1', text: 'On it' } },
    }))
    expect((ackMissing.result as ToolCallResultPayload).isError).toBe(true)

    const ackOk = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'famlr_ack', arguments: { ticketId: mainTicketId, triggerId: 'trg-accept-1', text: 'Acked' } },
    }))
    expect(parseToolOutput<{ acked: boolean }>(ackOk).payload.acked).toBe(true)

    // 3. famlr_reply (resolved from ticket, explicit channel, and error cases)
    const replyExplicitChannel = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 1201,
      method: 'tools/call',
      params: {
        name: 'famlr_reply',
        arguments: {
          channel: { source: 'local', thread: { source: 'local', id: 'thread-explicit' } },
          purpose: 'proactive',
          text: 'Explicit channel!',
        },
      },
    }))
    expect((replyExplicitChannel.result as ToolCallResultPayload).isError).toBeUndefined()

    const replyFromTicket = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'famlr_reply',
        arguments: { ticketId: mainTicketId, purpose: 'result', text: 'Done!' },
      },
    }))
    expect((replyFromTicket.result as ToolCallResultPayload).isError).toBeUndefined()

    const replyMissingBoth = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'famlr_reply',
        arguments: { purpose: 'proactive', text: 'Missing channel' },
      },
    }))
    expect((replyMissingBoth.result as ToolCallResultPayload).isError).toBe(true)
    expect((replyMissingBoth.result as ToolCallResultPayload).content[0].text).toContain('requires channel or ticketId')

    const replyNoBoundChannel = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: {
        name: 'famlr_reply',
        arguments: { ticketId: 'tkt-no-chan', purpose: 'result', text: 'No channel' },
      },
    }))
    expect((replyNoBoundChannel.result as ToolCallResultPayload).isError).toBe(true)
    expect((replyNoBoundChannel.result as ToolCallResultPayload).content[0].text).toContain('has no bound channel')

    // 4. famlr_report (progress & ready)
    const reportProgress = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: {
        name: 'famlr_report',
        arguments: { ticketId: mainTicketId, state: 'progress', summary: 'Working' },
      },
    }))
    expect(parseToolOutput<{ ok: boolean, state: string }>(reportProgress).payload.state).toBe('progress')

    const reportReady = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 18,
      method: 'tools/call',
      params: {
        name: 'famlr_report',
        arguments: { ticketId: mainTicketId, state: 'ready', summary: 'All done', silent: true },
      },
    }))
    const readyPayload = parseToolOutput<{ ok: boolean, ended?: unknown }>(reportReady).payload
    expect(readyPayload.ok).toBe(true)
    expect(readyPayload.ended).toBeDefined()

    // 5. famlr_subscription
    const subFollow = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 19,
      method: 'tools/call',
      params: {
        name: 'famlr_subscription',
        arguments: {
          action: 'followForContext',
          ticketId: 'tkt-no-chan',
          thread: { source: 'local', id: 'ctx-thread' },
        },
      },
    }))
    expect(parseToolOutput<{ followed: boolean }>(subFollow).payload.followed).toBe(true)

    const subUnsub = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {
        name: 'famlr_subscription',
        arguments: { action: 'unsubscribe', threadKey: 'local:ctx-thread' },
      },
    }))
    expect((subUnsub.result as ToolCallResultPayload).isError).toBeUndefined()

    // 6. famlr_query (all targets + 404 BusError propagation)
    for (const [index, target] of ['tickets', 'triggers', 'decisions', 'threads', 'sources', 'policy', 'outbox', 'versions'].entries()) {
      const queryResult = await mainPipe.sendLine(JSON.stringify({
        jsonrpc: '2.0',
        id: 100 + index,
        method: 'tools/call',
        params: { name: 'famlr_query', arguments: { target, limit: 10, offset: 0 } },
      }))
      expect((queryResult.result as ToolCallResultPayload).isError).toBeUndefined()
    }

    const queryUnknownTicket = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'famlr_query', arguments: { target: 'ticket', id: 'missing-ticket' } },
    }))
    expect((queryUnknownTicket.result as ToolCallResultPayload).isError).toBe(true)
    expect((queryUnknownTicket.result as ToolCallResultPayload).content[0].text).toContain('Unknown ticket')

    // 7. famlr_configure (policy, source, deleteSource)
    const configPolicy = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: {
        name: 'famlr_configure',
        arguments: { target: 'policy', policy: { paused: false } },
      },
    }))
    expect((configPolicy.result as ToolCallResultPayload).isError).toBeUndefined()

    const customSource: SourceRecord = {
      id: 'custom-mcp-src',
      title: 'Custom MCP Source',
      kind: SourceKind.Interval,
      command: 'echo ok',
      schedule: '60000',
      mode: SourceMode.Auto,
      config: {},
      enabled: true,
    }
    const configSource = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'famlr_configure', arguments: { target: 'source', source: customSource, actor: 'cli' } },
    }))
    expect(parseToolOutput<{ ok: boolean }>(configSource).payload.ok).toBe(true)

    const configDelete = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/call',
      params: { name: 'famlr_configure', arguments: { target: 'deleteSource', id: 'custom-mcp-src', actor: 'cli' } },
    }))
    expect(parseToolOutput<{ deleted: boolean }>(configDelete).payload.deleted).toBe(true)

    // 8. famlr_goal (create, list, get, pause, resume, achieve, cancel)
    const goalCreate = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 25,
      method: 'tools/call',
      params: { name: 'famlr_goal', arguments: { action: 'create', slug: 'mcp-goal', title: 'MCP Goal' } },
    }))
    const createdGoal = parseToolOutput<Goal>(goalCreate).payload
    expect(createdGoal.slug).toBe('mcp-goal')

    const goalList = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 26,
      method: 'tools/call',
      params: { name: 'famlr_goal', arguments: { action: 'list' } },
    }))
    expect(parseToolOutput<{ items: Goal[] }>(goalList).payload.items).toHaveLength(1)

    const goalGet = await mainPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 27,
      method: 'tools/call',
      params: { name: 'famlr_goal', arguments: { action: 'get', id: createdGoal.id } },
    }))
    expect(parseToolOutput<Goal>(goalGet).payload.id).toBe(createdGoal.id)

    for (const [index, action] of ['pause', 'resume', 'achieve', 'cancel'].entries()) {
      const updatedGoal = await mainPipe.sendLine(JSON.stringify({
        jsonrpc: '2.0',
        id: 200 + index,
        method: 'tools/call',
        params: { name: 'famlr_goal', arguments: { action, id: createdGoal.id, reason: `test ${action}` } },
      }))
      expect((updatedGoal.result as ToolCallResultPayload).isError).toBeUndefined()
    }

    // Stream error, default role, undefined-returning tool, and non-Error throw coverage
    mainPipe.input.emit('error', new Error('stream glitch'))
    expect(mainPipe.errors.some(message => message.includes('input error: stream glitch'))).toBe(true)
    mainPipe.server.close()

    const defaultRoleTools = createMcpTools({ client: harness.client })
    expect(defaultRoleTools).toHaveLength(9)
    const defaultServer = new McpServer({ tools: defaultRoleTools })
    expect(defaultServer).toBeDefined()
    defaultServer.close()

    const customPipe = createMcpPipe({
      tools: [
        {
          name: 'void_tool',
          description: 'Returns undefined',
          schema: defaultRoleTools[0].schema,
          inputSchema: {},
          handler: async () => {},
        },
        {
          name: 'string_throw_tool',
          description: 'Throws string',
          schema: defaultRoleTools[0].schema,
          inputSchema: {},
          handler: async () => {
            throw new Error('custom_boom')
          },
        },
      ],
    })
    const voidCall = await customPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'void_tool', arguments: { triggerId: 'x' } },
    }))
    expect(parseToolOutput<{ ok: boolean }>(voidCall).payload.ok).toBe(true)
    const noParametersCall = await customPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
    }))
    expect(noParametersCall.error?.code).toBe(-32_602)
    const missingArgumentsCall = await customPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'void_tool' },
    }))
    expect((missingArgumentsCall.result as ToolCallResultPayload).isError).toBe(true)
    const throwCall = await customPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'string_throw_tool', arguments: { triggerId: 'x' } },
    }))
    expect((throwCall.result as ToolCallResultPayload).isError).toBe(true)
    expect((throwCall.result as ToolCallResultPayload).content[0].text).toBe('custom_boom')
    customPipe.server.close()

    // Executor role with ticket pinning (against a real accepted ticket)
    await harness.client.submitTrigger({
      id: 'trg-exec-1',
      source: 'local',
      threads: [{ source: 'local', id: 'thread-trg-exec-1' }],
      channel: { source: 'local', thread: { source: 'local', id: 'thread-trg-exec-1' } },
      actor: { source: 'local', id: 'owner', name: 'Owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      human: true,
      mode: 'auto',
      text: 'Executor ticket trigger',
      meta: {},
    })
    const execTicketDecision = await harness.client.rpc({
      method: 'route',
      triggerId: 'trg-exec-1',
      outcome: { kind: 'accept', title: 'Executor Ticket', scope: 'test' },
    })
    expect(execTicketDecision).toBeDefined()
    const executorTicket = harness.store.tickets.list().find(ticket => ticket.title === 'Executor Ticket')
    expect(executorTicket).toBeDefined()
    const executorTicketId = executorTicket!.id

    const executorTools = createMcpTools({
      client: harness.client,
      role: 'executor',
      ticketId: executorTicketId,
    })
    expect(executorTools.map(t => t.name)).toEqual([
      'famlr_ack',
      'famlr_report',
      'famlr_subscription',
    ])
    const executorPipe = createMcpPipe({ tools: executorTools })

    const execReportPinned = await executorPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'famlr_report', arguments: { state: 'progress', summary: 'Pinned ok' } },
    }))
    expect(parseToolOutput<{ ticketId: string }>(execReportPinned).payload.ticketId).toBe(executorTicketId)

    const execReportMismatch = await executorPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'famlr_report', arguments: { ticketId: 'other-ticket', state: 'progress', summary: 'Mismatch' } },
    }))
    expect((execReportMismatch.result as ToolCallResultPayload).isError).toBe(true)
    expect((execReportMismatch.result as ToolCallResultPayload).content[0].text).toContain('does not match pinned ticket')

    const execUnsubForbidden = await executorPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'famlr_subscription', arguments: { action: 'unsubscribe', threadKey: 'local:x' } },
    }))
    expect((execUnsubForbidden.result as ToolCallResultPayload).isError).toBe(true)
    expect((execUnsubForbidden.result as ToolCallResultPayload).content[0].text).toContain('Executor role is not allowed')

    const execSubMismatch = await executorPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'famlr_subscription',
        arguments: { action: 'followForContext', ticketId: 'other-ticket', thread: { source: 'local', id: 'y' } },
      },
    }))
    expect((execSubMismatch.result as ToolCallResultPayload).isError).toBe(true)
    expect((execSubMismatch.result as ToolCallResultPayload).content[0].text).toContain('does not match pinned ticket')

    const execSubPinned = await executorPipe.sendLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'famlr_subscription',
        arguments: { action: 'followForContext', thread: { source: 'local', id: 'pinned-ctx' } },
      },
    }))
    expect(parseToolOutput<{ followed: boolean }>(execSubPinned).payload.followed).toBe(true)

    executorPipe.server.close()
  })

  it('exercises Cron jobs, quiet hours, catch-up windows, probes, and Cron CLI', async () => {
    // Schema validation branches
    expect(() => CronJobSpecSchema.parse({ id: 'bad-cron', kind: 'cron', prompt: 'hi' })).toThrow('cron job requires expr')
    expect(() => CronJobSpecSchema.parse({ id: 'bad-at', kind: 'at', prompt: 'hi' })).toThrow('at job requires at timestamp')
    expect(() => CronJobSpecSchema.parse({ id: 'bad-hb', kind: 'heartbeat', prompt: 'hi' })).toThrow('heartbeat job requires intervalMs')

    const defaultSource = createDefaultCronSourceRecord({ enabled: true, intervalMs: 60_000 })
    expect(resolveJobs(defaultSource)).toHaveLength(2)
    expect(resolveJobs({ ...defaultSource, config: {} })).toHaveLength(1)

    // Real probe command branches: success, non-zero exit, and timeout
    const probeOk = await runProbeCommand('echo alert-line')
    expect(probeOk).toEqual({ exitCode: 0, stdout: 'alert-line\n' })
    const probeFail = await runProbeCommand('exit 3')
    expect(probeFail.exitCode).toBe(3)
    const probeTimeout = await runProbeCommand('sleep 1', 20)
    expect(probeTimeout.exitCode).not.toBe(0)

    // Quiet hours: same-day (09:00-17:00 UTC) and spanning midnight (22:00-06:00 UTC)
    const quietCronJob = CronJobSpecSchema.parse({
      id: 'cron-quiet',
      kind: 'cron',
      expr: '0 * * * *',
      prompt: 'Hourly check',
      catchUpWindowMs: 3_600_000,
      respectQuietHours: true,
      silentUpkeep: true,
    })
    const ignoreQuietCronJob = CronJobSpecSchema.parse({
      id: 'cron-always',
      kind: 'cron',
      expr: '0 * * * *',
      prompt: 'Always check',
      catchUpWindowMs: 3_600_000,
      respectQuietHours: false,
    })
    const heartbeatJob = CronJobSpecSchema.parse({
      id: 'hb-1',
      kind: 'heartbeat',
      intervalMs: 60_000,
      prompt: 'Heartbeat',
      respectQuietHours: true,
    })
    const atJob = CronJobSpecSchema.parse({
      id: 'at-1',
      kind: 'at',
      at: '2026-06-01T10:00:00.000Z',
      prompt: 'One-shot',
      catchUpWindowMs: 300_000,
      respectQuietHours: true,
    })
    const disabledJob = CronJobSpecSchema.parse({
      id: 'disabled-1',
      kind: 'heartbeat',
      enabled: false,
      intervalMs: 1000,
      prompt: 'Disabled',
    })

    // During midnight-spanning quiet hours (23:05 UTC)
    const midnightEval = await evaluateAllJobs(
      [quietCronJob, ignoreQuietCronJob, heartbeatJob, disabledJob],
      { jobs: {} },
      {
        nowMs: Date.parse('2026-06-01T23:05:00.000Z'),
        nowIso: '2026-06-01T23:05:00.000Z',
        quietHours: { start: '22:00', end: '06:00', timezone: 'UTC' },
      },
    )
    expect(midnightEval.triggersToEmit.map(t => t.meta?.jobId)).toEqual(['cron-always'])

    // Same-day quiet hours (10:05 UTC in 09:00-17:00) suppresses atJob
    const sameDayQuiet = await evaluateAllJobs(
      [atJob],
      { jobs: {} },
      {
        nowMs: Date.parse('2026-06-01T10:01:00.000Z'),
        nowIso: '2026-06-01T10:01:00.000Z',
        quietHours: { start: '09:00', end: '17:00', timezone: 'UTC' },
      },
    )
    expect(sameDayQuiet.triggersToEmit).toHaveLength(0)

    // Coalescing / skipping branches: cron within same hour, heartbeat within interval, at before scheduled time, empty expr
    const coalescedEval = await evaluateAllJobs(
      [quietCronJob, { ...quietCronJob, id: 'empty-expr', expr: '' }, heartbeatJob, atJob],
      {
        jobs: {
          'cron-quiet': { lastTriggeredAt: '2026-06-01T12:00:00.000Z' },
          'hb-1': { lastTriggeredAt: '2026-06-01T12:00:30.000Z' },
        },
      },
      {
        nowMs: Date.parse('2026-06-01T12:00:45.000Z'),
        nowIso: '2026-06-01T12:00:45.000Z',
      },
    )
    expect(coalescedEval.triggersToEmit).toHaveLength(0)
    const beforeAtEval = await evaluateAllJobs(
      [atJob],
      { jobs: {} },
      {
        nowMs: Date.parse('2026-06-01T09:59:00.000Z'),
        nowIso: '2026-06-01T09:59:00.000Z',
      },
    )
    expect(beforeAtEval.triggersToEmit).toHaveLength(0)

    // Outside quiet hours: atJob fires once and completes, then skips
    const atFires = await evaluateAllJobs(
      [atJob],
      { jobs: {} },
      {
        nowMs: Date.parse('2026-06-01T10:01:00.000Z'),
        nowIso: '2026-06-01T10:01:00.000Z',
      },
    )
    expect(atFires.triggersToEmit).toHaveLength(1)
    expect(atFires.nextCursor.jobs['at-1']?.status).toBe('completed')

    const atSecond = await evaluateAllJobs(
      [atJob],
      atFires.nextCursor,
      {
        nowMs: Date.parse('2026-06-01T10:02:00.000Z'),
        nowIso: '2026-06-01T10:02:00.000Z',
      },
    )
    expect(atSecond.triggersToEmit).toHaveLength(0)

    // Expired atJob outside catchUpWindowMs
    const atExpired = await evaluateAllJobs(
      [atJob],
      { jobs: {} },
      {
        nowMs: Date.parse('2026-06-01T11:00:00.000Z'),
        nowIso: '2026-06-01T11:00:00.000Z',
      },
    )
    expect(atExpired.triggersToEmit).toHaveLength(0)
    expect(atExpired.nextCursor.jobs['at-1']?.status).toBe('expired')

    // Probe gating: SILENT, non-empty output, failure/throw
    const probeSilentJob = CronJobSpecSchema.parse({
      id: 'probe-silent',
      kind: 'heartbeat',
      intervalMs: 1000,
      prompt: 'Check',
      probeCommand: 'echo SILENT',
    })
    const probeAlertJob = CronJobSpecSchema.parse({
      id: 'probe-alert',
      kind: 'heartbeat',
      intervalMs: 1000,
      prompt: 'Check',
      probeCommand: 'echo ALERT',
    })
    const probeThrowJob = CronJobSpecSchema.parse({
      id: 'probe-throw',
      kind: 'heartbeat',
      intervalMs: 1000,
      prompt: 'Check',
      probeCommand: 'boom',
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const probeEval = await evaluateAllJobs(
      [probeSilentJob, probeAlertJob, probeThrowJob],
      { jobs: {} },
      {
        nowMs: Date.parse('2026-06-01T12:00:00.000Z'),
        nowIso: '2026-06-01T12:00:00.000Z',
        runProbe: runMockProbe,
      },
    )
    errorSpy.mockRestore()
    expect(probeEval.triggersToEmit).toHaveLength(1)
    expect(probeEval.triggersToEmit[0].text).toContain('[Probe output]\ndisk at 95%')
    expect(probeEval.triggersToEmit[0]?.meta?.probeOutput).toBe('disk at 95%')

    // Live BusServer: scheduleWaitingWakeup, runCronTick, and runCronSourceCli
    const harness = await createLiveBusHarness('famlr-e2e-cron-')
    const expiredDateDirectory = path.join(harness.famlrHome, 'attachments', '2020-01-01')
    fs.mkdirSync(expiredDateDirectory, { recursive: true })
    const oldFile = path.join(expiredDateDirectory, 'expired.txt')
    fs.writeFileSync(oldFile, 'old')

    // No cron source yet -> returns 0
    expect(await runCronTick(harness.client, new Date(), harness.famlrHome)).toBe(0)

    const wakeupJob = await scheduleWaitingWakeup(harness.client, {
      ticketId: 'tkt-wait-1',
      goalId: 'goal-1',
      at: '2026-06-01T12:05:00.000Z',
    })
    expect(wakeupJob.id).toContain('waiting-tkt-wait-1-')

    // upsertCronJobInSource replaces existing job by id
    const baseSource = createDefaultCronSourceRecord()
    const customUpsert = upsertCronJobInSource(baseSource, createWaitingWakeupJob({
      ticketId: 'tkt-wait-1',
      at: '2026-06-01T12:05:00.000Z',
      jobId: wakeupJob.id,
      catchUpWindowMs: 60_000,
      respectQuietHours: false,
    }))
    expect(resolveJobs(customUpsert).filter(job => job.id === wakeupJob.id)).toHaveLength(1)

    // Run tick at 02:00:10 UTC so memory-upkeep fires and prunes expired attachments
    const upkeepNow = new Date('2026-06-02T02:00:10.000Z')
    const emittedCount = await runCronTick(harness.client, upkeepNow, harness.famlrHome)
    expect(emittedCount).toBeGreaterThanOrEqual(1)
    expect(fs.existsSync(oldFile)).toBe(false)

    // Paused policy & disabled cron source suppress runCronTick; options-object call works
    harness.store.policyVersions.save({ ...PolicyConfigSchema.parse({}), paused: true }, 'test')
    expect(await runCronTick(harness.client, upkeepNow, { runProbe: runMockProbe })).toBe(0)
    harness.store.policyVersions.save({ ...PolicyConfigSchema.parse({}), paused: false }, 'test')
    const savedCron = harness.store.sources.get('cron')!
    harness.store.sources.save({ ...savedCron, enabled: false })
    expect(await runCronTick(harness.client, upkeepNow)).toBe(0)
    harness.store.sources.save({ ...savedCron, enabled: true })

    // Invalid cursor fallback + second tick with no changes + upkeep without famlrHome
    await harness.client.setCursor('cron', { jobs: 'corrupt' })
    expect(await runCronTick(harness.client, upkeepNow, harness.famlrHome)).toBeGreaterThanOrEqual(0)
    expect(await runCronTick(harness.client, upkeepNow, harness.famlrHome)).toBe(0)
    expect(await runCronTick(harness.client, new Date('2026-06-03T02:00:10.000Z'))).toBeGreaterThanOrEqual(1)

    // CLI invocation with --socket and with FAMLR_SOCKET env
    const previousHome = process.env.FAMLR_HOME
    const previousSocket = process.env.FAMLR_SOCKET
    process.env.FAMLR_HOME = harness.famlrHome
    process.env.FAMLR_SOCKET = harness.socketPath
    try {
      const cliExitCode = await runCronSourceCli(['--socket', harness.socketPath])
      expect(cliExitCode).toBe(0)
      const cliEnvironmentExitCode = await runCronSourceCli([])
      expect(cliEnvironmentExitCode).toBe(0)
    }
    finally {
      if (previousHome === undefined) {
        delete process.env.FAMLR_HOME
      }
      else {
        process.env.FAMLR_HOME = previousHome
      }
      if (previousSocket === undefined) {
        delete process.env.FAMLR_SOCKET
      }
      else {
        process.env.FAMLR_SOCKET = previousSocket
      }
    }
  })

  it('exercises Telemetry anomaly categories, cooldown deduplication, live BusServer tick, and CLI', async () => {
    // Missing state.db fast-return
    const emptyHome = makeTemporaryDirectory('famlr-e2e-tel-empty-')
    const fastReturn = await runTelemetryTick({ famlrHome: emptyHome })
    expect(fastReturn).toEqual({ inspectedCount: 0, emittedCount: 0, anomaliesToEmit: [] })

    const harness = await createLiveBusHarness('famlr-e2e-tel-')
    const telemetrySource = createDefaultTelemetrySourceRecord()
    expect(telemetrySource.id).toBe('telemetry')
    harness.store.sources.save(telemetrySource)

    const nowMs = Date.now()
    const staleIso = new Date(nowMs - 600_000).toISOString()
    const freshIso = new Date(nowMs - 5000).toISOString()

    // Clean state inspection returns 0 anomalies
    expect(inspectFamlrHealth({ famlrHome: harness.famlrHome, store: harness.store, nowMs })).toEqual([])

    // Fresh source, bad-schedule source, and info-only daemon.log produce 0 anomalies
    harness.store.sources.save({
      id: 'src-fresh',
      title: 'Fresh',
      kind: SourceKind.Interval,
      command: 'echo ok',
      schedule: '60000',
      mode: SourceMode.Auto,
      config: {},
      enabled: true,
      health: { ok: true, lastRunAt: freshIso },
    })
    harness.store.sources.save({
      id: 'src-bad-sched',
      title: 'Bad Schedule',
      kind: SourceKind.Interval,
      command: 'echo ok',
      schedule: 'not-a-number',
      mode: SourceMode.Auto,
      config: {},
      enabled: true,
      health: { ok: true, lastRunAt: staleIso },
    })
    const logsDirectory = path.join(harness.famlrHome, 'logs')
    fs.mkdirSync(logsDirectory, { recursive: true })
    fs.writeFileSync(path.join(logsDirectory, 'daemon.log'), 'INFO clean boot\n', 'utf8')
    expect(inspectFamlrHealth({ famlrHome: harness.famlrHome, store: harness.store, nowMs })).toEqual([])

    // 1. dead_effect
    harness.store.db.prepare(
      'INSERT INTO effects (kind, key, payload, state, attempts, available_at, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('eval', 'k1', '{}', EffectState.Dead, 5, nowMs, 'dead err', nowMs, nowMs)

    // 2. failed_outbox (including null last_error)
    harness.store.db.prepare(
      'INSERT INTO outbox (id, source, ticket_id, channel_key, kind, status, attempts, next_attempt_at, last_error, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('out-fail-1', 'local', null, 'local:c1', 'reply', OutboxStatusValue.Failed, 3, nowMs, null, '{}', staleIso, staleIso)

    // 3. source_error & 4. source_stale (+ disabled source ignored)
    harness.store.sources.save({
      id: 'src-err-stale',
      title: 'Err Stale',
      kind: SourceKind.Interval,
      command: 'echo err',
      schedule: '60000',
      mode: SourceMode.Auto,
      config: {},
      enabled: true,
      health: { ok: false, lastError: 'connection reset', lastRunAt: staleIso },
    })
    harness.store.sources.save({
      id: 'src-disabled',
      title: 'Disabled',
      kind: SourceKind.Interval,
      command: 'echo off',
      schedule: '60000',
      mode: SourceMode.Auto,
      config: {},
      enabled: false,
      health: { ok: false, lastError: 'ignored', lastRunAt: staleIso },
    })

    // 5. stuck_ticket (plus fresh open ticket ignored)
    harness.store.tickets.save({
      id: 'tkt-fresh-1',
      slug: 'tkt-fresh-1',
      title: 'Fresh Ticket',
      scope: 'default',
      origin: { triggerId: 'tr-fresh-1', triggerIds: [] },
      channels: [],
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: freshIso,
      updatedAt: freshIso,
    })
    const veryOldIso = new Date(nowMs - 7_200_000).toISOString()
    harness.store.tickets.save({
      id: 'tkt-stuck-1',
      slug: 'tkt-stuck-1',
      title: 'Stuck Ticket',
      scope: 'default',
      origin: { triggerId: 'tr-stuck-1', triggerIds: [] },
      channels: [],
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: veryOldIso,
      updatedAt: veryOldIso,
    })

    // 6. daemon_log_error
    fs.writeFileSync(
      path.join(logsDirectory, 'daemon.log'),
      'INFO booted\nERROR unhandled rejection\n[error] socket dropped\n',
      'utf8',
    )

    const inspected = inspectFamlrHealth({
      famlrHome: harness.famlrHome,
      store: harness.store,
      nowMs,
      workerTimeoutMs: 1_800_000,
    })
    const categories = inspected.map(item => item.category)
    expect(categories).toContain('dead_effect')
    expect(categories).toContain('failed_outbox')
    expect(categories).toContain('source_error')
    expect(categories).toContain('source_stale')
    expect(categories).toContain('stuck_ticket')
    expect(categories).toContain('daemon_log_error')

    // Default options coverage for inspectFamlrHealth and filterAnomaliesByCooldown
    expect(inspectFamlrHealth({ famlrHome: harness.famlrHome, store: harness.store })).toHaveLength(6)
    expect(filterAnomaliesByCooldown(inspected, { lastEmittedAt: {} }).anomaliesToEmit).toHaveLength(6)

    // Cooldown unit check: emits first, deduplicates within cooldown, re-emits after cooldown
    const firstFilter = filterAnomaliesByCooldown(inspected, { lastEmittedAt: {} }, { nowMs, cooldownMs: 60_000 })
    expect(firstFilter.anomaliesToEmit).toHaveLength(6)
    expect(firstFilter.isCursorChanged).toBe(true)

    const secondFilter = filterAnomaliesByCooldown(inspected, firstFilter.nextCursor, { nowMs: nowMs + 10_000, cooldownMs: 60_000 })
    expect(secondFilter.anomaliesToEmit).toHaveLength(0)
    expect(secondFilter.isCursorChanged).toBe(false)

    const thirdFilter = filterAnomaliesByCooldown(inspected, firstFilter.nextCursor, { nowMs: nowMs + 61_000, cooldownMs: 60_000 })
    expect(thirdFilter.anomaliesToEmit).toHaveLength(6)
    expect(thirdFilter.isCursorChanged).toBe(true)

    // Live BusServer runTelemetryTick: submits trigger and persists cursor
    const tick1 = await runTelemetryTick({
      famlrHome: harness.famlrHome,
      socketPath: harness.socketPath,
      nowMs,
      cooldownMs: 60_000,
    })
    expect(tick1.inspectedCount).toBe(6)
    expect(tick1.emittedCount).toBe(6)

    const storedTrigger = harness.store.triggers.get(`telemetry-${nowMs}`)
    expect(storedTrigger).toBeDefined()
    expect(storedTrigger?.text).toContain('[Telemetry Watchdog] Detected 6 operational anomaly(ies):')

    const savedCursor = await harness.client.getCursor('telemetry')
    expect(savedCursor).toBeDefined()

    // Second tick within cooldown emits 0
    const tick2 = await runTelemetryTick({
      famlrHome: harness.famlrHome,
      socketPath: harness.socketPath,
      nowMs: nowMs + 1000,
      cooldownMs: 60_000,
    })
    expect(tick2.inspectedCount).toBe(6)
    expect(tick2.emittedCount).toBe(0)

    // CLI invocation with --home= / --socket= and space-separated flags
    const cliChunks: string[] = []
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      cliChunks.push(typeof chunk === 'string' ? chunk : chunk.toString())
      return true
    })
    try {
      const exitCode = await runTelemetrySourceCli([
        `--home=${harness.famlrHome}`,
        `--socket=${harness.socketPath}`,
      ])
      expect(exitCode).toBe(0)
      const exitCodeSpace = await runTelemetrySourceCli([
        '--home',
        harness.famlrHome,
        '--socket',
        harness.socketPath,
      ])
      expect(exitCodeSpace).toBe(0)
      const previousHome = process.env.FAMLR_HOME
      const previousSocket = process.env.FAMLR_SOCKET
      process.env.FAMLR_HOME = harness.famlrHome
      process.env.FAMLR_SOCKET = harness.socketPath
      try {
        expect(await runTelemetrySourceCli([])).toBe(0)
      }
      finally {
        if (previousHome === undefined) {
          delete process.env.FAMLR_HOME
        }
        else {
          process.env.FAMLR_HOME = previousHome
        }
        if (previousSocket === undefined) {
          delete process.env.FAMLR_SOCKET
        }
        else {
          process.env.FAMLR_SOCKET = previousSocket
        }
      }
      const parsed = JSON.parse(cliChunks[0]) as { inspectedCount: number }
      expect(parsed.inspectedCount).toBe(6)
    }
    finally {
      stdoutSpy.mockRestore()
    }
  })
})
