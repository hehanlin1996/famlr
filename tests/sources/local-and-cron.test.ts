import type { AssessorPort, DomainEvent, ExecutorPort } from '../../src/core/index.ts'
import type { SourceRecord } from '../../src/store/index.ts'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { BusServer } from '../../src/bus/server.ts'
import { buildPolicyView, Engine } from '../../src/core/index.ts'
import { pruneExpiredAttachments } from '../../src/daemon/daemon.ts'
import { noticeFromDomainEvent } from '../../src/daemon/notices.ts'
import { createMcpTools } from '../../src/mcp/tools.ts'
import {
  CronSourceConfigSchema,
  DEFAULT_MEMORY_UPKEEP_JOB,
  runCronSourceCli,
  runCronTick,
  scheduleWaitingWakeup,
} from '../../src/sources/cron.ts'
import { runLocalOutboxDrainer, sendLocalMessage } from '../../src/sources/local.ts'
import {
  DEFAULT_MEMORY_UPKEEP_PROMPT,
  DurableOutbox,
  migrateMemoryUpkeepPrompt,
  openSqliteStore,
  PolicyConfigSchema,
  PREVIOUS_MEMORY_UPKEEP_PROMPTS,

} from '../../src/store/index.ts'

function makeTestEnvironment(onEvent?: (event: DomainEvent, store: ReturnType<typeof openSqliteStore>) => void) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-sources-test-'))
  const databasePath = path.join(directory, 'famlr.db')
  const socketPath = path.join(os.tmpdir(), `famlr-src-${randomUUID().slice(0, 8)}.sock`)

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
    events: event => onEvent?.(event, store),
  })

  return { directory, socketPath, store, outbox, engine, getPolicyView }
}

describe('local & cron sources', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const function_ = cleanups.pop()!
      await function_()
    }
  })

  it('sendLocalMessage posts an isOwner: true trigger on local channel and resolves with reply from DurableOutbox', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    store.sources.save({
      id: 'local',
      title: 'Local CLI',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const client = new BusClient(socketPath)

    // Simulate Main replying shortly after trigger arrives
    const sendPromise = sendLocalMessage(client, 'check status', {
      threadId: 'cli-thread-1',
      waitTimeoutMs: 2000,
      pollIntervalMs: 20,
    })

    // Wait briefly for trigger to be stored, then enqueue a reply via DurableOutbox / Bus RPC
    await new Promise(r => setTimeout(r, 60))
    const storedTriggers = store.query.triggers({ source: 'local' })
    expect(storedTriggers.items).toHaveLength(1)
    expect(storedTriggers.items[0].isOwner).toBe(true)
    expect(storedTriggers.items[0].source).toBe('local')

    await client.rpc({
      method: 'reply',
      request: {
        channel: {
          source: 'local',
          thread: { source: 'local', id: 'cli-thread-1' },
          replyTo: storedTriggers.items[0].id,
        },
        purpose: 'direct_reply',
        text: 'All systems nominal.',
        idempotencyKey: 'local-reply-1',
      },
    })

    const result = await sendPromise
    expect(result.triggerId).toBe(storedTriggers.items[0].id)
    expect(result.replies).toEqual(['All systems nominal.'])
    expect(outbox.status('local-reply-1')?.status).toBe('sent')

    // Drainer returns empty when nothing is pending
    const extra = await runLocalOutboxDrainer(client, {
      threadId: 'cli-thread-1',
      timeoutMs: 50,
      pollIntervalMs: 15,
    })
    expect(extra).toEqual([])
  })

  it('runLocalOutboxDrainer filters by threadId without claiming or incrementing attempts on concurrent local threads', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    store.sources.save({
      id: 'local',
      title: 'Local CLI',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const client = new BusClient(socketPath)

    await client.rpc({
      method: 'reply',
      request: {
        channel: { source: 'local', thread: { source: 'local', id: 'thB' } },
        purpose: 'direct_reply',
        text: 'reply for B',
        idempotencyKey: 'msg-thB',
      },
    })
    await client.rpc({
      method: 'reply',
      request: {
        channel: { source: 'local', thread: { source: 'local', id: 'thA' } },
        purpose: 'direct_reply',
        text: 'reply for A',
        idempotencyKey: 'msg-thA',
      },
    })

    const repliesA = await runLocalOutboxDrainer(client, {
      threadId: 'thA',
      timeoutMs: 500,
      pollIntervalMs: 15,
    })
    expect(repliesA).toEqual(['reply for A'])
    expect(outbox.status('msg-thA')?.status).toBe('sent')

    // thB must remain untouched: still pending with 0 attempts
    const rowB = outbox.status('msg-thB')
    expect(rowB?.status).toBe('pending')
    expect(rowB?.attempts).toBe(0)

    const repliesB = await runLocalOutboxDrainer(client, {
      threadId: 'thB',
      timeoutMs: 500,
      pollIntervalMs: 15,
    })
    expect(repliesB).toEqual(['reply for B'])
    expect(outbox.status('msg-thB')?.status).toBe('sent')
  })

  it('runCronTick coalesces 3-day downtime to 1 trigger, persists lastTriggeredAt, and skips heartbeat during quietHours', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()

    // Configure quietHours 23:00 - 07:00 UTC
    store.policyVersions.save(
      PolicyConfigSchema.parse({
        ownerOpenId: 'owner-1',
        quietHours: { start: '23:00', end: '07:00', timezone: 'UTC' },
      }),
      'test',
    )

    const config = CronSourceConfigSchema.parse({
      jobs: [
        {
          id: 'daily-upkeep',
          kind: 'cron',
          expr: '0 2 * * *',
          timezone: 'UTC',
          prompt: 'Run daily upkeep',
          catchUpWindowMs: 86_400_000,
          respectQuietHours: false,
          silentUpkeep: true,
        },
        {
          id: 'hb',
          kind: 'heartbeat',
          intervalMs: 1_800_000,
          prompt: 'Heartbeat check',
          respectQuietHours: true,
        },
      ],
    })

    store.sources.save({
      id: 'cron',
      title: 'Cron & Heartbeat',
      kind: 'interval',
      command: '',
      schedule: '60000',
      mode: 'auto',
      config,
      enabled: true,
      // Simulate last triggered 3 days ago
      cursor: {
        jobs: {
          'daily-upkeep': { lastTriggeredAt: '2026-11-23T02:00:00.000Z' },
          'hb': { lastTriggeredAt: '2026-11-23T02:00:00.000Z' },
        },
      },
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const client = new BusClient(socketPath)

    // 1. Tick at 05:00 UTC (inside quietHours 23:00-07:00):
    //    - daily-upkeep missed 3 days (Nov 24, 25, 26 at 02:00), coalesced to 1 trigger (Nov 26 02:00 is 3h ago <= 24h)
    //    - hb respects quietHours -> skipped!
    const t1 = new Date('2026-11-26T05:00:00.000Z')
    const count1 = await runCronTick(client, t1)
    expect(count1).toBe(1)

    const triggersAfter1 = store.query.triggers({ source: 'cron' })
    expect(triggersAfter1.total).toBe(1)
    expect(triggersAfter1.items[0].text).toBe('Run daily upkeep')
    expect(triggersAfter1.items[0].meta).toMatchObject({
      jobId: 'daily-upkeep',
      silentUpkeep: true,
    })

    // 2. Immediate second tick at same time emits 0 triggers because lastTriggeredAt was persisted
    const count2 = await runCronTick(client, t1)
    expect(count2).toBe(0)

    // 3. Tick at 08:00 UTC (outside quietHours): heartbeat now fires
    const t3 = new Date('2026-11-26T08:00:00.000Z')
    const count3 = await runCronTick(client, t3)
    expect(count3).toBe(1)

    const triggersAfter3 = store.query.triggers({ source: 'cron' })
    expect(triggersAfter3.total).toBe(2)
    expect(triggersAfter3.items.map(t => t.text)).toContain('Heartbeat check')
  })

  it('handles one-shot at jobs: fires within catchUpWindowMs once and marks done; expires older ones without firing', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()

    const config = CronSourceConfigSchema.parse({
      jobs: [
        {
          id: 'at-recent',
          kind: 'at',
          at: '2026-11-26T09:30:00.000Z',
          prompt: 'Recent one-shot reminder',
          catchUpWindowMs: 3_600_000, // 1h
          respectQuietHours: false,
        },
        {
          id: 'at-stale',
          kind: 'at',
          at: '2026-11-25T00:00:00.000Z',
          prompt: 'Stale one-shot reminder',
          catchUpWindowMs: 3_600_000, // 1h
          respectQuietHours: false,
        },
      ],
    })

    store.sources.save({
      id: 'cron',
      title: 'Cron',
      kind: 'interval',
      command: '',
      schedule: '60000',
      mode: 'auto',
      config,
      enabled: true,
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const client = new BusClient(socketPath)
    const now = new Date('2026-11-26T10:00:00.000Z')

    const emitted = await runCronTick(client, now)
    expect(emitted).toBe(1)

    const triggers = store.query.triggers({ source: 'cron' })
    expect(triggers.total).toBe(1)
    expect(triggers.items[0].text).toBe('Recent one-shot reminder')

    const cursor = (await client.getCursor('cron')) as {
      jobs: Record<string, { status?: string }>
    }
    expect(cursor.jobs['at-recent']?.status).toBe('completed')
    expect(cursor.jobs['at-stale']?.status).toBe('expired')

    // Second tick does not re-fire either job
    expect(await runCronTick(client, new Date('2026-11-26T10:05:00.000Z'))).toBe(0)
  })

  it('seeds default 0 2 * * * nightly Git-committed Memory Upkeep job when cron config has no jobs', async () => {
    expect(DEFAULT_MEMORY_UPKEEP_JOB.expr).toBe('0 2 * * *')
    expect(DEFAULT_MEMORY_UPKEEP_JOB.silentUpkeep).toBe(true)
    expect(DEFAULT_MEMORY_UPKEEP_JOB.prompt).toMatch(/git/i)
    expect(DEFAULT_MEMORY_UPKEEP_JOB.prompt).toMatch(/memory|wiki/i)

    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    store.sources.save({
      id: 'cron',
      title: 'Cron',
      kind: 'interval',
      command: '',
      schedule: '60000',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const client = new BusClient(socketPath)
    const emitted = await runCronTick(client, new Date('2026-11-26T02:05:00.000Z'))
    expect(emitted).toBe(1)

    const triggers = store.query.triggers({ source: 'cron' })
    expect(triggers.total).toBe(1)
    expect(triggers.items[0].meta).toMatchObject({
      jobId: DEFAULT_MEMORY_UPKEEP_JOB.id,
      silentUpkeep: true,
    })
  })

  it('idempotently migrates untouched previous memory-upkeep prompt on store open and preserves custom prompts', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-cron-migrate-'))
    const databasePath = path.join(directory, 'state.db')
    cleanups.push(() => {
      fs.rmSync(directory, { recursive: true, force: true })
    })

    // Seed an existing state.db with the untouched v0.2 default prompt
    const initialStore = openSqliteStore(databasePath)
    initialStore.sources.save({
      id: 'cron',
      title: 'Built-in Cron & Heartbeat',
      kind: 'interval',
      command: 'famlr internal source-cron',
      schedule: '60000',
      mode: 'auto',
      enabled: true,
      config: {
        jobs: [
          {
            ...DEFAULT_MEMORY_UPKEEP_JOB,
            prompt: PREVIOUS_MEMORY_UPKEEP_PROMPTS[0],
          },
        ],
      },
    })
    initialStore.close()

    // Re-opening state.db migrates the untouched default prompt to v0.3
    const migratedStore = openSqliteStore(databasePath)
    const migratedCron = migratedStore.sources.get('cron')
    const migratedJobs = (migratedCron?.config.jobs ?? []) as Array<{ id: string, prompt: string }>
    expect(migratedJobs[0].prompt).toBe(DEFAULT_MEMORY_UPKEEP_PROMPT)
    expect(migrateMemoryUpkeepPrompt(migratedStore.sources)).toEqual({ migrated: false })

    // Custom user prompt is preserved across re-opens
    const customPrompt = 'Custom user upkeep instructions: only summarize PRs.'
    migratedStore.sources.save({
      ...migratedCron!,
      config: {
        jobs: [{ ...DEFAULT_MEMORY_UPKEEP_JOB, prompt: customPrompt }],
      },
    })
    migratedStore.close()

    const customStore = openSqliteStore(databasePath)
    const customCron = customStore.sources.get('cron')
    const customJobs = (customCron?.config.jobs ?? []) as Array<{ id: string, prompt: string }>
    expect(customJobs[0].prompt).toBe(customPrompt)
    customStore.close()
  })

  it('pruneExpiredAttachments removes YYYY-MM-DD directories older than retentionDays while preserving recent, non-date, and missing roots', () => {
    const famlrHome = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-attachments-prune-'))
    cleanups.push(() => {
      fs.rmSync(famlrHome, { recursive: true, force: true })
    })

    const nowMs = Date.parse('2026-11-28T12:00:00.000Z')

    // Missing attachments/ directory is handled cleanly
    expect(pruneExpiredAttachments(famlrHome, { nowMs })).toEqual([])

    const attachmentsDirectory = path.join(famlrHome, 'attachments')
    const expiredDirectory = path.join(attachmentsDirectory, '2026-11-20', 'om_expired') // 8 days old
    const boundaryDirectory = path.join(attachmentsDirectory, '2026-11-21', 'om_boundary') // 7 days old
    const recentDirectory = path.join(attachmentsDirectory, '2026-11-22', 'om_recent') // 6 days old
    const todayDirectory = path.join(attachmentsDirectory, '2026-11-28', 'om_today') // today
    const nonDateDirectory = path.join(attachmentsDirectory, 'custom-keep')
    const invalidDateDirectory = path.join(attachmentsDirectory, '2026-02-30')

    for (const targetDirectory of [
      expiredDirectory,
      boundaryDirectory,
      recentDirectory,
      todayDirectory,
      nonDateDirectory,
      invalidDateDirectory,
    ]) {
      fs.mkdirSync(targetDirectory, { recursive: true })
      fs.writeFileSync(path.join(targetDirectory, 'sample.bin'), 'data', 'utf8')
    }
    const strayFile = path.join(attachmentsDirectory, '2000-01-01')
    fs.writeFileSync(strayFile, 'not a directory', 'utf8')

    const removed = pruneExpiredAttachments(famlrHome, { nowMs })
    expect(removed).toEqual(['2026-11-20'])
    expect(fs.existsSync(path.join(attachmentsDirectory, '2026-11-20'))).toBe(false)
    expect(fs.existsSync(boundaryDirectory)).toBe(true)
    expect(fs.existsSync(recentDirectory)).toBe(true)
    expect(fs.existsSync(todayDirectory)).toBe(true)
    expect(fs.existsSync(nonDateDirectory)).toBe(true)
    expect(fs.existsSync(invalidDateDirectory)).toBe(true)
    expect(fs.existsSync(strayFile)).toBe(true)
  })

  it('runCronTick prunes expired attachments when memory-upkeep triggers', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    store.sources.save({
      id: 'cron',
      title: 'Cron',
      kind: 'interval',
      command: '',
      schedule: '60000',
      mode: 'auto',
      config: {
        jobs: [DEFAULT_MEMORY_UPKEEP_JOB],
      },
      enabled: true,
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const oldAttachmentDirectory = path.join(directory, 'attachments', '2026-11-10', 'om_old')
    const todayAttachmentDirectory = path.join(directory, 'attachments', '2026-11-26', 'om_today')
    fs.mkdirSync(oldAttachmentDirectory, { recursive: true })
    fs.mkdirSync(todayAttachmentDirectory, { recursive: true })

    const client = new BusClient(socketPath)
    const emitted = await runCronTick(client, new Date('2026-11-26T02:05:00.000Z'), directory)
    expect(emitted).toBe(1)
    expect(fs.existsSync(path.join(directory, 'attachments', '2026-11-10'))).toBe(false)
    expect(fs.existsSync(todayAttachmentDirectory)).toBe(true)
  })

  it('probeCommand skips trigger on SILENT, empty, or non-zero exit and emits with probeOutput on change', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    store.sources.save({
      id: 'cron',
      title: 'Built-in Cron & Heartbeat',
      kind: 'interval',
      command: 'famlr internal source-cron',
      schedule: '60000',
      mode: 'auto',
      enabled: true,
      config: {
        jobs: [
          {
            id: 'probe-silent',
            kind: 'cron',
            enabled: true,
            expr: '*/5 * * * *',
            prompt: 'Check PR status',
            respectQuietHours: false,
            probeCommand: 'echo SILENT',
          },
          {
            id: 'probe-fail',
            kind: 'cron',
            enabled: true,
            expr: '*/5 * * * *',
            prompt: 'Check CI status',
            respectQuietHours: false,
            probeCommand: 'exit 1',
          },
          {
            id: 'probe-wake',
            kind: 'cron',
            enabled: true,
            expr: '*/5 * * * *',
            prompt: 'Check release',
            respectQuietHours: false,
            probeCommand: 'echo "PR #42 merged"',
          },
        ],
      },
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const client = new BusClient(socketPath)
    const emitted = await runCronTick(client, new Date('2026-11-26T10:05:10.000Z'))
    expect(emitted).toBe(1)

    const triggers = store.query.triggers({ source: 'cron' })
    expect(triggers.total).toBe(1)
    expect(triggers.items[0].meta).toMatchObject({
      jobId: 'probe-wake',
      probeOutput: 'PR #42 merged',
    })
    expect(triggers.items[0].text).toContain('PR #42 merged')
  })

  it('scheduleWaitingWakeup pairs a waiting ticket with an at wakeup cron job carrying ticketId and goalId', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    store.sources.save({
      id: 'cron',
      title: 'Built-in Cron & Heartbeat',
      kind: 'interval',
      command: 'famlr internal source-cron',
      schedule: '60000',
      mode: 'auto',
      enabled: true,
      config: { jobs: [] },
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const client = new BusClient(socketPath)
    const job = await scheduleWaitingWakeup(client, {
      ticketId: 'ticket_wait_1',
      goalId: 'goal_1',
      at: '2026-11-26T10:05:00.000Z',
      respectQuietHours: false,
    })
    expect(job.kind).toBe('at')
    expect(job.meta).toMatchObject({
      ticketId: 'ticket_wait_1',
      goalId: 'goal_1',
      wakeupReason: 'waiting_timeout',
    })

    const emittedEarly = await runCronTick(client, new Date('2026-11-26T10:04:00.000Z'))
    expect(emittedEarly).toBe(0)

    const emittedDue = await runCronTick(client, new Date('2026-11-26T10:05:30.000Z'))
    expect(emittedDue).toBe(1)

    const triggers = store.query.triggers({ source: 'cron' })
    expect(triggers.total).toBe(1)
    expect(triggers.items[0].meta).toMatchObject({
      ticketId: 'ticket_wait_1',
      goalId: 'goal_1',
      wakeupReason: 'waiting_timeout',
    })
  })

  it('famlr_report with silent: true records report without generating a Main notice or Outbox delivery', async () => {
    const observedNotices: Array<{ key: string, text: string }> = []
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment((event, databaseStore) => {
      const notice = noticeFromDomainEvent(event, databaseStore)
      if (notice) {
        observedNotices.push(notice)
      }
    })

    store.sources.save({
      id: 'local',
      title: 'Local CLI',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    engine.receive({
      id: 'trig_silent_1',
      source: 'local',
      threads: [{ source: 'local', id: 'cli-silent' }],
      actor: { source: 'local', id: 'owner-1' },
      isOwner: true,
      strength: 'explicit',
      at: '2026-11-26T10:00:00.000Z',
      text: 'Run silent check',
      channel: { source: 'local', thread: { source: 'local', id: 'cli-silent' } },
      meta: { silentUpkeep: true },
    })
    await new Promise(resolve => setTimeout(resolve, 60))
    engine.evaluateDue()
    const decision = engine.decide('trig_silent_1', {
      kind: 'accept',
      title: 'Silent Check',
      scope: 'Check',
    })
    const ticketId = decision.ticketId!
    expect(store.tickets.get(ticketId)!.silentWhenReady).toBe(true)
    const assignmentId = store.tickets.get(ticketId)!.assignments[0].id
    engine.assignmentStarted(ticketId, assignmentId)

    const client = new BusClient(socketPath)
    const tools = createMcpTools({ client, role: 'executor', ticketId })
    expect(tools.some(tool => tool.name === 'famlr_report')).toBe(false)
    const completeTool = tools.find(tool => tool.name === 'famlr_complete')!
    await completeTool.handler({
      outcome: 'ready',
      summary: 'No changes detected',
    })

    const updatedTicket = store.tickets.get(ticketId)!
    expect(updatedTicket.ended?.reason).toBe('ready')
    expect(observedNotices).toHaveLength(0)
    expect(outbox.list().total).toBe(0)

    // Internal report RPC with silent: true also suppresses Main notice and Outbox delivery
    engine.receive({
      id: 'trig_silent_2',
      source: 'local',
      threads: [{ source: 'local', id: 'cli-silent-2' }],
      actor: { source: 'local', id: 'owner-1' },
      isOwner: true,
      strength: 'explicit',
      at: '2026-11-26T10:01:00.000Z',
      text: 'Run second silent check',
      channel: { source: 'local', thread: { source: 'local', id: 'cli-silent-2' } },
      meta: {},
    })
    await new Promise(resolve => setTimeout(resolve, 60))
    engine.evaluateDue()
    const decision2 = engine.decide('trig_silent_2', {
      kind: 'accept',
      title: 'Silent RPC Check',
      scope: 'Check RPC silent flag',
      deliveryMode: 'main_review',
    })
    const ticketId2 = decision2.ticketId!
    engine.assignmentStarted(ticketId2, store.tickets.get(ticketId2)!.assignments[0].id)
    await client.rpc({
      method: 'report',
      ticketId: ticketId2,
      report: {
        state: 'ready',
        summary: 'Silent via internal report RPC',
        silent: true,
        at: '2026-11-26T10:02:00.000Z',
      },
    })
    const updatedTicket2 = store.tickets.get(ticketId2)!
    expect(updatedTicket2.ended?.reason).toBe('ready')
    expect(updatedTicket2.assignments[0].report?.silent).toBe(true)
    expect(observedNotices).toHaveLength(0)
    expect(outbox.list().total).toBe(0)
  })

  it('runCronSourceCli returns 0 even when triggers are emitted', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    const dueTimeIso = new Date(Date.now() - 1000).toISOString()
    store.sources.save({
      id: 'cron',
      title: 'Cron',
      kind: 'interval',
      command: 'famlr internal source-cron',
      mode: 'auto',
      config: CronSourceConfigSchema.parse({
        jobs: [
          {
            id: 'always-due',
            kind: 'at',
            at: dueTimeIso,
            prompt: 'Due job',
            catchUpWindowMs: 3_600_000,
          },
        ],
      }),
      enabled: true,
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const previousHome = process.env.FAMLR_HOME
    process.env.FAMLR_HOME = directory
    try {
      const exitCode = await runCronSourceCli(['--socket', socketPath])
      expect(exitCode).toBe(0)
      expect(store.query.triggers().total).toBe(1)
    }
    finally {
      if (previousHome === undefined) {
        delete process.env.FAMLR_HOME
      }
      else {
        process.env.FAMLR_HOME = previousHome
      }
    }
  })
})
