import type { AssessorPort, ExecutorPort } from '../../src/core/index.ts'
import type { SourceRecord } from '../../src/store/index.ts'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { BusServer } from '../../src/bus/server.ts'
import { Engine } from '../../src/core/index.ts'
import {
  buildPolicyView,
  DurableOutbox,
  openSqliteStore,
  PolicyConfigSchema,

} from '../../src/store/index.ts'
import { SourceSupervisor } from '../../src/supervisor/supervisor.ts'

function makeTestEnvironment() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-bus-test-'))
  const databasePath = path.join(directory, 'famlr.db')
  const socketPath = path.join(os.tmpdir(), `famlr-test-${randomUUID().slice(0, 8)}.sock`)

  const store = openSqliteStore(databasePath)
  const outbox = new DurableOutbox(store)
  const policy = PolicyConfigSchema.parse({ ownerOpenId: 'owner-1' })
  store.policyVersions.save(policy, 'test')

  const assessor: AssessorPort = {
    enqueue() {},
    cancel() {},
  }
  const executor: ExecutorPort = {
    startTicket() {},
    deliverInputs() {},
    stopTicket() {},
    resumeTicket() {},
  }

  const getPolicyView = () => {
    const currentPolicy = store.policyVersions.current()?.value ?? policy
    const sources = new Map<string, SourceRecord>(store.sources.list().map(s => [s.id, s]))
    return buildPolicyView(currentPolicy, sources)
  }

  const engine = new Engine({
    repo: store,
    config: {
      evalWindowMs: 10,
    },
    policy: {
      sourceMode: s => getPolicyView().sourceMode(s),
      policyRevision: () => getPolicyView().policyRevision(),
      isOwner: a => getPolicyView().isOwner(a),
      canControlTicket: (a, t) => getPolicyView().canControlTicket(a, t),
      resolveScope: (s, m) => getPolicyView().resolveScope(s, m),
      gate: (t, c) => getPolicyView().gate(t, c),
      admitsInferred: r => getPolicyView().admitsInferred(r),
      revalidate: (m, a) => getPolicyView().revalidate(m, a),
      isPaused: () => getPolicyView().isPaused(),
      maxConcurrentExecutors: () => getPolicyView().maxConcurrentExecutors(),
    },
    assessor,
    executor,
    outbox,
  })

  return { directory, socketPath, store, outbox, engine, getPolicyView }
}

async function waitFor(isReady: () => boolean, timeoutMs = 5000, intervalMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isReady())
      return
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

describe('busServer, BusClient & SourceSupervisor', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const function_ = cleanups.pop()!
      await function_()
    }
  })

  it('submits triggers, updates cursor, claims and settles outbox, and handles RPCs via BusClient', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })

    store.sources.save({
      id: 'test',
      title: 'Test Source',
      kind: 'interval',
      command: '',
      schedule: '60000',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    store.sources.save({
      id: 'local',
      title: 'Local',
      kind: 'interval',
      command: '',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const client = new BusClient(socketPath)

    // 1. Submit trigger via POST /v1/triggers
    const response = await client.submitTriggers([
      {
        id: 'trig-1',
        source: 'test',
        threads: [{ source: 'test', id: 'th-1' }],
        actor: { source: 'test', id: 'owner-1', name: 'Owner' },
        isOwner: true,
        strength: 'explicit',
        at: '2026-11-26T12:00:00.000Z',
        text: 'hello famlr',
        channel: { source: 'test', thread: { source: 'test', id: 'th-1' } },
        meta: {},
      },
    ])
    expect(response.results).toEqual([{ id: 'trig-1', status: 'stored' }])

    // Duplicate check
    const dup = await client.submitTriggers([
      {
        id: 'trig-1',
        source: 'test',
        threads: [{ source: 'test', id: 'th-1' }],
        actor: { source: 'test', id: 'owner-1', name: 'Owner' },
        isOwner: true,
        strength: 'explicit',
        at: '2026-11-26T12:00:00.000Z',
        text: 'hello famlr',
        meta: {},
      },
    ])
    expect(dup.results).toEqual([{ id: 'trig-1', status: 'duplicate' }])

    // 2. Cursor GET & PUT
    expect(await client.getCursor('test')).toBeNull()
    await client.setCursor('test', { seq: 42 })
    expect(await client.getCursor('test')).toEqual({ seq: 42 })

    // 3. Outbox claim & settle via POST /v1/outbox/claim & POST /v1/outbox/:id/settle
    await client.rpc({
      method: 'reply',
      request: {
        channel: { source: 'test', thread: { source: 'test', id: 'th-1' } },
        purpose: 'direct_reply',
        text: 'pong',
        idempotencyKey: 'msg-1',
      },
    })

    const claimed = await client.claimOutbox('test', 10)
    expect(claimed).toHaveLength(1)
    expect(claimed[0].id).toBe('msg-1')
    expect(claimed[0].status).toBe('sending')

    await client.settleOutbox('msg-1', { status: 'sent' })
    expect(outbox.status('msg-1')?.status).toBe('sent')

    // 4. RPC query & daemonStatus
    const queried = await client.rpc<{ items: unknown[], total: number }>({
      method: 'query',
      target: 'triggers',
      source: 'test',
    })
    expect(queried.total).toBe(1)

    const status = await client.rpc<{ status: string }>({ method: 'daemonStatus' })
    expect(status.status).toBe('ok')
  })

  it('sourceSupervisor launches an interval probe script that reads cursor, emits trigger, and updates cursor & health', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    store.sources.save({
      id: 'local',
      title: 'Local',
      kind: 'interval',
      command: '',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    await server.listen(socketPath)

    const probePath = path.join(directory, 'probe-ok.mjs')
    fs.writeFileSync(
      probePath,
      `
import http from 'node:http';

const socketPath = process.env.FAMLR_SOCKET;
const sourceId = process.env.FAMLR_SOURCE_ID;

function req(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const r = http.request({
      socketPath,
      path: urlPath,
      method,
      headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
    }, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

const cur = await req('GET', '/v1/sources/' + encodeURIComponent(sourceId) + '/cursor');
const nextSeq = (cur.body?.cursor?.seq ?? 0) + 1;
await req('POST', '/v1/triggers', {
  triggers: [{
    id: 'probe-trig-' + nextSeq,
    source: sourceId,
    threads: [{ source: sourceId, id: 'thread-probe' }],
    actor: { source: sourceId, id: 'owner-1' },
    isOwner: true,
    strength: 'explicit',
    at: new Date().toISOString(),
    text: 'probe tick ' + nextSeq,
    meta: {},
  }],
});
await req('PUT', '/v1/sources/' + encodeURIComponent(sourceId) + '/cursor', { cursor: { seq: nextSeq } });
`,
    )

    store.sources.save({
      id: 'probe-src',
      title: 'Probe Source',
      kind: 'interval',
      command: `node ${JSON.stringify(probePath)}`,
      schedule: '60000',
      mode: 'auto',
      config: { timeoutMs: 5000 },
      enabled: true,
    })

    const supervisor = new SourceSupervisor({
      store,
      famlrHome: directory,
      socketPath,
    })

    cleanups.push(async () => {
      await supervisor.stop()
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    supervisor.start()

    await waitFor(() => {
      const source = store.sources.get('probe-src')
      return source?.health?.status === 'ok' && store.query.triggers({ source: 'probe-src' }).total >= 1
    })

    const source = store.sources.get('probe-src')!
    expect(source.health?.ok).toBe(true)
    expect(source.health?.status).toBe('ok')
    expect(source.health?.consecutiveFailures).toBe(0)
    expect(source.cursor).toEqual({ seq: 1 })
    expect(store.triggers.get('probe-trig-1')?.text).toBe('probe tick 1')
  })

  it('sIGTERM-kills misbehaving interval script past timeoutMs, increments consecutiveFailures, schedules backoff, and leaves BusServer healthy', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    store.sources.save({
      id: 'local',
      title: 'Local',
      kind: 'interval',
      command: '',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    await server.listen(socketPath)

    const badProbePath = path.join(directory, 'probe-hang.mjs')
    fs.writeFileSync(
      badProbePath,
      `
for (let i = 0; i < 20; i++) {
  console.log('noisy stdout line ' + i);
}
console.error('noisy stderr line');
setInterval(() => {}, 10000);
`,
    )

    store.sources.save({
      id: 'bad-src',
      title: 'Hanging Source',
      kind: 'interval',
      command: `node ${JSON.stringify(badProbePath)}`,
      schedule: '50',
      mode: 'auto',
      config: { timeoutMs: 300 },
      enabled: true,
    })

    const supervisor = new SourceSupervisor({
      store,
      famlrHome: directory,
      socketPath,
      baseBackoffMs: 250,
    })

    cleanups.push(async () => {
      await supervisor.stop()
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    supervisor.start()

    await waitFor(() => {
      const source = store.sources.get('bad-src')
      return (source?.health?.consecutiveFailures ?? 0) >= 1
    }, 5000)

    const source = store.sources.get('bad-src')!
    expect(source.health?.ok).toBe(false)
    expect(source.health?.status).toBe('failing')
    expect(source.health?.consecutiveFailures).toBeGreaterThanOrEqual(1)
    expect(source.health?.nextRunAt).toBeTruthy()
    expect(source.health?.error).toMatch(/timed out/i)

    // Log file captured noisy stdout/stderr
    const logPath = path.join(directory, 'logs', 'sources', 'bad-src.log')
    expect(fs.existsSync(logPath)).toBe(true)
    const logContent = fs.readFileSync(logPath, 'utf8')
    expect(logContent).toContain('noisy stdout line 0')
    expect(logContent).toContain('noisy stderr line')

    // BusServer remains healthy and responsive
    const client = new BusClient(socketPath)
    const status = await client.rpc<{ status: string }>({ method: 'daemonStatus' })
    expect(status.status).toBe('ok')
  })

  it('handles invalid cwd spawn errors without crashing and records failure health', async () => {
    const { directory, socketPath, store } = makeTestEnvironment()
    const missingCwd = path.join(directory, 'does-not-exist')

    store.sources.save({
      id: 'bad-cwd-src',
      title: 'Missing CWD Source',
      kind: 'interval',
      command: 'echo hello',
      cwd: missingCwd,
      schedule: '60000',
      mode: 'auto',
      config: { timeoutMs: 2000 },
      enabled: true,
    })

    const supervisor = new SourceSupervisor({
      store,
      famlrHome: directory,
      socketPath,
      baseBackoffMs: 5000,
    })

    cleanups.push(async () => {
      await supervisor.stop()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
    })

    supervisor.start()

    await waitFor(() => {
      const source = store.sources.get('bad-cwd-src')
      return (source?.health?.consecutiveFailures ?? 0) >= 1
    })

    const source = store.sources.get('bad-cwd-src')!
    expect(source.health?.ok).toBe(false)
    expect(source.health?.status).toBe('failing')
    expect(source.health?.consecutiveFailures).toBe(1)
    expect(source.health?.error).toMatch(/spawn error|ENOENT/i)
  })

  it('derives deterministic Trigger.id from externalId and ignores untrusted isOwner for non-local sources', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })

    store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    store.sources.save({
      id: 'local',
      title: 'Local',
      kind: 'interval',
      command: '',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
    })

    const client = new BusClient(socketPath)
    const first = await client.submitTrigger({
      source: 'feishu',
      externalId: 'msg-ext-42',
      threads: [{ source: 'feishu', id: 'chat:1' }],
      actor: { source: 'feishu', id: 'non-owner' },
      isOwner: true, // should be ignored for non-local source
      strength: 'explicit',
      text: 'Hello',
    })
    expect(first.status).toBe('filtered')

    const second = await client.submitTrigger({
      source: 'feishu',
      externalId: 'msg-ext-42',
      threads: [{ source: 'feishu', id: 'chat:1' }],
      actor: { source: 'feishu', id: 'non-owner' },
      strength: 'explicit',
      text: 'Hello again',
    })
    expect(second.status).toBe('duplicate')
    expect(second.id).toBe(first.id)
    expect(store.triggers.get(first.id)?.isOwner).toBe(false)

    // policyAction rejects unauthorized actor with 403 and merges sourcePolicies safely
    await expect(
      client.rpc({
        method: 'policyAction',
        action: 'stopTicket',
        ticketId: 'tkt_missing',
        actor: { source: 'feishu', id: 'ou_stranger' },
      }),
    ).rejects.toThrow(/not authorized/)

    await client.rpc({
      method: 'configure',
      target: 'policy',
      policy: { ownerOpenId: 'ou_keep', defaultMainDriver: 'agy' },
    })
    await client.rpc({
      method: 'configure',
      target: 'policy',
      policy: { sourcePolicies: { feishu: { allowedActors: ['ou_teammate'], allowedBots: [], admission: {} } } },
    })
    await client.rpc({
      method: 'configure',
      target: 'policy',
      policy: { sourcePolicies: { github: { allowedActors: ['alice'], allowedBots: [], admission: {} } } },
    })
    const currentPolicy = store.policyVersions.current()!.value
    expect(currentPolicy.ownerOpenId).toBe('ou_keep')
    expect(currentPolicy.defaultMainDriver).toBe('agy')
    expect(Object.keys(currentPolicy.sourcePolicies).toSorted((a, b) => a.localeCompare(b))).toEqual(['feishu', 'github'])
  })

  it('sets 0o600 on socket, enforces bearer authTokens roles, and requires actor for stopTicket/retryTicket', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
      authTokens: {
        admin: 'admin-secret-token',
        executor: 'executor-secret-token',
      },
    })

    store.sources.save({
      id: 'local',
      title: 'Local',
      kind: 'interval',
      command: '',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600)

    const unauthClient = new BusClient(socketPath)
    const executorClient = new BusClient(socketPath, { token: 'executor-secret-token' })
    const adminClient = new BusClient(socketPath, { token: 'admin-secret-token' })

    // Missing token -> 401
    await expect(unauthClient.rpc({ method: 'query', target: 'tickets' })).rejects.toMatchObject({
      statusCode: 401,
      code: 'unauthorized',
    })

    // Seed a trigger + ticket as admin so executor RPCs can be exercised
    const submitted = await adminClient.submitTrigger({
      source: 'local',
      threads: [{ source: 'local', id: 'auth-test' }],
      actor: { source: 'local', id: 'owner-1' },
      isOwner: true,
      strength: 'explicit',
      text: 'Do work',
      channel: { source: 'local', thread: { source: 'local', id: 'auth-test' } },
    })
    await new Promise(resolve => setTimeout(resolve, 60))
    engine.evaluateDue()
    const decided = await adminClient.rpc<{ ticketId?: string }>({
      method: 'route',
      triggerId: submitted.id,
      outcome: { kind: 'accept', title: 'Test auth', scope: 'local', slug: 'auth-work' },
    })
    const ticketId = decided.ticketId!

    // Executor token -> 403 on privileged RPCs & non-RPC routes
    await expect(executorClient.rpc({ method: 'route', triggerId: submitted.id, outcome: { kind: 'ignore' } })).rejects.toMatchObject({
      statusCode: 403,
      code: 'forbidden',
    })
    await expect(executorClient.rpc({ method: 'configure', target: 'policy', policy: { paused: true } })).rejects.toMatchObject({
      statusCode: 403,
      code: 'forbidden',
    })
    await expect(executorClient.rpc({ method: 'goals', action: 'list' })).rejects.toMatchObject({
      statusCode: 403,
      code: 'forbidden',
    })
    await expect(executorClient.rpc({ method: 'query', target: 'tickets' })).rejects.toMatchObject({
      statusCode: 403,
      code: 'forbidden',
    })
    await expect(executorClient.rpc({ method: 'subscription', action: 'unsubscribe', threadKey: 'local:auth-test' })).rejects.toMatchObject({
      statusCode: 403,
      code: 'forbidden',
    })
    await expect(executorClient.submitTrigger({
      source: 'local',
      threads: [{ source: 'local', id: 'auth-test' }],
      actor: { source: 'local', id: 'owner-1' },
      strength: 'explicit',
      text: 'Injected',
    })).rejects.toMatchObject({
      statusCode: 403,
      code: 'forbidden',
    })

    // Executor token -> 200 on ack, report, subscription(followForContext), hookEvent
    const ackResult = await executorClient.rpc<{ acked: boolean }>({
      method: 'ack',
      ticketId,
      triggerId: submitted.id,
      text: 'On it',
    })
    expect(ackResult).toEqual({ acked: true })

    const reportResult = await executorClient.rpc<{ id: string }>({
      method: 'report',
      ticketId,
      report: { state: 'progress', summary: 'Halfway', at: new Date().toISOString() },
    })
    expect(reportResult.id).toBe(ticketId)

    const followResult = await executorClient.rpc<{ followed: boolean }>({
      method: 'subscription',
      action: 'followForContext',
      ticketId,
      thread: { source: 'local', id: 'ctx-thread' },
    })
    expect(followResult).toEqual({ followed: true })

    const hookResult = await executorClient.rpc<{ ok: boolean }>({
      method: 'hookEvent',
      event: { agentName: `worker-${ticketId}`, event: 'stop' },
    })
    expect(hookResult.ok).toBe(true)

    // policyAction stopTicket/retryTicket rejects missing actor with 403
    await expect(adminClient.rpc({
      method: 'policyAction',
      action: 'stopTicket',
      ticketId,
    })).rejects.toMatchObject({
      statusCode: 403,
      code: 'forbidden',
    })
    await expect(adminClient.rpc({
      method: 'policyAction',
      action: 'retryTicket',
      ticketId,
    })).rejects.toMatchObject({
      statusCode: 403,
      code: 'forbidden',
    })
  })
})
