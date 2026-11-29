import type { ChildProcess } from 'node:child_process'
import type { DriverKind } from '../../src/agent/driver.ts'
import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  ExecCommandFunction,
  PaneInfo,
  PaneMetadata,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import type {
  ActorReference,
  Candidate,
  Mandate,
  Ticket,
  Trigger,
} from '../../src/core/index.ts'
import type { FamlrPlugin } from '../../src/plugins/types.ts'
import type { PolicyConfig, SourceRecord, SqliteStore } from '../../src/store/index.ts'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBuiltinDrivers } from '../../src/agent/driver.ts'
import { SessionManager } from '../../src/agent/session/index.ts'
import { HerdrHost, TmuxHost } from '../../src/agent/terminal-host.ts'
import { BusClient, BusError } from '../../src/bus/client.ts'
import { BusServer } from '../../src/bus/server.ts'
import { FamlrConfigSchema } from '../../src/config/index.ts'
import {
  DomainError,
  Engine,
  evaluateGate,
  revalidateMandate,
} from '../../src/core/index.ts'
import { loadOrCreateBusAuthTokens } from '../../src/daemon/auth-tokens.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import {
  acquireLockFile,
  createEffectsQueue,
  createEngineProxy,
  createTerminalHostForConfig,
  ensureGoalWikiFile,
  ignoreErrors,
  logDomainEvent,
  releaseLockFile,
  resolveDefaultBinaries,
  resolveDefaultBlockedAlertChannel,
} from '../../src/daemon/helpers.ts'
import { formatReportNotice, noticeFromDomainEvent } from '../../src/daemon/notices.ts'
import { createBuiltinPlugins, loadPlugins, PluginRegistry } from '../../src/plugins/index.ts'
import {
  isProcessAlive,
  pruneExpiredAttachments,
  resolveExecutable,
  sleep,
} from '../../src/shared/runtime.ts'
import {
  DurableOutbox,
  EffectsQueue,
  openSqliteStore,
  PolicyConfigSchema,
} from '../../src/store/index.ts'
import { killProcessGroup, logSourceLifecycle, parseIntervalMs } from '../../src/supervisor/schedule.ts'
import { SourceSupervisor } from '../../src/supervisor/supervisor.ts'

const temporaryDirectories: string[] = []
const openStores: SqliteStore[] = []
const activeDaemons: FamlrDaemon[] = []
const activeServers: BusServer[] = []
const activeSupervisors: SourceSupervisor[] = []

function makeTemporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

function makeStore(directory: string): SqliteStore {
  const store = openSqliteStore(path.join(directory, 'state.db'))
  openStores.push(store)
  return store
}

function makePolicy(overrides: Partial<PolicyConfig> = {}): PolicyConfig {
  return PolicyConfigSchema.parse({
    defaultMainDriver: 'claude',
    defaultExecutorDriver: 'claude',
    ...overrides,
  })
}

function makeSource(overrides: Partial<SourceRecord> & { id: string }): SourceRecord {
  return {
    title: overrides.id,
    kind: 'interval',
    command: 'true',
    mode: 'auto',
    config: {},
    enabled: true,
    ...overrides,
  }
}

function makeTrigger(overrides: Partial<Trigger> & { id: string }): Trigger {
  return {
    source: 'feishu',
    threads: [{ source: 'feishu', id: 'chat-1' }],
    actor: { source: 'feishu', id: 'user-1', name: 'User 1' },
    isOwner: false,
    strength: 'explicit',
    addressed: 'direct',
    human: true,
    at: '2026-01-01T12:00:00.000Z',
    text: 'hello famlr',
    channel: { source: 'feishu', thread: { source: 'feishu', id: 'chat-1' } },
    meta: {},
    ...overrides,
  }
}

function isTestOwner(actor: ActorReference): boolean {
  return actor.id === 'owner-1'
}

class GapTerminalHost implements TerminalHost {
  private seq = 0
  panes = new Map<string, PaneInfo>()
  submittedPrompts: Array<{ agentName: string, text: string }> = []
  closedPanes: string[] = []
  throwOnSubmit = false
  omitGetAgentInfo = false

  async ensureSession(): Promise<void> {}

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    const existing = this.panes.get(spec.agentName)
    if (existing && existing.state !== 'missing') {
      return existing
    }
    this.seq += 1
    const pane: PaneInfo = {
      paneId: `w1:p${this.seq}`,
      agentName: spec.agentName,
      state: 'idle',
      cwd: spec.cwd,
      kind: spec.kind,
      sessionId: `sess-${this.seq}`,
    }
    this.panes.set(spec.agentName, pane)
    return pane
  }

  async getAgentState(agentName: string): Promise<AgentPaneState> {
    return this.panes.get(agentName)?.state ?? 'missing'
  }

  async getAgentInfo(agentName: string): Promise<PaneInfo | undefined> {
    if (this.omitGetAgentInfo) {
      return undefined
    }
    return this.panes.get(agentName)
  }

  async submitPrompt(agentName: string, text: string): Promise<void> {
    if (this.throwOnSubmit) {
      throw new Error('submitPrompt boom')
    }
    this.submittedPrompts.push({ agentName, text })
    const pane = this.panes.get(agentName)
    if (pane) {
      pane.state = 'working'
    }
  }

  async sendKeys(): Promise<void> {}

  async readOutput(): Promise<string> {
    return ''
  }

  async reportMetadata(_paneId: string, _meta: PaneMetadata): Promise<void> {}

  async closePane(paneId: string): Promise<void> {
    this.closedPanes.push(paneId)
    for (const [name, pane] of this.panes) {
      if (pane.paneId === paneId) {
        this.panes.delete(name)
      }
    }
  }

  attachCommand(agentName: string): string[] {
    return ['herdr', 'attach', agentName]
  }
}

async function rawHttpRequest(options: {
  socketPath: string
  method: string
  path: string
  body?: string
  headers?: Record<string, string>
}): Promise<{ statusCode: number, body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const requestHeaders: Record<string, string | number> = { ...options.headers }
    if (options.body !== undefined) {
      requestHeaders['content-type'] = 'application/json'
      requestHeaders['content-length'] = Buffer.byteLength(options.body)
    }
    const request = http.request(
      {
        socketPath: options.socketPath,
        method: options.method,
        path: options.path,
        headers: requestHeaders,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
        })
        response.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          resolve({
            statusCode: response.statusCode ?? 0,
            body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>),
          })
        })
      },
    )
    request.on('error', reject)
    if (options.body !== undefined) {
      request.write(options.body)
    }
    request.end()
  })
}

async function stopActiveDaemons(): Promise<void> {
  while (activeDaemons.length > 0) {
    const daemon = activeDaemons.pop()
    if (daemon) {
      await ignoreErrors(daemon.stop())
    }
  }
}

async function stopActiveSupervisors(): Promise<void> {
  while (activeSupervisors.length > 0) {
    const supervisor = activeSupervisors.pop()
    if (supervisor) {
      await ignoreErrors(supervisor.stop())
    }
  }
}

async function closeActiveServers(): Promise<void> {
  while (activeServers.length > 0) {
    const server = activeServers.pop()
    if (server) {
      await ignoreErrors(server.close())
    }
  }
}

afterEach(async () => {
  await stopActiveDaemons()
  await stopActiveSupervisors()
  await closeActiveServers()
  while (openStores.length > 0) {
    const store = openStores.pop()
    try {
      store?.close()
    }
    catch {
      // ignore already closed
    }
  }
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop()
    if (directory !== undefined) {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }
})

describe('supervisor and schedule gaps', () => {
  it('covers parseIntervalMs units, killProcessGroup edge cases, and logSourceLifecycle when stream ended', async () => {
    expect(parseIntervalMs(undefined, {})).toBe(60_000)
    expect(parseIntervalMs('', {})).toBe(60_000)
    expect(parseIntervalMs('not-an-interval', {})).toBe(60_000)
    expect(parseIntervalMs('2h', {})).toBe(7_200_000)
    expect(parseIntervalMs('5m', {})).toBe(300_000)
    expect(parseIntervalMs('3s', {})).toBe(3000)
    expect(parseIntervalMs('25', {})).toBe(25)
    expect(parseIntervalMs('10s', { intervalMs: 123 })).toBe(123)

    const fakeNoPid = new EventTarget() as unknown as ChildProcess
    killProcessGroup(fakeNoPid, 'SIGTERM')

    const fakeDeadChild = new EventTarget() as unknown as ChildProcess
    Object.defineProperties(fakeDeadChild, {
      pid: { value: 999_999_999 },
      kill: {
        value: () => {
          throw new Error('already gone')
        },
      },
    })
    killProcessGroup(fakeDeadChild, 'SIGTERM')

    const directory = makeTemporaryDirectory('famlr-sup-log-')
    const logPath = path.join(directory, 'test.log')
    const logStream = fs.createWriteStream(logPath, { flags: 'a' })
    await new Promise<void>(resolve => logStream.end(() => resolve()))
    logSourceLifecycle(
      {
        record: makeSource({ id: 'src-ended' }),
        signature: 'sig',
        consecutiveFailures: 0,
        logStream,
        stopping: false,
      },
      'source.test',
      { ok: true },
    )
    expect(logStream.writableEnded).toBe(true)
  })

  it('covers SourceSupervisor daemon backoff, restart, signature diffing, SIGKILL escalation, cron error, and interval timeout', async () => {
    const directory = makeTemporaryDirectory('famlr-sup-e2e-')
    const store = makeStore(directory)

    store.sources.save(makeSource({
      id: 'daemon-fail',
      kind: 'daemon',
      command: 'echo "daemon stderr" >&2; echo "daemon stdout"; exit 1',
    }))
    store.sources.save(makeSource({
      id: 'cron-bad',
      kind: 'cron',
      schedule: 'invalid-cron-expr',
      command: 'true',
    }))
    store.sources.save(makeSource({
      id: 'cron-ok',
      kind: 'cron',
      schedule: '* * * * *',
      command: 'true',
    }))
    store.sources.save(makeSource({
      id: 'interval-timeout',
      kind: 'interval',
      schedule: '50ms',
      command: 'trap "" TERM; sleep 5',
      config: { timeoutMs: 30 },
    }))
    store.sources.save(makeSource({
      id: 'interval-fail',
      kind: 'interval',
      schedule: '50ms',
      command: 'exit 2',
    }))

    const supervisor = new SourceSupervisor({
      store,
      famlrHome: directory,
      socketPath: path.join(directory, 'famlr.sock'),
      busToken: 'test-bus-token',
      baseBackoffMs: 25,
      maxBackoffMs: 100,
      stopTimeoutMs: 40,
      defaultTimeoutMs: 500,
    })
    activeSupervisors.push(supervisor)

    supervisor.sync()
    supervisor.start()
    supervisor.start()

    await vi.waitFor(() => {
      const daemonHealth = store.sources.get('daemon-fail')?.health
      const cronBadHealth = store.sources.get('cron-bad')?.health
      expect(daemonHealth?.status).toBe('failing')
      expect((daemonHealth?.consecutiveFailures ?? 0) >= 1).toBe(true)
      expect(cronBadHealth?.status).toBe('failing')
    }, { timeout: 5000 })

    await vi.waitFor(() => {
      const timeoutHealth = store.sources.get('interval-timeout')?.health
      const failHealth = store.sources.get('interval-fail')?.health
      expect(timeoutHealth?.error).toContain('timed out')
      expect(failHealth?.error).toContain('failed')
    }, { timeout: 5000 })

    store.sources.save(makeSource({
      id: 'daemon-fail',
      kind: 'daemon',
      command: 'trap "" TERM; sleep 5',
    }))
    supervisor.sync()

    await sleep(20)
    store.sources.save(makeSource({
      id: 'daemon-fail',
      kind: 'daemon',
      command: 'echo "restarted"; sleep 5',
    }))
    supervisor.sync()

    await sleep(120)
    store.sources.delete('interval-fail')
    await supervisor.stop()
  })
})

function buildBusTestEngine(store: SqliteStore, outbox: DurableOutbox, policy: PolicyConfig): Engine {
  return new Engine({
    repo: store,
    policy: {
      isPaused: () => false,
      policyRevision: () => store.policyVersions.revision(),
      isOwner: isTestOwner,
      canControlTicket: (actor, ticket) => actor.id === 'owner-1' || ticket?.origin.triggerId === actor.id,
      resolveScope: () => ({ listened: true, observed: false, row: 'default' }),
      gate: (trigger, context) => {
        const current = store.policyVersions.current()?.value ?? policy
        const sources = new Map(store.sources.list().map(source => [source.id, source]))
        return evaluateGate({
          policy: current,
          sources,
          isOwner: isTestOwner,
          trigger,
          context,
        })
      },
      admitsInferred: () => true,
      revalidate: () => ({ ok: true }),
      sourceMode: source => store.sources.get(source)?.mode ?? 'auto',
      maxConcurrentExecutors: () => 2,
    },
    assessor: { enqueue: () => {}, cancel: () => {} },
    executor: { startTicket: () => {}, deliverInputs: () => {}, stopTicket: () => {}, resumeTicket: () => {} },
    outbox,
    config: { evalWindowMs: 0, evalTimeoutMs: 5000 },
  })
}

async function exerciseBusAuthAndHttpErrors(socketPath: string): Promise<void> {
  const noAuth = await rawHttpRequest({ socketPath, method: 'GET', path: '/v1/sources/feishu/cursor' })
  expect(noAuth.statusCode).toBe(401)

  const shortToken = await rawHttpRequest({
    socketPath,
    method: 'GET',
    path: '/v1/sources/feishu/cursor',
    headers: { authorization: 'Bearer short' },
  })
  expect(shortToken.statusCode).toBe(401)

  const wrongToken = await rawHttpRequest({
    socketPath,
    method: 'GET',
    path: '/v1/sources/feishu/cursor',
    headers: { authorization: 'Bearer wrong-secret-token-1234' },
  })
  expect(wrongToken.statusCode).toBe(401)

  const execForbiddenRoute = await rawHttpRequest({
    socketPath,
    method: 'GET',
    path: '/v1/sources/feishu/cursor',
    headers: { authorization: 'Bearer exec-secret-token-5678' },
  })
  expect(execForbiddenRoute.statusCode).toBe(403)

  const execForbiddenRpc = await rawHttpRequest({
    socketPath,
    method: 'POST',
    path: '/v1/rpc',
    body: JSON.stringify({ method: 'query', target: 'sources' }),
    headers: { authorization: 'Bearer exec-secret-token-5678' },
  })
  expect(execForbiddenRpc.statusCode).toBe(403)

  const execForbiddenUnsub = await rawHttpRequest({
    socketPath,
    method: 'POST',
    path: '/v1/rpc',
    body: JSON.stringify({ method: 'subscription', action: 'unsubscribe', threadKey: 't1' }),
    headers: { authorization: 'Bearer exec-secret-token-5678' },
  })
  expect(execForbiddenUnsub.statusCode).toBe(403)

  const badJson = await rawHttpRequest({
    socketPath,
    method: 'POST',
    path: '/v1/triggers',
    body: '{bad-json',
    headers: { authorization: 'Bearer admin-secret-token-1234' },
  })
  expect(badJson.statusCode).toBe(400)
  expect((badJson.body.error as { code: string }).code).toBe('invalidJson')

  const emptyBody = await rawHttpRequest({
    socketPath,
    method: 'POST',
    path: '/v1/triggers',
    body: '',
    headers: { authorization: 'Bearer admin-secret-token-1234' },
  })
  expect(emptyBody.statusCode).toBe(400)

  const unknownRoute = await rawHttpRequest({
    socketPath,
    method: 'GET',
    path: '/v1/does-not-exist',
    headers: { authorization: 'Bearer admin-secret-token-1234' },
  })
  expect(unknownRoute.statusCode).toBe(404)

  const unknownCursor = await rawHttpRequest({
    socketPath,
    method: 'GET',
    path: '/v1/sources/missing/cursor',
    headers: { authorization: 'Bearer admin-secret-token-1234' },
  })
  expect(unknownCursor.statusCode).toBe(404)

  const cursorDeleteResponse = await rawHttpRequest({
    socketPath,
    method: 'DELETE',
    path: '/v1/sources/feishu/cursor',
    headers: { authorization: 'Bearer admin-secret-token-1234' },
  })
  expect(cursorDeleteResponse.statusCode).toBe(404)

  const unknownOutbox = await rawHttpRequest({
    socketPath,
    method: 'POST',
    path: '/v1/outbox/missing-outbox/settle',
    body: JSON.stringify({ status: 'sent', at: '2026-01-01T00:00:00.000Z' }),
    headers: { authorization: 'Bearer admin-secret-token-1234' },
  })
  expect(unknownOutbox.statusCode).toBe(404)
}

describe('bus server and rpc handlers gaps', () => {
  it('covers auth edge cases, HTTP error paths, trigger shouldReact branches, and all RPC targets', async () => {
    const directory = makeTemporaryDirectory('famlr-bus-e2e-')
    const store = makeStore(directory)
    const outbox = new DurableOutbox(store)
    const policy = makePolicy({
      ownerOpenId: 'owner-1',
      sourceCrudApproval: 'require_approval',
    })
    store.policyVersions.save(policy, 'test')
    store.sources.save(makeSource({ id: 'feishu', mode: 'auto', config: {} }))
    store.sources.save(makeSource({ id: 'cron', mode: 'observe', config: {} }))
    store.sources.save(makeSource({ id: 'local', mode: 'auto', config: {} }))

    const engine = buildBusTestEngine(store, outbox, policy)
    const socketPath = path.join(directory, 'bus.sock')
    fs.writeFileSync(socketPath, 'stale', 'utf8')

    const server = new BusServer({
      store,
      outbox,
      engine,
      unlinkStaleSocket: true,
      authTokens: {
        admin: 'admin-secret-token-1234',
        executor: 'exec-secret-token-5678',
      },
      validateRouteDriver: (driver) => {
        if (driver === 'invalid-driver') {
          return 'Unsupported driver: invalid-driver'
        }
      },
      ensureGoalWikiFile: (goal) => {
        ensureGoalWikiFile(path.join(directory, 'wiki'), goal)
      },
    })
    activeServers.push(server)

    await server.close()
    await server.listen(socketPath)
    await exerciseBusAuthAndHttpErrors(socketPath)

    const adminClient = new BusClient(socketPath, { token: 'admin-secret-token-1234' })
    const execClient = new BusClient(socketPath, { token: 'exec-secret-token-5678' })

    const observeResult = await adminClient.submitTriggers([
      {
        id: 'trig-obs',
        source: 'cron',
        threads: [{ source: 'cron', id: 'cron-1' }],
        actor: { source: 'cron', id: 'cron' },
        strength: 'explicit',
        text: 'cron tick',
        mode: 'observe',
        meta: {},
      },
      {
        id: 'trig-local-nonowner',
        source: 'local',
        threads: [{ source: 'local', id: 'loc-1' }],
        actor: { source: 'local', id: 'owner-1' },
        isOwner: true,
        strength: 'explicit',
        text: 'local msg',
        meta: {},
      },
    ])
    expect(observeResult.results).toHaveLength(2)

    await expect(adminClient.rpc({
      method: 'route',
      triggerId: 'missing-trig',
      outcome: { kind: 'ignore' },
    })).rejects.toBeInstanceOf(BusError)

    await expect(adminClient.rpc({ method: 'route', triggerId: 'trig-local-nonowner' })).rejects.toBeInstanceOf(BusError)

    await expect(adminClient.rpc({
      method: 'route',
      triggerId: 'trig-local-nonowner',
      outcome: { kind: 'accept', title: 'T', scope: 'default', driver: 'invalid-driver' },
    })).rejects.toBeInstanceOf(BusError)

    const accepted = await adminClient.rpc<{ ticketId?: string }>({
      method: 'route',
      triggerId: 'trig-local-nonowner',
      outcome: {
        kind: 'accept',
        title: 'Local Task',
        scope: 'default',
        reasons: [{ code: 'explicit_request', message: 'normalized detail' }],
      },
    })
    const ticketId = accepted.ticketId!

    const followupResult = await adminClient.submitTriggers([{
      id: 'trig-local-followup',
      source: 'local',
      threads: [{ source: 'local', id: 'loc-1' }],
      actor: { source: 'local', id: 'owner-1' },
      isOwner: true,
      strength: 'explicit',
      text: 'followup',
      meta: {},
    }])
    expect(followupResult.results[0]?.shouldReact).toBe(true)

    await execClient.rpc({
      method: 'subscription',
      action: 'followForContext',
      ticketId,
      thread: { source: 'feishu', id: 'ctx-thread' },
    })
    const hookResult = await execClient.rpc<{ handled: boolean }>({
      method: 'hookEvent',
      event: { agentName: 'famlr-main', event: 'stop' },
    })
    expect(hookResult.handled).toBe(false)

    const statusResult = await adminClient.rpc<{ status: string }>({ method: 'daemonStatus' })
    expect(statusResult.status).toBe('ok')

    await expect(adminClient.rpc({ method: 'subscription', action: 'followForContext', ticketId })).rejects.toBeInstanceOf(BusError)
    await expect(adminClient.rpc({ method: 'subscription', action: 'handback', ticketId })).rejects.toBeInstanceOf(BusError)
    await adminClient.rpc({
      method: 'subscription',
      action: 'markUnrelated',
      ticketId,
      threadKey: 'feishu:ctx-thread',
      reason: 'not relevant',
    })
    await adminClient.submitTriggers([{
      id: 'trig-handback',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'hb-1' }],
      actor: { source: 'feishu', id: 'owner-1' },
      strength: 'explicit',
      text: 'hb',
      meta: {},
    }])
    await adminClient.rpc({ method: 'route', triggerId: 'trig-handback', attachTicketId: ticketId })
    const handbackResult = await adminClient.rpc<{ handedBack: boolean }>({
      method: 'subscription',
      action: 'handback',
      ticketId,
      triggerId: 'trig-handback',
      reason: 'wrong ticket',
    })
    expect(handbackResult.handedBack).toBe(true)

    await expect(adminClient.rpc({ method: 'query', target: 'ticket', id: 'non-existent' })).rejects.toBeInstanceOf(BusError)
    const foundTicket = await adminClient.rpc<{ id: string }>({ method: 'query', target: 'ticket', id: ticketId })
    expect(foundTicket.id).toBe(ticketId)
    expect(await adminClient.rpc({ method: 'query', target: 'versions' })).toHaveProperty('policy')
    expect(await adminClient.rpc({ method: 'query', target: 'trace', id: ticketId })).toHaveProperty('traces')
    expect(await adminClient.rpc({ method: 'query', target: 'pluginPanels' })).toEqual({ panels: [] })
    expect(await adminClient.rpc({ method: 'query', target: 'tickets' })).toHaveProperty('items')
    expect(await adminClient.rpc({ method: 'query', target: 'sources' })).toHaveProperty('items')
    expect(await adminClient.rpc({ method: 'query', target: 'policy' })).not.toBeNull()
    expect(await adminClient.rpc({ method: 'query', target: 'decisions' })).toHaveProperty('items')
    expect(await adminClient.rpc({ method: 'query', target: 'threads' })).toHaveProperty('items')
    expect(await adminClient.rpc({ method: 'query', target: 'outbox' })).toHaveProperty('items')

    await expect(adminClient.rpc({ method: 'configure', target: 'policy' })).rejects.toBeInstanceOf(BusError)
    await expect(adminClient.rpc({ method: 'configure', target: 'source' })).rejects.toBeInstanceOf(BusError)

    const needCreateApproval = await adminClient.rpc<{ approvalRequired: boolean }>({
      method: 'configure',
      target: 'source',
      actor: 'agent:main',
      source: makeSource({ id: 'custom-ext' }),
    })
    expect(needCreateApproval.approvalRequired).toBe(true)

    const approvedCreate = await adminClient.rpc<{ ok: boolean }>({
      method: 'configure',
      target: 'source',
      actor: 'cli:owner',
      source: makeSource({ id: 'custom-ext' }),
    })
    expect(approvedCreate.ok).toBe(true)

    const needDeleteApproval = await adminClient.rpc<{ approvalRequired: boolean }>({
      method: 'configure',
      target: 'deleteSource',
      actor: 'agent:main',
      id: 'custom-ext',
    })
    expect(needDeleteApproval.approvalRequired).toBe(true)

    const deletedMissing = await adminClient.rpc<{ deleted: boolean }>({
      method: 'configure',
      target: 'deleteSource',
      approved: true,
      id: 'never-existed',
    })
    expect(deletedMissing.deleted).toBe(false)

    await expect(adminClient.rpc({
      method: 'policyAction',
      action: 'stopTicket',
      ticketId,
      actor: { source: 'feishu', id: '' },
    })).rejects.toBeInstanceOf(BusError)

    await expect(adminClient.rpc({
      method: 'policyAction',
      action: 'stopTicket',
      ticketId,
      actor: { source: 'feishu', id: 'unauthorized-user' },
    })).rejects.toBeInstanceOf(BusError)

    await expect(adminClient.rpc({ method: 'policyAction', action: 'note', ticketId })).rejects.toBeInstanceOf(BusError)
    await adminClient.rpc({ method: 'policyAction', action: 'note', ticketId, text: 'owner note' })
    await adminClient.rpc({ method: 'policyAction', action: 'requestStatus', ticketId })
    await adminClient.rpc({ method: 'policyAction', action: 'reevaluate', triggerId: 'trig-obs' })

    await expect(adminClient.rpc({ method: 'goals', action: 'create' })).rejects.toBeInstanceOf(BusError)
    const createdGoal = await adminClient.rpc<{ id: string, slug: string }>({
      method: 'goals',
      action: 'create',
      title: 'My Test Goal!',
    })
    expect(createdGoal.slug).toBe('my-test-goal')

    await expect(adminClient.rpc({
      method: 'goals',
      action: 'create',
      slug: 'my-test-goal',
    })).rejects.toBeInstanceOf(BusError)

    await expect(adminClient.rpc({ method: 'goals', action: 'get', id: 'missing-goal' })).rejects.toBeInstanceOf(BusError)
    expect(await adminClient.rpc({ method: 'goals', action: 'get', slug: 'my-test-goal' })).toHaveProperty('id', createdGoal.id)
    expect(await adminClient.rpc({ method: 'goals', action: 'list', status: 'active' })).toHaveProperty('items')

    await expect(adminClient.rpc({ method: 'goals', action: 'updateStatus', id: createdGoal.id })).rejects.toBeInstanceOf(BusError)
    await expect(adminClient.rpc({ method: 'goals', action: 'updateStatus', id: 'missing-goal', status: 'paused' })).rejects.toBeInstanceOf(BusError)

    store.sources.save(makeSource({ id: 'goal-src', config: { goalId: createdGoal.id } }))
    await adminClient.submitTriggers([{
      id: 'trig-goal',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'goal-t1' }],
      actor: { source: 'feishu', id: 'owner-1' },
      addressed: 'direct',
      strength: 'explicit',
      text: 'goal ticket',
      meta: { goalId: createdGoal.id },
    }])
    const goalAccept = await adminClient.rpc<{ ticketId?: string }>({
      method: 'route',
      triggerId: 'trig-goal',
      outcome: { kind: 'accept', title: 'Goal Ticket', scope: 'default' },
    })
    expect(goalAccept.ticketId).toBeDefined()

    await adminClient.rpc({
      method: 'goals',
      action: 'updateStatus',
      id: createdGoal.id,
      status: 'active',
    })
    const pausedGoal = await adminClient.rpc<{ disabledSources: string[], stoppedTicketIds: string[] }>({
      method: 'goals',
      action: 'updateStatus',
      id: createdGoal.id,
      status: 'paused',
    })
    expect(pausedGoal.disabledSources).toContain('goal-src')
    expect(pausedGoal.stoppedTicketIds).toHaveLength(1)
  })
})

function buildSessionEngine(store: SqliteStore, outbox: DurableOutbox): Engine {
  return new Engine({
    repo: store,
    policy: {
      isPaused: () => false,
      policyRevision: () => 1,
      isOwner: isTestOwner,
      canControlTicket: () => true,
      resolveScope: () => ({ listened: true, observed: false }),
      gate: () => ({ allow: true, mode: 'auto', strength: 'explicit', basis: 'owner', scope: 'default' }),
      admitsInferred: () => true,
      revalidate: () => ({ ok: true }),
      sourceMode: () => 'auto',
      maxConcurrentExecutors: () => 2,
    },
    assessor: { enqueue: () => {}, cancel: () => {} },
    executor: { startTicket: () => {}, deliverInputs: () => {}, stopTicket: () => {}, resumeTicket: () => {} },
    outbox,
    config: { evalWindowMs: 0, evalTimeoutMs: 5000 },
  })
}

function createHerdrTrustMock(state: {
  getTrustAccepted: () => boolean
  setTrustAccepted: (isAccepted: boolean) => void
  incrementListCalls: () => number
}): ExecCommandFunction {
  const handleWorkspaceList = (): { stdout: string, stderr: string, exitCode: number } => {
    const count = state.incrementListCalls()
    if (count === 1) {
      return { stdout: '', stderr: 'server_not_running', exitCode: 1 }
    }
    if (count === 2) {
      return { stdout: JSON.stringify({ workspaces: [] }), stderr: '', exitCode: 0 }
    }
    return { stdout: JSON.stringify({ workspaces: [{ workspace_id: 'ws-1', label: 'famlr' }] }), stderr: '', exitCode: 0 }
  }

  const handleAgentGet = (agentName: string): { stdout: string, stderr: string, exitCode: number } => {
    if (!state.getTrustAccepted()) {
      return { stdout: '', stderr: 'not found', exitCode: 1 }
    }
    return {
      stdout: JSON.stringify({
        result: {
          agent: {
            pane_id: 'p-tab-1',
            name: agentName,
            agent_status: 'idle',
            agent_session: { value: 'sess-trust-1' },
          },
        },
      }),
      stderr: '',
      exitCode: 0,
    }
  }

  const staticResponses: Record<string, { stdout: string, stderr: string, exitCode: number }> = {
    'workspace:create': {
      stdout: JSON.stringify({ result: { workspace: { workspace_id: 'ws-1' }, root_pane: { pane_id: 'p-root' } } }),
      stderr: '',
      exitCode: 0,
    },
    'tab:create': {
      stdout: JSON.stringify({ result: { root_pane: { pane_id: 'p-tab-1' } } }),
      stderr: '',
      exitCode: 0,
    },
    'agent:start': { stdout: '', stderr: 'agent_not_ready', exitCode: 1 },
    'agent:read': {
      stdout: JSON.stringify({ output: 'Quick safety check: Do you trust this folder?' }),
      stderr: '',
      exitCode: 0,
    },
  }

  return async (_command, arguments_) => {
    const [group, action, target] = arguments_.slice(2)
    const commandKey = `${group ?? ''}:${action ?? ''}`
    if (commandKey === 'workspace:list') {
      return handleWorkspaceList()
    }
    if (commandKey === 'agent:get') {
      return handleAgentGet(target ?? '')
    }
    if (commandKey === 'agent:send-keys') {
      if (arguments_.includes('Enter')) {
        state.setTrustAccepted(true)
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    }
    return staticResponses[commandKey] ?? { stdout: '{}', stderr: '', exitCode: 0 }
  }
}

const HERDR_SPLIT_RESPONSES: Record<string, { stdout: string, stderr: string, exitCode: number }> = {
  'agent:get': { stdout: '{invalid-json', stderr: '', exitCode: 0 },
  'workspace:list': { stdout: '[]', stderr: '', exitCode: 0 },
  'workspace:create': { stdout: '{}', stderr: '', exitCode: 0 },
  'pane:split': { stdout: JSON.stringify({ pane: { pane_id: 'p-split-1' } }), stderr: '', exitCode: 0 },
  'agent:start': { stdout: '', stderr: 'fatal start error', exitCode: 1 },
  'agent:read': { stdout: 'raw text output', stderr: '', exitCode: 0 },
}

const herdrSplitExec: ExecCommandFunction = async (_command, arguments_) => {
  const [group, action] = arguments_.slice(2)
  return HERDR_SPLIT_RESPONSES[`${group ?? ''}:${action ?? ''}`] ?? { stdout: '', stderr: '', exitCode: 0 }
}

describe('agent session, pane lifecycle, delivery queue, and herdr host gaps', () => {
  it('covers SessionManager, PaneLifecycle, and DeliveryQueue edge cases', async () => {
    const directory = makeTemporaryDirectory('famlr-sess-e2e-')
    const store = makeStore(directory)
    const outbox = new DurableOutbox(store)
    const effects = new EffectsQueue(store)
    const host = new GapTerminalHost()
    let policy = makePolicy({ maxWorkers: 1, defaultMainDriver: 'claude', defaultMainModel: 'sonnet' })

    const engine = buildSessionEngine(store, outbox)
    const manager = new SessionManager({
      engine: createEngineProxy(() => engine),
      store,
      effects,
      outbox,
      host,
      drivers: createBuiltinDrivers(),
      wikiDir: path.join(directory, 'wiki'),
      runtimeDir: path.join(directory, 'runtime'),
      socketPath: path.join(directory, 'famlr.sock'),
      defaultCwd: directory,
      getPolicy: () => policy,
      detectInstalledDrivers: () => new Set<DriverKind>(['claude', 'codex', 'agy']),
      blockedAlertChannel: () => ({ source: 'feishu', thread: { source: 'feishu', id: 'alert-chat' } }),
    })

    const mainSpecDirectory = path.join(directory, 'runtime', 'famlr-main')
    fs.mkdirSync(mainSpecDirectory, { recursive: true })
    fs.writeFileSync(path.join(mainSpecDirectory, 'launch.json'), '{bad-json', 'utf8')

    await manager.deliverMainNotice('First notice')
    expect(host.panes.get('famlr-main')?.state).toBe('working')

    policy = makePolicy({ maxWorkers: 1, defaultMainDriver: 'codex', defaultMainModel: 'gpt-5' })
    await manager.syncMainPolicy()

    const cand: Candidate = {
      evalId: 'eval-dedup',
      threadKey: 'feishu:c1',
      triggerIds: ['t-missing'],
      mode: 'auto',
      deadlineAt: new Date(Date.now() + 5000).toISOString(),
    }
    manager.enqueue(cand)
    await effects.tick()

    const mainPane = host.panes.get('famlr-main')!
    mainPane.state = 'idle'
    await manager.onHookEvent({ agentName: 'famlr-main', event: 'stop' })
    expect(host.closedPanes.length).toBeGreaterThanOrEqual(1)

    host.omitGetAgentInfo = true
    await manager.deliverMainNotice('Notice without getAgentInfo')
    host.omitGetAgentInfo = false

    manager.cancel('eval-cancelled')
    manager.enqueue({ ...cand, evalId: 'eval-cancelled' })
    await effects.tick()

    const trig1 = makeTrigger({ id: 't-worker-1', isOwner: true })
    engine.receive(trig1)
    engine.evaluateDue()
    const decision1 = engine.decide(trig1.id, { kind: 'accept', title: 'Worker Test', scope: 'default', driver: 'agy' })
    const ticketId1 = decision1.ticketId!
    const assignmentId1 = store.tickets.get(ticketId1)!.assignments[0].id

    manager.startTicket(ticketId1, assignmentId1)
    await effects.tick()
    expect(manager.isBusy()).toBe(true)

    const trig2 = makeTrigger({ id: 't-worker-2', threads: [{ source: 'feishu', id: 'chat-2' }], isOwner: false })
    engine.receive(trig2)
    engine.evaluateDue()
    const decision2 = engine.decide(trig2.id, { kind: 'accept', title: 'Worker 2', scope: 'default', driver: 'codex' })
    const ticketId2 = decision2.ticketId!
    const assignmentId2 = store.tickets.get(ticketId2)!.assignments[0].id
    manager.startTicket(ticketId2, assignmentId2)
    await effects.tick()

    const workerPane1 = host.panes.get(`worker-${ticketId1}`)!
    workerPane1.state = 'blocked'
    await manager.onHookEvent({ agentName: `worker-${ticketId1}`, event: 'blocked', sessionId: 'hook-sess-1' })
    await manager.pollAgents()

    engine.note(ticketId1, 'Please continue')
    await effects.tick()
    workerPane1.state = 'idle'
    await manager.onHookEvent({ agentName: `worker-${ticketId1}`, event: 'turn_end' })

    engine.report(ticketId1, { state: 'ready', summary: 'Done', at: new Date().toISOString() })
    const worker1After = host.panes.get(`worker-${ticketId1}`)
    if (worker1After) {
      worker1After.state = 'idle'
      await manager.onHookEvent({ agentName: `worker-${ticketId1}`, event: 'stop' })
    }

    const ticket2 = store.tickets.get(ticketId2)!
    ticket2.assignments[0].state = 'running'
    store.tickets.save(ticket2)
    await manager.reconcileInterruptedAssignments()
    expect(store.tickets.get(ticketId2)?.assignments[0].state).toBe('interrupted')

    policy = makePolicy({ maxWorkers: 2 })
    const trig3 = makeTrigger({ id: 't-worker-3', threads: [{ source: 'feishu', id: 'chat-3' }], isOwner: true })
    engine.receive(trig3)
    engine.evaluateDue()
    const decision3 = engine.decide(trig3.id, { kind: 'accept', title: 'Worker 3', scope: 'default' })
    const ticketId3 = decision3.ticketId!
    const ticket3 = store.tickets.get(ticketId3)!
    ticket3.assignments[0].state = 'running'
    store.tickets.save(ticket3)

    host.throwOnSubmit = true
    manager.deliverInputs(ticketId3, ticket3.undelivered)
    await effects.tick()
    await effects.waitForInflight()
    expect(store.tickets.get(ticketId3)?.delivery?.error).toBe('submitPrompt boom')
    host.throwOnSubmit = false
  })

  it('covers HerdrHost auto-start, splitPane, createTabPane, trust prompts, and error branches', async () => {
    let isTrustAccepted = false
    let isSpawned = false
    let listCalls = 0
    const execMock = createHerdrTrustMock({
      getTrustAccepted: () => isTrustAccepted,
      setTrustAccepted: (isAccepted) => {
        isTrustAccepted = isAccepted
      },
      incrementListCalls: () => {
        listCalls += 1
        return listCalls
      },
    })

    const herdr = new HerdrHost({
      sessionName: 'test-herdr-gap',
      defaultCwd: process.cwd(),
      exec: execMock,
      spawnServer: () => {
        isSpawned = true
      },
    })

    const pane = await herdr.ensureAgentPane({
      agentName: 'worker-trust',
      kind: 'claude',
      cwd: process.cwd(),
      args: ['--print'],
      env: { FOO: 'bar' },
    })
    expect(isSpawned).toBe(true)
    expect(pane.paneId).toBe('p-tab-1')
    expect(pane.sessionId).toBe('sess-trust-1')

    await herdr.sendKeys('worker-trust', [])
    await herdr.reportMetadata('p-tab-1', {
      title: 'Title',
      displayAgent: 'Agent',
      stateLabels: { s: 'ok' },
      tokens: { t: '1' },
    })
    await herdr.closePane('p-root')

    const herdrSplit = new HerdrHost({ sessionName: 'test-split', exec: herdrSplitExec })
    expect(await herdrSplit.readOutput('any-agent')).toBe('raw text output')
    await expect(herdrSplit.ensureAgentPane({
      agentName: 'worker-fail',
      kind: 'codex',
      cwd: process.cwd(),
      args: [],
    })).rejects.toThrow('agent failed')
  })
})

describe('daemon, helpers, notices, and auth-tokens gaps', () => {
  it('covers auth-tokens, notices, and daemon helpers', async () => {
    const directory = makeTemporaryDirectory('famlr-helpers-e2e-')
    const store = makeStore(directory)

    const authPath = path.join(directory, 'bus-auth.json')
    fs.writeFileSync(authPath, '{bad', 'utf8')
    const generated1 = loadOrCreateBusAuthTokens(authPath)
    expect(generated1.admin).not.toBe(generated1.executor)

    fs.writeFileSync(authPath, '[]', 'utf8')
    loadOrCreateBusAuthTokens(authPath)

    fs.writeFileSync(authPath, JSON.stringify({ admin: 123, executor: 456 }), 'utf8')
    loadOrCreateBusAuthTokens(authPath)

    fs.writeFileSync(authPath, JSON.stringify({ admin: 'same-token-12345678', executor: 'same-token-12345678' }), 'utf8')
    const generated2 = loadOrCreateBusAuthTokens(authPath)
    expect(generated2.admin).not.toBe('same-token-12345678')

    const fakeTicket: Ticket = {
      id: 't-notice',
      slug: 'notice-slug',
      title: 'Notice',
      scope: 'default',
      origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
      channels: [],
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    expect(formatReportNotice(fakeTicket, { state: 'progress', summary: 'x', at: '2026-01-01T00:00:00.000Z' })).toBeUndefined()
    expect(formatReportNotice(fakeTicket, { state: 'waiting', summary: 'x', at: '2026-01-01T00:00:00.000Z' })).toBeUndefined()
    expect(formatReportNotice(fakeTicket, { state: 'ready', summary: 'x', silent: true, at: '2026-01-01T00:00:00.000Z' })).toBeUndefined()
    expect(formatReportNotice(fakeTicket, { state: 'attention', summary: 'Need input', question: 'Which branch?', at: '2026-01-01T00:00:00.000Z' })).toContain('Question: Which branch?')

    expect(noticeFromDomainEvent({
      type: 'assignment.reported',
      ticketId: 'missing-ticket',
      assignmentId: 'asg-1',
      state: 'ready',
      at: '2026-01-01T00:00:00.000Z',
    }, store)?.text).toContain('missing-ticket')

    expect(noticeFromDomainEvent({
      type: 'assignment.reported',
      ticketId: 'missing-ticket',
      assignmentId: 'asg-1',
      state: 'progress',
      at: '2026-01-01T00:00:00.000Z',
    }, store)).toBeUndefined()

    store.tickets.save(fakeTicket)
    expect(noticeFromDomainEvent({
      type: 'assignment.reported',
      ticketId: fakeTicket.id,
      assignmentId: 'asg-1',
      state: 'ready',
      at: '2026-01-01T00:00:00.000Z',
    }, store)?.fallback).toBeUndefined()

    expect(noticeFromDomainEvent({
      type: 'goal.auto_paused',
      goalId: 'g1',
      slug: 'g1-slug',
      consecutiveFailures: 3,
      ticketId: 't1',
      at: '2026-01-01T00:00:00.000Z',
    }, store)?.text).toContain('Goal Auto-Paused')

    expect(noticeFromDomainEvent({
      type: 'ticket.updated',
      ticketId: 't1',
      at: '2026-01-01T00:00:00.000Z',
    }, store)).toBeUndefined()

    ensureGoalWikiFile(undefined, {
      id: 'g1',
      slug: 'g1',
      title: 'G1',
      status: 'active',
      wikiPath: 'wiki/goals/g1.md',
      channel: { source: 'local', thread: { source: 'local', id: 'g1' } },
      consecutiveFailures: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })

    const lockPath = path.join(directory, 'famlr.lock')
    acquireLockFile(lockPath)
    expect(() => acquireLockFile(lockPath)).toThrow('already running')
    releaseLockFile(lockPath)

    fs.writeFileSync(lockPath, 'not-a-pid', 'utf8')
    acquireLockFile(lockPath)
    fs.writeFileSync(lockPath, '999999999\n', 'utf8')
    releaseLockFile(lockPath)
    expect(fs.existsSync(lockPath)).toBe(true)

    await ignoreErrors()
    await ignoreErrors(Promise.reject(new Error('ignored')))

    expect(resolveDefaultBinaries()).toBeTypeOf('object')

    const policy = makePolicy({
      ownerOpenId: 'ou_policy_owner',
      defaultExecutorDriver: 'codex',
      executorDrivers: { codex: { enabled: true, defaultModel: 'o3' } },
    })
    logDomainEvent({
      type: 'ticket.created',
      ticketId: 't1',
      slug: 's1',
      driver: 'codex',
      at: '2026-01-01T00:00:00.000Z',
    }, () => policy)
    logDomainEvent({
      type: 'ticket.ended',
      ticketId: 't1',
      reason: 'ready',
      at: '2026-01-01T00:00:00.000Z',
    }, () => policy)
    logDomainEvent({
      type: 'goal.auto_paused',
      goalId: 'g1',
      slug: 'g1',
      consecutiveFailures: 3,
      ticketId: 't1',
      at: '2026-01-01T00:00:00.000Z',
    }, () => policy)

    expect(resolveDefaultBlockedAlertChannel(store, () => policy)).toBeUndefined()
    store.sources.save(makeSource({ id: 'feishu', enabled: true, config: {} }))
    expect(resolveDefaultBlockedAlertChannel(store, () => policy)?.thread.id).toBe('ou_policy_owner')
    expect(resolveDefaultBlockedAlertChannel(store, () => policy, FamlrConfigSchema.parse({
      alertChannel: { source: 'feishu', threadId: 'chat-alert', meta: { tag: 'x' } },
    }))?.thread.id).toBe('chat-alert')

    const customReg = new PluginRegistry()
    customReg.register({
      id: 'custom-host',
      version: '1.0.0',
      terminalHosts: { custom: () => new GapTerminalHost() },
    }, { famlrHome: directory, config: FamlrConfigSchema.parse({}), pluginConfig: {} })
    expect(createTerminalHostForConfig({
      famlrHome: directory,
      config: FamlrConfigSchema.parse({ terminalHost: 'tmux' }),
      defaultCwd: directory,
    })).toBeInstanceOf(TmuxHost)
    expect(createTerminalHostForConfig({
      famlrHome: directory,
      config: FamlrConfigSchema.parse({ terminalHost: 'herdr' }),
      defaultCwd: directory,
    })).toBeInstanceOf(HerdrHost)

    const effects = createEffectsQueue(store)
    let isDeadNoticeReceived = false
    effects.handle('main.notice', () => {
      isDeadNoticeReceived = true
    })
    effects.handle('always-fail', () => {
      throw new Error('permanent boom')
    }, { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 })
    effects.enqueue('always-fail', 'k1', {})
    await effects.tick()
    await effects.tick()
    expect(isDeadNoticeReceived).toBe(true)
  })

  it('covers FamlrDaemon unstarted getters, failed start cleanup, concurrent runPass, and expired attachments pruning', async () => {
    const directory = makeTemporaryDirectory('famlr-daemon-gap-')
    const oldAttachDirectory = path.join(directory, 'attachments', '2020-01-01')
    fs.mkdirSync(oldAttachDirectory, { recursive: true })

    const daemon = new FamlrDaemon({
      famlrHome: directory,
      host: new GapTerminalHost(),
      evalWindowMs: 20,
      passIntervalMs: 5000,
    })
    activeDaemons.push(daemon)

    expect(() => daemon.store).toThrow('not started')
    expect(() => daemon.engine).toThrow('not started')
    expect(() => daemon.sessionManager).toThrow('not started')
    await daemon.runPass()
    await daemon.stop()

    await daemon.start()
    await daemon.start()

    await Promise.all([daemon.runPass(), daemon.runPass()])

    const token = fs.readFileSync(daemon.busTokenPath, 'utf8').trim()
    const client = new BusClient(daemon.socketPath, { token })
    const status = await client.rpc<{ status: string }>({ method: 'daemonStatus' })
    expect(status.status).toBe('ok')
    const panels = await client.rpc<{ panels: unknown[] }>({ method: 'query', target: 'pluginPanels' })
    expect(panels.panels.length).toBeGreaterThan(0)
    const hook = await client.rpc<{ handled: boolean }>({ method: 'hookEvent', event: { agentName: 'famlr-main', event: 'stop' } })
    expect(hook.handled).toBe(true)

    await daemon.stop()

    const lockedDirectory = makeTemporaryDirectory('famlr-daemon-fail-')
    const lockPath = path.join(lockedDirectory, 'famlr.lock')
    acquireLockFile(lockPath)
    const failingDaemon = new FamlrDaemon({ famlrHome: lockedDirectory, host: new GapTerminalHost() })
    await expect(failingDaemon.start()).rejects.toThrow('already running')
    releaseLockFile(lockPath)
  })
})

describe('core policy, engine, plugins, and shared runtime gaps', () => {
  it('covers evaluateGate and revalidateMandate branches', () => {
    const policy = makePolicy({
      acceptMode: 'auto',
      ownerOpenId: 'owner-1',
      sourcePolicies: {
        feishu: {
          allowedActors: ['listed-1'],
          allowedBots: ['bot-1'],
          admission: {
            default: {
              unlistedAddressed: 'explicit',
              unlistedUnaddressed: 'inferred',
              listedUnaddressed: 'inferred',
            },
          },
        },
      },
      rules: [
        {
          id: 'rule-deny',
          name: 'Deny secret',
          enabled: true,
          sources: ['feishu'],
          actors: ['listed-1'],
          ownerOnly: false,
          strength: 'explicit',
          pattern: 'forbidden',
          action: 'deny',
          reason: 'Blocked by rule',
        },
        {
          id: 'rule-observe',
          name: 'Observe keyword',
          enabled: true,
          pattern: 'watch',
          action: 'observe',
        },
        {
          id: 'rule-allow',
          name: 'Allow keyword',
          enabled: true,
          pattern: 'please-allow',
          action: 'allow',
        },
      ],
    })
    const sources = new Map<string, SourceRecord>([
      ['feishu', makeSource({ id: 'feishu', mode: 'auto', modeOverride: 'auto' })],
      ['obs-src', makeSource({ id: 'obs-src', mode: 'observe' })],
    ])

    const denied = evaluateGate({
      policy,
      sources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'g1', actor: { source: 'feishu', id: 'listed-1' }, text: 'forbidden word' }),
    })
    expect(denied.allow).toBe(false)

    const observed = evaluateGate({
      policy,
      sources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'g2', actor: { source: 'feishu', id: 'listed-1' }, text: 'watch this' }),
    })
    expect(observed).toMatchObject({ allow: true, mode: 'observe' })

    const allowedRule = evaluateGate({
      policy,
      sources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'g3', actor: { source: 'feishu', id: 'listed-1' }, text: 'please-allow' }),
    })
    expect(allowedRule).toMatchObject({ allow: true, mode: 'auto' })

    expect(evaluateGate({
      policy,
      sources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'b1', human: false, actor: { source: 'feishu', id: 'unknown-bot' } }),
    }).allow).toBe(false)

    expect(evaluateGate({
      policy,
      sources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'b2', human: false, addressed: undefined, actor: { source: 'feishu', id: 'bot-1' } }),
    }).allow).toBe(false)

    const offPolicy = makePolicy({
      acceptMode: 'off',
      sourcePolicies: { feishu: { allowedActors: [], allowedBots: ['bot-1'], admission: {} } },
    })
    const offSources = new Map([['feishu', makeSource({ id: 'feishu', mode: 'auto' })]])

    expect(evaluateGate({
      policy: offPolicy,
      sources: offSources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'b3', human: false, actor: { source: 'feishu', id: 'bot-1' } }),
    }).allow).toBe(false)

    expect(evaluateGate({
      policy,
      sources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'f1', addressed: undefined, actor: { source: 'feishu', id: 'listed-1' } }),
      context: { hasOwnTickets: true },
    })).toMatchObject({ allow: true, basis: 'followup', strength: 'explicit' })

    expect(evaluateGate({
      policy: offPolicy,
      sources: offSources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'f2', addressed: undefined, actor: { source: 'feishu', id: 'stranger' } }),
      context: { hasOwnTickets: true },
    }).allow).toBe(false)

    expect(evaluateGate({
      policy: offPolicy,
      sources: offSources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'd1', addressed: undefined, actor: { source: 'feishu', id: 'stranger' } }),
    })).toMatchObject({ allow: false, reasons: [{ code: 'filtered_not_listed' }] })

    expect(evaluateGate({
      policy: offPolicy,
      sources: offSources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'd2', addressed: undefined, actor: { source: 'feishu', id: 'owner-1' } }),
    })).toMatchObject({ allow: false, reasons: [{ code: 'filtered_no_mention' }] })

    const baseMandate: Mandate = {
      policyRevision: 1,
      source: 'feishu',
      scope: 'default',
      strength: 'explicit',
      basis: 'admission_cell',
      cell: 'unlistedUnaddressed',
      actorId: 'listed-1',
      matchedRules: [],
      at: '2026-01-01T00:00:00.000Z',
    }
    expect(revalidateMandate({
      policy,
      sources,
      isOwner: isTestOwner,
      hasInferredRules: () => true,
      mandate: baseMandate,
    })).toEqual({ ok: false, reason: 'admission_downgraded' })

    expect(revalidateMandate({
      policy,
      sources,
      isOwner: isTestOwner,
      hasInferredRules: () => true,
      mandate: { ...baseMandate, strength: 'inferred' },
    })).toEqual({ ok: true })

    expect(revalidateMandate({
      policy,
      sources,
      isOwner: isTestOwner,
      hasInferredRules: () => true,
      mandate: { ...baseMandate, cell: 'unlistedAddressed' },
    })).toEqual({ ok: true })

    expect(revalidateMandate({
      policy,
      sources,
      isOwner: isTestOwner,
      hasInferredRules: () => true,
      mandate: { ...baseMandate, actorId: 'stranger', cell: 'listedUnaddressed' },
    })).toEqual({ ok: false, reason: 'actor_unlisted' })

    expect(revalidateMandate({
      policy,
      sources,
      isOwner: isTestOwner,
      hasInferredRules: () => false,
      mandate: { ...baseMandate, strength: 'inferred', cell: 'unlistedUnaddressed' },
    })).toEqual({ ok: false, reason: 'inferred_revoked' })

    expect(revalidateMandate({
      policy,
      sources,
      isOwner: isTestOwner,
      hasInferredRules: () => true,
      mandate: { ...baseMandate, basis: 'listed', actorId: 'stranger' },
    })).toEqual({ ok: false, reason: 'actor_unlisted' })

    expect(revalidateMandate({
      policy,
      sources,
      isOwner: isTestOwner,
      hasInferredRules: () => true,
      mandate: { ...baseMandate, basis: 'listed', strength: 'explicit' },
    })).toEqual({ ok: true })

    expect(revalidateMandate({
      policy,
      sources,
      isOwner: isTestOwner,
      hasInferredRules: () => false,
      mandate: { ...baseMandate, basis: 'bot', actorId: 'bot-1' },
    })).toEqual({ ok: false, reason: 'bot_revoked' })

    expect(revalidateMandate({
      policy,
      sources,
      isOwner: isTestOwner,
      hasInferredRules: () => true,
      mandate: { ...baseMandate, basis: 'followup', strength: 'explicit' },
    })).toEqual({ ok: true })

    expect(revalidateMandate({
      policy,
      sources: new Map(),
      isOwner: isTestOwner,
      hasInferredRules: () => true,
      mandate: baseMandate,
    }).ok).toBe(false)
  })

  it('covers Engine Tickets, Evals, and EvalsDecision gaps', () => {
    const directory = makeTemporaryDirectory('famlr-core-e2e-')
    const store = makeStore(directory)
    const outbox = new DurableOutbox(store)
    let revision = 1
    let isAssessorBusy = false

    const engine = new Engine({
      repo: store,
      policy: {
        isPaused: () => false,
        policyRevision: () => revision,
        isOwner: isTestOwner,
        canControlTicket: () => true,
        resolveScope: () => ({ listened: true, observed: false }),
        gate: () => ({ allow: true, mode: 'auto', strength: 'explicit', basis: 'owner', scope: 'default' }),
        admitsInferred: () => true,
        revalidate: () => ({ ok: true }),
        sourceMode: () => 'auto',
        maxConcurrentExecutors: () => 2,
      },
      assessor: { enqueue: () => {}, cancel: () => {}, isBusy: () => isAssessorBusy },
      executor: { startTicket: () => {}, deliverInputs: () => {}, stopTicket: () => {}, resumeTicket: () => {} },
      outbox,
      config: { evalWindowMs: 0, evalTimeoutMs: 50 },
    })

    expect(engine.candidate('missing')).toBeUndefined()
    const trig1 = makeTrigger({ id: 'e-trig-1', isOwner: true })
    engine.receive(trig1)
    engine.evaluateDue()
    expect(engine.reevaluate(trig1.id)).toBe(false)

    isAssessorBusy = true
    engine.candidateDelivered('eval-none')
    const thread = store.threads.list()[0]
    if (thread?.evaluating) {
      thread.evaluating.attempts = 1
      thread.evaluating.deadlineAt = '2020-01-01T00:00:00.000Z'
      store.threads.save(thread)
    }
    engine.evaluateDue()
    isAssessorBusy = false

    revision = 2
    const reassessed = engine.decide(trig1.id, { kind: 'stop' })
    expect(reassessed.kind).toBe('unavailable')
    engine.evaluateDue()

    const stopDecision = engine.decide(trig1.id, { kind: 'stop' })
    expect(stopDecision.kind).toBe('stop')

    expect(engine.reevaluate(trig1.id)).toBe(true)
    engine.evaluateDue()
    const acceptDecision = engine.decide(trig1.id, { kind: 'accept', title: 'Core Gap', scope: 'default' })
    const ticketId = acceptDecision.ticketId!

    expect(engine.requestStatus(ticketId)).toBe(false)
    expect(engine.followForContext(ticketId, { source: 'feishu', id: 'ctx-1' })).toBe(true)
    expect(engine.followForContext(ticketId, { source: 'feishu', id: 'ctx-1' })).toBe(true)
    engine.markUnrelated(ticketId, 'feishu:ctx-missing', 'none')
    expect(engine.unsubscribe('feishu:never-bound')).toBe(false)

    const trigA = makeTrigger({ id: 'e-trig-a', threads: [{ source: 'feishu', id: 'chat-multi' }], isOwner: true })
    const trigB = makeTrigger({ id: 'e-trig-b', threads: [{ source: 'feishu', id: 'chat-multi' }], isOwner: true })
    engine.receive(trigA)
    engine.receive(trigB)
    engine.evaluateDue()
    engine.attach(ticketId, trigA.id, 'extra note')

    engine.handback(ticketId, trigA.id, 'not mine')
    expect(() => engine.attach(ticketId, trigA.id)).toThrow(DomainError)

    const ended = engine.stopTicket(ticketId, 'done')
    expect(ended.ended?.reason).toBe('stopped')
    expect(engine.stopTicket(ticketId, 'again').ended?.reason).toBe('stopped')
    expect(() => engine.note(ticketId, 'late')).toThrow(DomainError)
    expect(engine.requestStatus(ticketId)).toBe(false)
    expect(engine.followForContext(ticketId, { source: 'feishu', id: 'ctx-2' })).toBe(false)
    expect(() => engine.attach(ticketId, trigB.id)).toThrow(DomainError)
  })

  it('covers plugins loader, registry, builtin panels, and shared runtime gaps', async () => {
    const directory = makeTemporaryDirectory('famlr-plugins-e2e-')
    const pluginsDirectory = path.join(directory, 'plugins')
    fs.mkdirSync(pluginsDirectory, { recursive: true })
    fs.writeFileSync(path.join(pluginsDirectory, 'README.txt'), 'ignore me', 'utf8')
    fs.mkdirSync(path.join(pluginsDirectory, 'empty-dir'), { recursive: true })

    const validPluginDirectory = path.join(pluginsDirectory, '01-valid')
    fs.mkdirSync(validPluginDirectory, { recursive: true })
    fs.writeFileSync(path.join(validPluginDirectory, 'index.mjs'), `
      export default {
        id: 'ext:valid',
        version: '1.0.0',
        drivers: [{ kind: 'custom', prepareLaunch: () => ({ herdrKind: 'claude', args: [], env: {} }) }],
        prompts: [
          { id: 'p-main', role: 'main', render: () => 'main' },
          { id: 'p-both', role: 'both', render: () => 'both' }
        ]
      }
    `, 'utf8')

    const invalidPath = path.join(directory, 'bad-plugin.mjs')
    fs.writeFileSync(invalidPath, 'export default {}', 'utf8')

    const config = FamlrConfigSchema.parse({
      heartbeat: { enabled: false },
      web: { allowTerminalInput: true },
      plugins: [
        { id: 'builtin:cron', enabled: false },
      ],
    })
    const registry = await loadPlugins({
      famlrHome: directory,
      config,
      builtinPlugins: createBuiltinPlugins(),
    })
    expect(registry.getPlugin('builtin:cron')).toBeUndefined()
    expect(registry.listPrompts()).toHaveLength(2)
    expect(registry.listPrompts('main')).toHaveLength(2)
    expect(registry.listPrompts('executor')).toHaveLength(1)

    const panels = await registry.collectWebPanels()
    expect(panels.length).toBeGreaterThan(0)

    const badConfig = FamlrConfigSchema.parse({
      plugins: [{ id: 'bad', enabled: true, path: invalidPath }],
    })
    await expect(loadPlugins({ famlrHome: directory, config: badConfig })).rejects.toThrow('Invalid famlr plugin')

    const directReg = new PluginRegistry()
    const plugin: FamlrPlugin = { id: 'p1', version: '1.0.0' }
    directReg.register(plugin, { famlrHome: directory, config, pluginConfig: {} })
    expect(directReg.getPlugin('p1')).toBe(plugin)

    expect(resolveExecutable('')).toBeUndefined()
    expect(isProcessAlive(0)).toBe(false)
    expect(isProcessAlive(-5)).toBe(false)

    const binDirectory = path.join(directory, 'bin')
    fs.mkdirSync(path.join(binDirectory, 'subdir-cmd'), { recursive: true })
    fs.writeFileSync(path.join(binDirectory, 'nonexec-cmd'), 'echo hi', { mode: 0o644 })
    const oldPath = process.env.PATH
    process.env.PATH = `${binDirectory}${path.delimiter}${oldPath ?? ''}`
    try {
      expect(resolveExecutable('subdir-cmd')).toBeUndefined()
      expect(resolveExecutable('nonexec-cmd')).toBeUndefined()
    }
    finally {
      process.env.PATH = oldPath
    }

    const attachRoot = path.join(directory, 'attachments')
    fs.mkdirSync(path.join(attachRoot, 'not-a-date'), { recursive: true })
    fs.mkdirSync(path.join(attachRoot, '2025-02-30'), { recursive: true })
    fs.writeFileSync(path.join(attachRoot, '2020-01-01-file'), 'x', 'utf8')
    expect(pruneExpiredAttachments(directory, { retentionDays: -1 })).toEqual([])
    expect(pruneExpiredAttachments(directory, { retentionDays: 7 })).toEqual([])
  })
})

const HERDR_REUSE_RESPONSES: Record<string, { stdout: string, stderr: string, exitCode: number }> = {
  'agent:get': { stdout: '{}', stderr: '', exitCode: 0 },
  'workspace:list': { stdout: JSON.stringify({ workspaces: [{ workspace_id: 'ws-reuse', label: 'famlr' }] }), stderr: '', exitCode: 0 },
  'pane:list': { stdout: JSON.stringify({ panes: [{ pane_id: 'p-anchor' }] }), stderr: '', exitCode: 0 },
  'tab:create': { stdout: JSON.stringify({ result: { root_pane: { pane_id: 'p-agy-1' } } }), stderr: '', exitCode: 0 },
  'agent:start': { stdout: '', stderr: 'blocked', exitCode: 1 },
  'agent:read': { stdout: 'no trust prompt here', stderr: '', exitCode: 0 },
}

const herdrReuseExec: ExecCommandFunction = async (_command, arguments_) => {
  const [group, action] = arguments_.slice(2)
  return HERDR_REUSE_RESPONSES[`${group ?? ''}:${action ?? ''}`] ?? { stdout: '', stderr: '', exitCode: 0 }
}

describe('wave 2 remaining branch gaps', () => {
  it('covers builtin panel locked input, runtime empty PATH, notices empty fallback, and gate/mandate branches', async () => {
    const directory = makeTemporaryDirectory('famlr-w2-misc-')
    const store = makeStore(directory)

    const lockedConfig = FamlrConfigSchema.parse({ web: { allowTerminalInput: false } })
    const registry = await loadPlugins({
      famlrHome: directory,
      config: lockedConfig,
      builtinPlugins: createBuiltinPlugins(),
    })
    const panels = await registry.collectWebPanels()
    expect(panels.length).toBeGreaterThan(0)

    const oldPath = process.env.PATH
    process.env.PATH = `${path.delimiter}${directory}`
    try {
      expect(resolveExecutable('definitely-missing-bin')).toBeUndefined()
    }
    finally {
      process.env.PATH = oldPath
    }

    const ticketWithChannel: Ticket = {
      id: 't-empty-report',
      slug: 'empty-report',
      title: 'Empty',
      scope: 'default',
      origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
      channels: [{ source: 'feishu', thread: { source: 'feishu', id: 'c1' } }],
      inputs: [],
      undelivered: [],
      assignments: [{ id: 'asg-1', state: 'completed', createdAt: '2026-01-01T00:00:00.000Z', report: { state: 'ready', summary: '', at: '2026-01-01T00:00:00.000Z' } }],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    store.tickets.save(ticketWithChannel)
    const noticeEmpty = noticeFromDomainEvent({
      type: 'assignment.reported',
      ticketId: ticketWithChannel.id,
      assignmentId: 'asg-1',
      state: 'ready',
      at: '2026-01-01T00:00:00.000Z',
    }, store)
    expect(noticeEmpty?.fallback).toBeUndefined()

    const policy = makePolicy({
      ownerOpenId: 'owner-1',
      sourcePolicies: {
        feishu: { allowedActors: ['listed-1'], allowedBots: [], admission: {} },
      },
      rules: [{ id: 'r1', enabled: true, action: 'deny' }],
    })
    const sources = new Map([['feishu', makeSource({ id: 'feishu', mode: 'auto' })]])

    // Unlisted direct followup -> gateFollowupFallback returns undefined
    expect(evaluateGate({
      policy,
      sources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'g-unlisted-dir', addressed: 'direct', actor: { source: 'feishu', id: 'stranger' } }),
      context: { hasOwnTickets: true },
    }).allow).toBe(false)

    // Mandate: listed inferred revoked, bot without allowedBots, undefined cell
    const mandateBase: Mandate = {
      policyRevision: 1,
      source: 'feishu',
      scope: 'default',
      strength: 'inferred',
      basis: 'listed',
      actorId: 'listed-1',
      matchedRules: [],
      at: '2026-01-01T00:00:00.000Z',
    }
    expect(revalidateMandate({
      policy,
      sources,
      isOwner: isTestOwner,
      hasInferredRules: () => false,
      mandate: mandateBase,
    })).toEqual({ ok: false, reason: 'inferred_revoked' })

    expect(revalidateMandate({
      policy,
      sources,
      isOwner: isTestOwner,
      hasInferredRules: () => true,
      mandate: { ...mandateBase, basis: 'bot', actorId: 'bot-missing' },
    })).toEqual({ ok: false, reason: 'bot_revoked' })

    expect(revalidateMandate({
      policy,
      sources,
      isOwner: isTestOwner,
      hasInferredRules: () => true,
      mandate: { ...mandateBase, basis: 'admission_cell', strength: 'explicit' },
    })).toEqual({ ok: false, reason: 'admission_downgraded' })
  })

  it('covers helpers engineProxy, goal wiki existing, terminalHost factory, and daemon stop during pass', async () => {
    const directory = makeTemporaryDirectory('famlr-w2-helpers-')
    const store = makeStore(directory)
    const outbox = new DurableOutbox(store)
    const engine = buildSessionEngine(store, outbox)
    const proxy = createEngineProxy(() => engine)

    const trig = makeTrigger({ id: 'proxy-trig-1', isOwner: true })
    engine.receive(trig)
    engine.evaluateDue()
    expect(proxy.candidate(trig.id)).toBeDefined()
    proxy.candidateDelivered('eval-none')
    const dec = proxy.decide(trig.id, {
      kind: 'accept',
      title: 'Proxy Ticket',
      scope: 'default',
      driver: 'claude',
      model: 'sonnet',
      acknowledgement: 'On it!',
    })
    const ticketId = dec.ticketId!
    const asgId = store.tickets.get(ticketId)!.assignments[0].id
    proxy.assignmentStarted(ticketId, asgId)
    proxy.inputsDelivered(ticketId, asgId, [])
    proxy.inputsRead(ticketId, [])
    proxy.note(ticketId, 'proxy note')
    proxy.requestStatus(ticketId)
    proxy.followForContext(ticketId, { source: 'feishu', id: 'proxy-ctx' })
    proxy.markUnrelated(ticketId, 'feishu:proxy-ctx', 'unrelated')
    const trig2 = makeTrigger({ id: 'proxy-trig-2', threads: [{ source: 'feishu', id: 'proxy-t2' }], isOwner: true })
    engine.receive(trig2)
    engine.evaluateDue()
    proxy.attach(ticketId, trig2.id, 'attached')
    proxy.handback(ticketId, trig2.id, 'back')
    proxy.ack(ticketId, trig.id, 'ack text')
    proxy.report(ticketId, { state: 'progress', summary: 'working', at: '2026-01-01T00:00:00.000Z' })
    proxy.turnEnded(ticketId, asgId)
    proxy.deliveryFailed(ticketId, asgId, 'err')
    proxy.assignmentInterrupted(ticketId, asgId)
    proxy.reply({ ticketId, channel: trig.channel!, purpose: 'result', text: 'done', idempotencyKey: 'proxy-rep-1' })

    // Duplicate input.id and getReplies()
    const trigDup = makeTrigger({ id: 'dup-trig', threads: [{ source: 'feishu', id: 'chat-dup' }], isOwner: true })
    engine.receive(trigDup)
    engine.evaluateDue()
    expect(engine.candidate(trigDup.id)).toBeDefined()

    // Goal wiki existing file branch
    const wikiDirectory = path.join(directory, 'wiki')
    const goal = {
      id: 'g-exist',
      slug: 'g-exist',
      title: 'Existing',
      status: 'active' as const,
      wikiPath: 'wiki/goals/g-exist.md',
      channel: { source: 'local', thread: { source: 'local', id: 'g-exist' } },
      consecutiveFailures: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    ensureGoalWikiFile(wikiDirectory, goal)
    ensureGoalWikiFile(wikiDirectory, goal)

    // createTerminalHostForConfig using plugin factory
    const customReg = new PluginRegistry()
    customReg.register({
      id: 'custom-host',
      version: '1.0.0',
      terminalHosts: { herdr: () => new GapTerminalHost() },
    }, { famlrHome: directory, config: FamlrConfigSchema.parse({}), pluginConfig: {} })
    const customHost = createTerminalHostForConfig({
      famlrHome: directory,
      config: FamlrConfigSchema.parse({ terminalHost: 'herdr' }),
      registry: customReg,
      defaultCwd: directory,
    })
    expect(customHost).toBeInstanceOf(GapTerminalHost)

    // Daemon: sessionManager getter, scheduleNextEvalPass, stop during activePass
    const daemonDirectory = makeTemporaryDirectory('famlr-w2-daemon-')
    const daemon = new FamlrDaemon({
      famlrHome: daemonDirectory,
      host: new GapTerminalHost(),
      evalWindowMs: 50,
      passIntervalMs: 5000,
    })
    activeDaemons.push(daemon)
    await daemon.start()
    expect(daemon.sessionManager).toBeDefined()
    daemon.engine.receive(makeTrigger({ id: 'd-trig-1', isOwner: true }))
    const passPromise = daemon.runPass()
    await daemon.stop()
    await passPromise
  })

  it('covers DeliveryQueue, PaneLifecycle, SessionManager, and HerdrHost remaining branches', async () => {
    const directory = makeTemporaryDirectory('famlr-w2-sess-')
    const store = makeStore(directory)
    const outbox = new DurableOutbox(store)
    const effects = new EffectsQueue(store)
    const host = new GapTerminalHost()
    const policy = makePolicy({ maxWorkers: 1 })
    const engine = buildSessionEngine(store, outbox)

    const manager = new SessionManager({
      engine: createEngineProxy(() => engine),
      store,
      effects,
      outbox,
      host,
      drivers: createBuiltinDrivers(),
      wikiDir: path.join(directory, 'wiki'),
      runtimeDir: path.join(directory, 'runtime'),
      socketPath: path.join(directory, 'famlr.sock'),
      defaultCwd: directory,
      getPolicy: () => policy,
      detectInstalledDrivers: () => new Set<DriverKind>(['claude']),
    })

    // Corrupt non-object launch.json and missing driver launch.json
    const mainSpecPath = path.join(directory, 'runtime', 'famlr-main', 'launch.json')
    fs.mkdirSync(path.dirname(mainSpecPath), { recursive: true })
    fs.writeFileSync(mainSpecPath, 'null', 'utf8')
    await manager.deliverMainNotice('Notice 1')
    fs.writeFileSync(mainSpecPath, '{}', 'utf8')
    await manager.syncMainPolicy()

    // Duplicate evalId queued + cancelled eval
    const mainPane = host.panes.get('famlr-main')!
    mainPane.state = 'working'
    const cand: Candidate = {
      evalId: 'eval-dup-w2',
      threadKey: 'feishu:c1',
      triggerIds: ['t1'],
      mode: 'auto',
      deadlineAt: new Date(Date.now() + 5000).toISOString(),
    }
    manager.enqueue(cand)
    await effects.tick()
    await effects.waitForInflight()
    manager.enqueue(cand)
    await effects.tick()
    await effects.waitForInflight()

    // Missing ticket / ended ticket in startTicket & deliverInputs
    manager.startTicket('non-existent-ticket', 'asg-1')
    manager.deliverInputs('non-existent-ticket', ['in-1'])
    await effects.tick()
    await effects.waitForInflight()

    const herdrReuse = new HerdrHost({ sessionName: 'test-reuse', exec: herdrReuseExec })
    await expect(herdrReuse.ensureAgentPane({
      agentName: 'worker-agy',
      kind: 'agy',
      cwd: process.cwd(),
      args: [],
    })).rejects.toThrow('agent failed')
  })

  it('covers BusServer outbox settle, cursor PUT/GET, and SourceSupervisor scheduled success', async () => {
    const directory = makeTemporaryDirectory('famlr-w2-bus-sup-')
    const store = makeStore(directory)
    const outbox = new DurableOutbox(store)
    const policy = makePolicy()
    store.policyVersions.save(policy, 'test')
    store.sources.save(makeSource({ id: 'feishu', mode: 'auto', command: 'true' }))

    const engine = buildBusTestEngine(store, outbox, policy)
    const socketPath = path.join(directory, 'fresh.sock')
    const server = new BusServer({
      store,
      outbox,
      engine,
      unlinkStaleSocket: true,
    })
    activeServers.push(server)
    await server.listen(socketPath)

    const client = new BusClient(socketPath)
    await client.setCursor('feishu', { seq: 42 })
    expect(await client.getCursor('feishu')).toEqual({ seq: 42 })

    outbox.enqueue({
      idempotencyKey: 'w2-out-1',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'c1' } },
      kind: 'result',
      text: 'ok',
      at: '2026-01-01T00:00:00.000Z',
    })
    const claimed = await client.claimOutbox('feishu', 1)
    expect(claimed).toHaveLength(1)
    await client.settleOutbox(claimed[0].id, { status: 'sent' })

    const unknownPost = await rawHttpRequest({
      socketPath,
      method: 'POST',
      path: '/v1/unknown-post',
      body: '{}',
    })
    expect(unknownPost.statusCode).toBe(404)

    // SourceSupervisor interval success
    store.sources.save(makeSource({
      id: 'interval-ok',
      kind: 'interval',
      schedule: '25ms',
      command: 'true',
    }))
    const supervisor = new SourceSupervisor({
      store,
      famlrHome: directory,
      socketPath,
    })
    activeSupervisors.push(supervisor)
    supervisor.start()
    await vi.waitFor(() => {
      expect(store.sources.get('interval-ok')?.health?.status).toBe('ok')
    }, { timeout: 3000 })
    await supervisor.stop()
  })
})

describe('wave 3 branch coverage', () => {
  it('covers evals deliverOrResumeAttached, ended attach, tickets dup input, and gate/mandate edge branches', () => {
    const directory = makeTemporaryDirectory('famlr-w3-core-')
    const store = makeStore(directory)
    const outbox = new DurableOutbox(store)
    const engine = buildSessionEngine(store, outbox)

    // Create ticket, mark assignment completed (not queued), then attach a new trigger -> deliverOrResumeAttached creates new assignment
    const t1 = makeTrigger({ id: 'w3-t1', isOwner: true })
    engine.receive(t1)
    engine.evaluateDue()
    const d1 = engine.decide(t1.id, { kind: 'accept', title: 'W3 Ticket', scope: 'default' })
    const ticketId = d1.ticketId!
    const ticket = store.tickets.get(ticketId)!
    ticket.assignments[0].state = 'completed'
    store.tickets.save(ticket)

    const t2 = makeTrigger({ id: 'w3-t2', threads: [{ source: 'feishu', id: 'w3-c2' }], isOwner: true })
    engine.receive(t2)
    engine.evaluateDue()
    const updated = engine.attach(ticketId, t2.id)
    expect(updated.assignments.length).toBeGreaterThanOrEqual(2)

    // End ticket with reason 'ready' -> attach reopens it; 'dropped' throws DomainError(ticketEnded)
    engine.report(ticketId, { state: 'ready', summary: 'done', at: '2026-01-01T00:00:00.000Z' })
    const t3 = makeTrigger({ id: 'w3-t3', threads: [{ source: 'feishu', id: 'w3-c3' }], isOwner: true })
    engine.receive(t3)
    engine.evaluateDue()
    const reopened = engine.attach(ticketId, t3.id)
    expect(reopened.ended).toBeUndefined()

    engine.report(ticketId, { state: 'dropped', summary: 'no longer needed', at: '2026-01-01T00:01:00.000Z' })
    const t4 = makeTrigger({ id: 'w3-t4', threads: [{ source: 'feishu', id: 'w3-c4' }], isOwner: true })
    engine.receive(t4)
    engine.evaluateDue()
    expect(() => engine.attach(ticketId, t4.id)).toThrow(DomainError)

    // Gate: rule without reason, empty allowedBots, builtin trusted source
    const policy = makePolicy({
      ownerOpenId: 'owner-1',
      rules: [{ id: 'r-no-reason', enabled: true, action: 'deny' }],
    })
    const sources = new Map([
      ['feishu', makeSource({ id: 'feishu', mode: 'auto' })],
      ['local', makeSource({ id: 'local', mode: 'auto' })],
    ])
    expect(evaluateGate({
      policy,
      sources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'g-r1', actor: { source: 'feishu', id: 'owner-1' } }),
    }).allow).toBe(false)
    expect(evaluateGate({
      policy: makePolicy(),
      sources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'g-bot-empty', human: false, actor: { source: 'feishu', id: 'b1' } }),
    }).allow).toBe(false)
    expect(evaluateGate({
      policy: makePolicy(),
      sources,
      isOwner: isTestOwner,
      trigger: makeTrigger({ id: 'g-local', source: 'local', actor: { source: 'local', id: 'owner-1' } }),
    }).allow).toBe(true)

    // Mandate: bot basis without sourcePolicies entry
    expect(revalidateMandate({
      policy: makePolicy(),
      sources,
      isOwner: isTestOwner,
      hasInferredRules: () => true,
      mandate: {
        policyRevision: 1,
        source: 'feishu',
        scope: 'default',
        strength: 'inferred',
        basis: 'bot',
        actorId: 'bot-1',
        matchedRules: [],
        at: '2026-01-01T00:00:00.000Z',
      },
    })).toEqual({ ok: false, reason: 'bot_revoked' })
  })

  it('covers DeliveryQueue, PaneLifecycle, SessionManager, and HerdrHost wave 3 branches', async () => {
    const directory = makeTemporaryDirectory('famlr-w3-sess-')
    const store = makeStore(directory)
    const outbox = new DurableOutbox(store)
    const effects = new EffectsQueue(store)
    const host = new GapTerminalHost()
    const policy = makePolicy({ maxWorkers: 1 })
    const engine = buildSessionEngine(store, outbox)

    const manager = new SessionManager({
      engine: createEngineProxy(() => engine),
      store,
      effects,
      outbox,
      host,
      drivers: createBuiltinDrivers(),
      wikiDir: path.join(directory, 'wiki'),
      runtimeDir: path.join(directory, 'runtime'),
      socketPath: path.join(directory, 'famlr.sock'),
      defaultCwd: directory,
      getPolicy: () => policy,
      detectInstalledDrivers: () => new Set<DriverKind>(['claude']),
    })

    // Create ticket without assignments -> handleStartTicket & handleDeliverInputs early return
    const noAsgTicket: Ticket = {
      id: 't-no-asg',
      slug: 'no-asg',
      title: 'No Asg',
      scope: 'default',
      origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
      channels: [],
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    store.tickets.save(noAsgTicket)
    manager.startTicket(noAsgTicket.id, 'missing-asg')
    manager.deliverInputs(noAsgTicket.id, ['in-1'])
    await effects.tick()
    await effects.waitForInflight()

    // deliverOrQueue when main pane is missing -> ensureMainPane; pollAgents when main pane is missing with pending
    await manager.deliverMainNotice('W3 main')
    const mainPane = host.panes.get('famlr-main')!
    mainPane.state = 'working'
    await manager.deliverMainNotice('W3 queued')
    host.panes.delete('famlr-main')
    await manager.pollAgents()
    expect(host.panes.has('famlr-main')).toBe(true)

    // HerdrHost: empty stdout parseJsonSafe('') and array extractRecordArray
    const emptyHerdr = new HerdrHost({
      sessionName: 'test-w3-empty',
      exec: async (_command, arguments_) => {
        const [group, action] = arguments_.slice(2)
        if (group === 'workspace' && action === 'list') {
          return { stdout: '[{"workspace_id":"ws-arr","label":"famlr"}]', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })
    expect(await emptyHerdr.getAgentInfo('any')).toBeUndefined()
  })

  it('covers BusServer hasOwnThreadTickets stopped/context, Daemon policy reload, and Supervisor disabled pending', async () => {
    const directory = makeTemporaryDirectory('famlr-w3-bus-')
    const daemon = new FamlrDaemon({
      famlrHome: directory,
      host: new GapTerminalHost(),
      evalWindowMs: 20,
      passIntervalMs: 5000,
    })
    activeDaemons.push(daemon)
    await daemon.start()

    const token = fs.readFileSync(daemon.busTokenPath, 'utf8').trim()
    const client = new BusClient(daemon.socketPath, { token })

    // Trigger policy.reload via RPC configure policy
    await client.rpc({
      method: 'configure',
      target: 'policy',
      policy: { acceptMode: 'auto' },
    })

    // Trigger goal.auto_paused event on daemon.engine
    const goal = await client.rpc<{ id: string }>({
      method: 'goals',
      action: 'create',
      title: 'W3 Goal',
    })
    daemon.store.sources.save(makeSource({ id: 'w3-goal-src', config: { goalId: goal.id } }))
    await daemon.stop()

    // Supervisor: startSourceAfterPending when source is disabled while teardown is pending
    const supDirectory = makeTemporaryDirectory('famlr-w3-sup-')
    const supStore = makeStore(supDirectory)
    supStore.sources.save(makeSource({
      id: 'w3-daemon',
      kind: 'daemon',
      cwd: supDirectory,
      command: 'sleep 5',
    }))
    const supervisor = new SourceSupervisor({
      store: supStore,
      famlrHome: supDirectory,
      socketPath: path.join(supDirectory, 'famlr.sock'),
      stopTimeoutMs: 200,
    })
    activeSupervisors.push(supervisor)
    supervisor.start()
    await sleep(30)
    supStore.sources.save(makeSource({
      id: 'w3-daemon',
      kind: 'daemon',
      cwd: supDirectory,
      command: 'sleep 6',
    }))
    supervisor.sync()
    supStore.sources.save(makeSource({
      id: 'w3-daemon',
      kind: 'daemon',
      cwd: supDirectory,
      command: 'sleep 6',
      enabled: false,
    }))
    supervisor.sync()
    await sleep(60)
    await supervisor.stop()
    expect(supStore.sources.get('w3-daemon')?.enabled).toBe(false)
  })
})
