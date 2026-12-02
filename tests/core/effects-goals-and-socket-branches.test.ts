import type { Ticket } from '../../src/core/index.ts'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import { BusClient, BusError } from '../../src/bus/client.ts'
import { sendLocalMessage } from '../../src/bus/local-chat.ts'
import {
  buildPolicyView,
  Engine,
  followupOwners,
  inheritAssignmentConfig,
  isLiveTicket,
  isWaitingForPerson,
  MemoryRepositories,
  runningAssignment,
  threadKey,
} from '../../src/core/index.ts'
import { key } from '../../src/shared/ids.ts'
import { Later } from '../../src/shared/later.ts'
import { formatLogLine } from '../../src/shared/log.ts'
import { isInQuietHours } from '../../src/shared/policy-utilities.ts'
import { resolveSocketPath } from '../../src/shared/runtime.ts'
import { runCronSourceCli } from '../../src/sources/cron/runner.ts'
import { renderFeishuPromptSummary } from '../../src/sources/feishu-policy.ts'
import { enrichTriggerAttachments } from '../../src/sources/feishu/lark-cli.ts'
import { extractMessageAttachments, shouldLookupRawAttachments } from '../../src/sources/feishu/normalizer-content.ts'
import {
  EffectsQueue,
  openSqliteStore,
  PolicyConfigSchema,
  resolveGoalOrThrow,
  stopChildTicketsInStore,
  updateGoalStatusOffline,
} from '../../src/store/index.ts'
import { Versions } from '../../src/store/versions.ts'
import { SourceSupervisor } from '../../src/supervisor/supervisor.ts'
import { getTicketDetail } from '../../src/web/api-tickets.ts'
import { execCommand } from '../../src/web/http-utilities.ts'

const temporaryDirectories: string[] = []
const activeCleanup: Array<() => Promise<void>> = []

function makeTemporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

function makeTicket(overrides: Partial<Ticket> = {}): Ticket {
  const now = '2026-11-28T10:00:00.000Z'
  return {
    id: 'tkt_1',
    title: 'Test Ticket',
    scope: 'scope',
    slug: 'test-ticket',
    origin: { triggerId: 'trig_0', triggerIds: ['trig_0'] },
    channels: [],
    undelivered: [],
    createdAt: now,
    updatedAt: now,
    assignments: [],
    inputs: [],
    ...overrides,
  }
}

afterEach(async () => {
  delete process.env.FAMLR_BUS_TOKEN
  for (const cleanup of activeCleanup.splice(0)) {
    await cleanup()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('e2e final branch closure (domain model, bus client, supervisor)', () => {
  it('covers all domain model ticket, attention, report, and followupOwners branches', () => {
    expect(isLiveTicket(makeTicket())).toBe(true)
    expect(isLiveTicket(makeTicket({ ended: { reason: 'stopped', byOwner: true, at: '2026-11-28T10:01:00.000Z' } }))).toBe(false)

    expect(inheritAssignmentConfig()).toEqual({})
    expect(inheritAssignmentConfig({
      id: 'a1',
      driver: 'codex',
      model: 'gpt-5',
      state: 'completed',
      cwd: '/tmp',
      createdAt: '2026-11-28T10:00:00.000Z',
      startedAt: '2026-11-28T10:00:00.000Z',
    })).toEqual({ driver: 'codex', model: 'gpt-5' })

    expect(runningAssignment(makeTicket())).toBeUndefined()
    expect(runningAssignment(makeTicket({
      assignments: [{
        id: 'a1',
        driver: 'claude',
        state: 'running',
        cwd: '/tmp',
        createdAt: '2026-11-28T10:00:00.000Z',
        startedAt: '2026-11-28T10:00:00.000Z',
      }],
    }))?.id).toBe('a1')

    expect(isWaitingForPerson(makeTicket({ ended: { reason: 'ready', byOwner: false, at: '2026-11-28T10:00:00.000Z' } }))).toBe(false)
    expect(isWaitingForPerson(makeTicket({
      delivery: { error: 'wait', at: '2026-11-28T10:00:00.000Z' },
    }))).toBe(true)
    expect(isWaitingForPerson(makeTicket({
      attention: { id: 'att_1', question: 'confirm?', at: '2026-11-28T10:00:00.000Z', answeredAt: '' },
    }))).toBe(true)
    expect(isWaitingForPerson(makeTicket({
      attention: { id: 'att_2', question: 'confirm?', at: '2026-11-28T10:00:00.000Z', answeredAt: '2026-11-28T10:01:00.000Z' },
    }))).toBe(false)
    expect(isWaitingForPerson(makeTicket({
      assignments: [{
        id: 'a2',
        driver: 'claude',
        state: 'completed',
        cwd: '/tmp',
        createdAt: '2026-11-28T10:00:00.000Z',
        startedAt: '2026-11-28T10:00:00.000Z',
        report: { state: 'blocked', summary: 'need key', at: '2026-11-28T10:01:00.000Z' },
      }],
    }))).toBe(true)
    expect(isWaitingForPerson(makeTicket({
      assignments: [{
        id: 'a3',
        driver: 'claude',
        state: 'completed',
        cwd: '/tmp',
        createdAt: '2026-11-28T10:00:00.000Z',
        startedAt: '2026-11-28T10:00:00.000Z',
        report: { state: 'ready', summary: 'done', at: '2026-11-28T10:01:00.000Z' },
      }],
      follows: [{ id: 'f1', ref: { source: 'local', id: 'th_f' }, createdAt: '2026-11-28T10:00:00.000Z', closed: false }],
    }))).toBe(true)
    expect(isWaitingForPerson(makeTicket({
      assignments: [{
        id: 'a4',
        driver: 'claude',
        state: 'completed',
        cwd: '/tmp',
        createdAt: '2026-11-28T10:00:00.000Z',
        startedAt: '2026-11-28T10:00:00.000Z',
        report: { state: 'ready', summary: 'done', at: '2026-11-28T10:01:00.000Z' },
      }],
      follows: [{ id: 'f1', ref: { source: 'local', id: 'th_f' }, createdAt: '2026-11-28T10:00:00.000Z', closed: true }],
    }))).toBe(false)

    const repo = new MemoryRepositories()
    repo.tickets.save(makeTicket({ id: 'tkt_live' }))
    repo.tickets.save(makeTicket({ id: 'tkt_ctx' }))
    repo.tickets.save(makeTicket({ id: 'tkt_handback' }))
    repo.tickets.save(makeTicket({ id: 'tkt_stopped', ended: { reason: 'stopped', byOwner: true, at: '2026-11-28T10:00:00.000Z' } }))
    repo.threads.save({
      key: threadKey({ source: 'local', id: 'th_follow' }),
      ref: { source: 'local', id: 'th_follow' },
      createdAt: '2026-11-28T10:00:00.000Z',
      pending: [],
      meta: {},
      subscriptions: ['tkt_live', 'tkt_ctx', 'tkt_handback', 'tkt_stopped'],
      context: ['tkt_ctx'],
    })
    repo.triggers.save({
      id: 'trig_1',
      source: 'local',
      threads: [{ source: 'local', id: 'th_follow' }, { source: 'local', id: 'missing_thread' }],
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      strength: 'explicit',
      human: true,
      at: '2026-11-28T10:00:00.000Z',
      text: 'follow up',
      meta: {},
    })
    repo.triggers.saveDisposition('trig_1', { handbacks: ['tkt_handback'], at: '2026-11-28T10:00:00.000Z' })

    expect(followupOwners({ id: 'trig_1', human: false, threads: [{ source: 'local', id: 'th_follow' }] }, repo)).toEqual([])
    expect(followupOwners({ id: 'trig_1', human: true, threads: [{ source: 'local', id: 'th_follow' }, { source: 'local', id: 'missing_thread' }] }, repo)).toEqual(['tkt_live'])
  })

  it('covers BusClient token resolution, error payloads, and Supervisor interval timeout & disabled sources', async () => {
    const directory = makeTemporaryDirectory('famlr-gap-b3-')
    const runtimeDirectory = path.join(directory, 'runtime')
    fs.mkdirSync(runtimeDirectory, { recursive: true })
    fs.writeFileSync(path.join(runtimeDirectory, 'bus.token'), '   \n', 'utf8')

    const socketPath = path.join(directory, 'raw.sock')
    let mode: 'text-500' | 'empty-400' | 'ok-outbox' = 'text-500'
    const server = http.createServer((_request, response) => {
      if (mode === 'text-500') {
        response.statusCode = 500
        response.end('plain text error')
        return
      }
      if (mode === 'empty-400') {
        response.statusCode = 400
        response.end('{}')
        return
      }
      response.statusCode = 200
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ items: [] }))
    })
    await new Promise<void>(resolve => server.listen(socketPath, resolve))
    activeCleanup.push(async () => new Promise<void>(resolve => server.close(() => resolve())))

    process.env.FAMLR_BUS_TOKEN = 'env-token-123'
    const client = new BusClient(socketPath)
    await expect(client.getCursor('cron')).rejects.toBeInstanceOf(BusError)

    mode = 'empty-400'
    await expect(client.setCursor('cron', {})).rejects.toThrow('HTTP 400')

    mode = 'ok-outbox'
    expect(await client.claimOutbox('feishu', 5, 'th_1')).toEqual([])

    const store = openSqliteStore(path.join(directory, 'state.db'))
    store.sources.save({
      id: 'disabled-src',
      title: 'Disabled',
      kind: 'interval',
      command: 'echo skip',
      schedule: '50',
      mode: 'auto',
      config: {},
      enabled: false,
    })
    store.sources.save({
      id: 'slow-interval',
      title: 'Slow Interval',
      kind: 'interval',
      command: `${process.execPath} -e "setTimeout(() => {}, 500)"`,
      schedule: '50',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    const supervisor = new SourceSupervisor({
      store,
      famlrHome: directory,
      socketPath,
      defaultTimeoutMs: 60,
    })
    supervisor.start()
    activeCleanup.push(async () => {
      await supervisor.stop()
      store.close()
    })
    await new Promise(resolve => setTimeout(resolve, 180))
    const slowSource = store.sources.get('slow-interval')
    expect(slowSource?.health?.ok).toBe(false)
  })

  it('covers EffectsQueue Later/coalescing/non-Error, VersionedStore schema-less, and daemon backoff branches', async () => {
    const directory = makeTemporaryDirectory('famlr-gap-b3-store-')
    const store = openSqliteStore(path.join(directory, 'state.db'))
    let fakeNow = 1000
    const effects = new EffectsQueue(store, { now: () => fakeNow })

    // Coalesce waiting rows + LaterToken return/throw + non-Error throw
    const id1 = effects.enqueue('later.return.token', 'k1', { v: 1 })
    const id1Updated = effects.enqueue('later.return.token', 'k1', { v: 2 })
    expect(id1Updated).toBe(id1)

    effects.handle('later.return.token', async () => Later, { baseDelayMs: 100, maxAttempts: 2 })
    effects.handle('later.return.instance', async () => new Later(50), { baseDelayMs: 100, maxAttempts: 2 })
    effects.handle('later.throw.instance', async () => {
      throw new Later()
    }, { baseDelayMs: 100, maxAttempts: 2 })
    effects.handle('later.throw.delay', async () => {
      throw new Later(40)
    }, { baseDelayMs: 100, maxAttempts: 2 })
    effects.handle('fail.string', async () => {
      throw new Error('string-failure')
    }, { baseDelayMs: 100, maxAttempts: 1 })

    effects.enqueue('later.return.instance', 'k2')
    effects.enqueue('later.throw.instance', 'k3')
    effects.enqueue('later.throw.delay', 'k4')
    effects.enqueue('fail.string', 'k5')

    await effects.drain()
    fakeNow += 500
    const deadRows = store.db.prepare('SELECT key FROM effects WHERE state = ?').all('dead')
    expect(deadRows.some(row => Reflect.get(row, 'key') === 'k5')).toBe(true)

    // Schema-less Versions
    const unvalidated = new Versions<{ count: number }>(store.db, 'custom-scope', {
      atomic: work => store.atomic(work),
    })
    expect(unvalidated.current()).toBeUndefined()
    unvalidated.save({ count: 1 }, 'test')
    expect(unvalidated.current()?.value.count).toBe(1)
    expect(unvalidated.history()).toHaveLength(1)

    // Supervisor daemon backoff + modeOverride off
    store.sources.save({
      id: 'off-src',
      title: 'Off Source',
      kind: 'daemon',
      command: `${process.execPath} -e "process.exit(0)"`,
      mode: 'auto',
      modeOverride: 'off',
      config: {},
      enabled: true,
    })
    store.sources.save({
      id: 'crash-daemon',
      title: 'Crash Daemon',
      kind: 'daemon',
      command: `${process.execPath} -e "process.exit(2)"`,
      mode: 'auto',
      config: {},
      enabled: true,
    })
    const supervisor = new SourceSupervisor({
      store,
      famlrHome: directory,
      socketPath: path.join(directory, 'unused.sock'),
      baseBackoffMs: 25,
      maxBackoffMs: 50,
    })
    supervisor.start()
    activeCleanup.push(async () => {
      await supervisor.stop()
      store.close()
    })
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(store.sources.get('crash-daemon')?.health?.consecutiveFailures ?? 0).toBeGreaterThanOrEqual(1)
  })

  it('covers shared ids, timezone quiet hours, command ENOENT, and goal offline branches', async () => {
    expect(key('')).toMatch(/^[0-9a-f]{16}$/)
    expect(key('!!!')).toMatch(/^[0-9a-f]{16}$/)
    expect(isInQuietHours('2026-01-01T02:00:00Z', {
      start: '09:00',
      end: '18:00',
      timezone: 'Asia/Shanghai',
    })).toBe(true)

    const missingCommandResult = await execCommand('__nonexistent_famlr_cmd__', [])
    expect(missingCommandResult.exitCode).toBe(1)
    expect(missingCommandResult.stdout).toBe('')

    const directory = makeTemporaryDirectory('famlr-e2e-goal-branches-')
    const store = openSqliteStore(path.join(directory, 'famlr.db'))
    activeCleanup.push(async () => {
      store.close()
    })

    expect(() => resolveGoalOrThrow(store, 'missing-goal')).toThrow('Unknown goal')

    const now = '2026-11-28T10:00:00.000Z'
    const localSource = 'local'
    const goal = store.goals.create({
      id: 'goal_branch_1',
      title: 'Branch Goal',
      slug: 'branch-goal',
      status: 'active',
      wikiPath: 'goals/branch-goal.md',
      channel: { source: localSource, thread: { source: localSource, id: 'local-1' } },
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
    })
    store.tickets.save(makeTicket({ id: 'tkt_other_goal', goalId: 'goal_other' }))
    store.tickets.save(makeTicket({
      id: 'tkt_already_ended',
      goalId: goal.id,
      ended: { reason: 'ready', at: now, byOwner: true },
    }))
    store.tickets.save(makeTicket({
      id: 'tkt_open_child',
      goalId: goal.id,
      assignments: [
        {
          id: 'asgn_done',
          state: 'cancelled',
          createdAt: now,
        },
        {
          id: 'asgn_open',
          state: 'queued',
          createdAt: now,
        },
      ],
    }))

    const stopped = stopChildTicketsInStore({
      store,
      goalId: goal.id,
      reason: 'cascade stop',
      nowIso: now,
    })
    expect(stopped).toEqual(['tkt_open_child'])

    const reactivated = updateGoalStatusOffline({
      store,
      idOrSlug: goal.id,
      status: 'active',
    })
    expect(reactivated.goal.status).toBe('active')
    expect(reactivated.stoppedTicketIds).toEqual([])

    expect(formatLogLine('comp', 'evt', { omitted: undefined })).toContain('[comp] evt\n')
    expect(formatLogLine('comp', 'evt')).toContain('[comp] evt\n')

    const savedHome = process.env.FAMLR_HOME
    const savedSocket = process.env.FAMLR_SOCKET
    process.env.FAMLR_HOME = directory
    process.env.FAMLR_SOCKET = path.join(directory, 'missing-cron.sock')
    activeCleanup.push(async () => {
      if (savedHome === undefined) {
        delete process.env.FAMLR_HOME
      }
      else {
        process.env.FAMLR_HOME = savedHome
      }
      if (savedSocket === undefined) {
        delete process.env.FAMLR_SOCKET
      }
      else {
        process.env.FAMLR_SOCKET = savedSocket
      }
    })
    await expect(runCronSourceCli([])).rejects.toThrow()

    const ticketWithCwd = makeTicket({
      id: 'tkt_with_cwd',
      assignments: [{
        id: 'asgn_cwd',
        state: 'running',
        cwd: directory,
        createdAt: now,
      }],
    })
    const stubClient = {
      rpc: async <T = unknown>(request: Record<string, unknown>): Promise<T> => {
        if (request.target === 'trace') {
          throw new Error('trace unavailable')
        }
        return ticketWithCwd as T
      },
    }
    const detail = await getTicketDetail({ client: stubClient, famlrHome: directory }, 'tkt_with_cwd')
    expect(detail.worktreePath).toBe(directory)
    expect(detail.traces).toEqual([])

    // Regression: resolveSocketPath isolates explicit famlrHome from inherited FAMLR_SOCKET
    const isolatedHome = path.join(directory, 'isolated-home')
    const liveHome = path.join(directory, 'live-home')
    expect(resolveSocketPath(isolatedHome, path.join(directory, 'explicit.sock'), {
      FAMLR_SOCKET: path.join(liveHome, 'famlr.sock'),
    })).toBe(path.join(directory, 'explicit.sock'))
    expect(resolveSocketPath(isolatedHome, undefined, {
      FAMLR_HOME: liveHome,
      FAMLR_SOCKET: path.join(liveHome, 'famlr.sock'),
    })).toBe(path.join(isolatedHome, 'famlr.sock'))
    expect(resolveSocketPath(isolatedHome, undefined, {
      FAMLR_HOME: liveHome,
      FAMLR_SOCKET: path.join(isolatedHome, 'custom.sock'),
    })).toBe(path.join(isolatedHome, 'custom.sock'))
    expect(resolveSocketPath(isolatedHome, undefined, {
      FAMLR_HOME: isolatedHome,
      FAMLR_SOCKET: path.join(liveHome, 'override.sock'),
    })).toBe(path.join(liveHome, 'override.sock'))

    // Regression: sendLocalMessage({ bindThread: false }) & Engine createFromTrigger keep thread unbound
    const submittedTriggers: Array<{ meta?: Record<string, unknown> }> = []
    const localStubClient: Parameters<typeof sendLocalMessage>[0] = {
      submitTrigger: async (trigger) => {
        submittedTriggers.push({ meta: trigger.meta })
        return { id: 'trig_local_1', status: 'stored' }
      },
    }
    await sendLocalMessage(localStubClient, 'hello main', {
      threadId: 'web-main',
      waitTimeoutMs: 0,
      bindThread: false,
    })
    expect(submittedTriggers[0]?.meta).toEqual({ bindThread: false })

    const repo = new MemoryRepositories()
    const evalQueue: string[] = []
    const engine = new Engine({
      repo,
      policy: buildPolicyView(
        PolicyConfigSchema.parse({}),
        new Map([[localSource, {
          id: localSource,
          title: 'Local',
          kind: 'builtin',
          command: '',
          enabled: true,
          mode: 'auto',
          config: {},
        }]]),
      ),
      assessor: {
        enqueue: (candidate) => {
          evalQueue.push(candidate.evalId)
        },
        cancel: () => {},
        isBusy: () => false,
      },
      executor: { startTicket: () => {}, deliverInputs: () => {}, resumeTicket: () => {}, stopTicket: () => {} },
      outbox: { enqueue: () => {} },
      now: () => '2026-11-29T05:00:00.000Z',
      config: { evalWindowMs: 0 },
    })
    const localReference = { source: localSource, id: 'web-main-unbound' }
    engine.receive({
      id: 'trig_unbound_1',
      source: localSource,
      threads: [localReference],
      actor: { source: localSource, id: 'owner' },
      isOwner: true,
      strength: 'explicit',
      at: '2026-11-29T05:00:00.000Z',
      text: 'spawn worker without hijacking thread',
      channel: { source: localSource, thread: localReference },
      meta: { bindThread: false },
    })
    engine.evaluateDue()
    const dec = engine.decide('trig_unbound_1', {
      kind: 'accept',
      title: 'Unbound Ticket',
      scope: 'repo',
    })
    expect(evalQueue.length).toBeGreaterThan(0)
    expect(dec.kind).toBe('accept')
    expect(repo.tickets.get(dec.ticketId!)?.channels).toHaveLength(1)
    expect(repo.threads.get(threadKey(localReference))?.subscriptions).toEqual([])

    // Feishu _rawAttachmentLookup E2E branch coverage (PR #33)
    const feishuSource = 'feishu'
    const rawLookupTrigger = {
      id: 'trig_raw_att_1',
      source: feishuSource,
      threads: [{ source: feishuSource, id: 'chat_1' }],
      actor: { source: feishuSource, id: 'ou_1' },
      isOwner: true,
      strength: 'explicit' as const,
      at: '2026-11-29T05:00:00.000Z',
      text: 'raw image',
      meta: { messageId: 'om_raw_1', _rawAttachmentLookup: true },
    }
    const failRunner = {
      larkCliProfile: 'prof_1',
      exec: async () => {
        await Promise.resolve()
        return { exitCode: 1, stdout: '', stderr: 'boom' }
      },
    }
    const failEnriched = await enrichTriggerAttachments(failRunner, directory, rawLookupTrigger)
    expect(failEnriched.meta._rawAttachmentLookup).toBeUndefined()

    const emptyRunner = {
      exec: async () => {
        await Promise.resolve()
        return { exitCode: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' }
      },
    }
    const emptyEnriched = await enrichTriggerAttachments(emptyRunner, directory, rawLookupTrigger)
    expect(emptyEnriched.meta._rawAttachmentLookup).toBeUndefined()

    const throwRunner = {
      exec: async () => {
        await Promise.resolve()
        throw new Error('exec throw')
      },
    }
    const throwEnriched = await enrichTriggerAttachments(throwRunner, directory, rawLookupTrigger)
    expect(throwEnriched.meta._rawAttachmentLookup).toBeUndefined()

    const okRunner = {
      larkCliProfile: 'prof_2',
      exec: async (arguments_: string[], options?: { cwd?: string }) => {
        await Promise.resolve()
        if (arguments_[0] === 'api') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              data: {
                items: [{
                  msg_type: 'image',
                  body: { content: JSON.stringify({ image_key: 'img_raw_1' }) },
                }],
              },
            }),
            stderr: '',
          }
        }
        const outIndex = arguments_.indexOf('--output')
        if (outIndex !== -1 && arguments_[outIndex + 1] !== undefined) {
          const targetPath = path.resolve(options?.cwd ?? directory, arguments_[outIndex + 1])
          fs.mkdirSync(path.dirname(targetPath), { recursive: true })
          fs.writeFileSync(targetPath, 'pngdata', 'utf8')
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' }
      },
    }
    const okEnriched = await enrichTriggerAttachments(okRunner, directory, rawLookupTrigger)
    expect(Array.isArray(okEnriched.meta.attachments)).toBe(true)

    const postType = 'post'
    expect(shouldLookupRawAttachments({
      message: {},
      messageType: 'image',
      rawText: '',
      attachments: [],
    })).toBe(true)
    expect(shouldLookupRawAttachments({
      message: {},
      messageType: postType,
      rawText: '![alt](https://example.com/a.png)',
      attachments: [],
    })).toBe(true)
    expect(shouldLookupRawAttachments({
      message: {},
      messageType: postType,
      rawText: 'plain text',
      attachments: [],
    })).toBe(false)

    const postAttachments = extractMessageAttachments({
      body: {
        content: JSON.stringify({
          content: [[
            null,
            { tag: 'img' },
            { tag: 'media' },
            { tag: 'img', image_key: 'img_post_1' },
            { tag: 'media', file_key: 'fk_post_1', file_name: 'clip.mp4' },
            { tag: 'text', text: 'hi' },
          ]],
        }),
      },
    }, 'om_post_1', { messageType: postType, larkCliProfile: 'prof_post' })
    expect(postAttachments).toHaveLength(2)

    expect(renderFeishuPromptSummary({
      id: feishuSource,
      enabled: false,
      config: { larkCliProfile: 'prof_summary' },
    })).toEqual([])
    const promptSummary = renderFeishuPromptSummary({
      id: feishuSource,
      enabled: true,
      config: {
        larkCliProfile: 'prof_summary',
        directMessages: true,
        otherChats: 'off',
        chats: { oc_summary_1: { name: 'Ops Group', mode: 'all_messages' } },
      },
    })
    expect(promptSummary).toEqual([
      '- feishuScope: directMessages=true, otherChats=off',
      '- feishuChats: Ops Group(oc_summary_1): all_messages',
    ])
    expect(promptSummary.some(line => line.includes('lark-cli'))).toBe(false)
  })
})
