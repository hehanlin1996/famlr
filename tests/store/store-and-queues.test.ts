import type { Decision, Goal, OutboundMessage, Thread, Ticket, Trigger } from '../../src/core/index.ts'
import type { PolicyConfig, SourceRecord, SqliteStore } from '../../src/store/index.ts'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { renderWikiIndex } from '../../src/agent/prompt-composer.ts'
import { buildPolicyView, DomainError, key, threadKey } from '../../src/core/index.ts'
import { TicketDeliveryMode } from '../../src/shared/constants.ts'
import { registerFeishuSourceAdapter } from '../../src/sources/feishu-policy.ts'
import {
  DEFAULT_MEMORY_UPKEEP_PROMPT,
  DurableOutbox,
  EffectsQueue,
  Later,
  migrateGoalsSchema,
  migrateMemoryUpkeepPrompt,
  migrateOutboxAssignmentIdColumn,
  migrateOutboxChannelIndex,
  openSqliteStore,
  PolicyConfigSchema,
  PREVIOUS_MEMORY_UPKEEP_PROMPTS,
  SourceRecordSchema,
  toCompactTicket,
} from '../../src/store/index.ts'

function makeTemporaryDatabase(): { directory: string, dbPath: string } {
  const directory = mkdtempSync(path.join(tmpdir(), 'famlr-store-test-'))
  return { directory, dbPath: path.join(directory, 'state.db') }
}

function makeTrigger(id: string, overrides: Partial<Trigger> = {}): Trigger {
  return {
    id,
    source: 'feishu',
    threads: [{ source: 'feishu', id: 'chat:1' }],
    actor: { source: 'feishu', id: 'ou_owner' },
    isOwner: true,
    strength: 'explicit',
    at: '2026-11-26T10:00:00.000Z',
    text: 'hello',
    channel: { source: 'feishu', thread: { source: 'feishu', id: 'chat:1' } },
    meta: {},
    ...overrides,
  }
}

function makeTicket(id: string, slug: string): Ticket {
  return {
    id,
    slug,
    title: `Ticket ${slug}`,
    scope: 'default',
    origin: { triggerId: 'tr_1', triggerIds: ['tr_1'] },
    channels: [{ source: 'feishu', thread: { source: 'feishu', id: 'chat:1' } }],
    inputs: [],
    undelivered: [],
    assignments: [],
    createdAt: '2026-11-26T10:00:00.000Z',
    updatedAt: '2026-11-26T10:00:00.000Z',
  }
}

describe('sQLite store, Versions, Policy, EffectsQueue & DurableOutbox', () => {
  registerFeishuSourceAdapter()
  let temporaryDirectory: string
  let databasePath: string
  let store: SqliteStore

  beforeEach(() => {
    const temporary = makeTemporaryDatabase()
    temporaryDirectory = temporary.directory
    databasePath = temporary.dbPath
    store = openSqliteStore(databasePath)
  })

  afterEach(() => {
    store.close()
    rmSync(temporaryDirectory, { recursive: true, force: true })
  })

  it('persists domain entities, sources, and paginated queries across close & reopen', () => {
    const tr = makeTrigger(key('feishu', 'm1'))
    const threadReference = { source: 'feishu', id: 'chat:1' }
    const th: Thread = {
      key: threadKey(threadReference),
      ref: threadReference,
      createdAt: '2026-11-26T10:00:00.000Z',
      subscriptions: ['tkt_1'],
      pending: [],
      meta: {},
    }
    const tkt = makeTicket('tkt_1', 'fix-bug')
    const dec: Decision = {
      id: 'dec_1',
      evalId: 'eval_1',
      threadKey: th.key,
      kind: 'accept',
      matchedRules: [],
      reasons: [{ code: 'accepted' }],
      ticketId: 'tkt_1',
      at: '2026-11-26T10:00:01.000Z',
    }
    const source: SourceRecord = SourceRecordSchema.parse({
      id: 'feishu',
      title: 'Feishu Bot',
      kind: 'feishu',
      command: 'famlr-feishu',
      mode: 'auto',
      config: { appId: 'cli_123' },
      enabled: true,
    })

    store.atomic(() => {
      store.triggers.save(tr)
      store.triggers.saveDisposition(tr.id, { acked: true, at: '2026-11-26T10:00:01.000Z' })
      store.threads.save(th)
      store.tickets.save(tkt)
      store.decisions.save(dec)
      store.sources.save(source)
      store.sources.updateCursor('feishu', { seq: 42 })
      store.sources.updateHealth('feishu', { ok: true, lastCheckAt: '2026-11-26T10:00:02.000Z' })
    })

    store.close()
    store = openSqliteStore(databasePath)

    expect(store.triggers.get(tr.id)).toEqual(tr)
    expect(store.triggers.getDisposition(tr.id)?.acked).toBe(true)
    expect(store.threads.get(th.key)).toEqual(th)
    expect(store.tickets.get('tkt_1')).toEqual(tkt)
    expect(store.decisions.get('dec_1')).toEqual(dec)

    const loadedSource = store.sources.get('feishu')
    expect(loadedSource?.cursor).toEqual({ seq: 42 })
    expect(loadedSource?.health?.ok).toBe(true)

    const page = store.query.tickets({ limit: 10, offset: 0 })
    expect(page.total).toBe(1)
    expect(page.items).toHaveLength(1)
    expect(store.query.triggers({ source: 'feishu', threadId: 'chat:1' }).total).toBe(1)
    expect(store.query.triggers({ threadId: 'chat:1' }).total).toBe(1)
  })

  it('rolls back inner SAVEPOINT on DomainError without losing outer writes, and rolls back full top-level tx including effects/outbox and afterCommit', () => {
    const outbox = new DurableOutbox(store)
    const effects = new EffectsQueue(store)
    const committed: string[] = []

    // 1. Nested SAVEPOINT rollback preserves outer writes
    store.atomic(() => {
      store.tickets.save(makeTicket('tkt_outer', 'outer'))
      store.afterCommit(() => {
        committed.push('outer')
      })

      expect(() =>
        store.atomic(() => {
          store.tickets.save(makeTicket('tkt_inner', 'inner'))
          store.afterCommit(() => {
            committed.push('inner')
          })
          throw new DomainError('invalidReport', 'inner failure')
        }),
      ).toThrow(DomainError)
    })

    expect(store.tickets.get('tkt_outer')).toBeDefined()
    expect(store.tickets.get('tkt_inner')).toBeUndefined()
    expect(committed).toEqual(['outer'])

    // 2. Top-level error rolls back domain mutations, effects.enqueue, outbox.send, and never fires afterCommit
    committed.length = 0
    expect(() =>
      store.atomic(() => {
        store.tickets.save(makeTicket('tkt_fail', 'fail'))
        effects.enqueue('notify', 'k1', { msg: 'hi' })
        outbox.send({
          idempotencyKey: 'msg_fail',
          ticketId: 'tkt_fail',
          channel: { source: 'feishu', thread: { source: 'feishu', id: 'chat:1' } },
          kind: 'ack',
          text: 'working on it',
          at: '2026-11-26T10:00:00.000Z',
        })
        store.afterCommit(() => {
          committed.push('should-not-run')
        })
        throw new Error('boom')
      }),
    ).toThrow('boom')

    expect(store.tickets.get('tkt_fail')).toBeUndefined()
    expect(outbox.status('msg_fail')).toBeUndefined()
    expect(committed).toEqual([])
  })

  it('versions PolicyConfig (1 -> 2 -> 3) and rolls back to revision 1 as revision 4, building PolicyView', () => {
    const p1: PolicyConfig = PolicyConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      paused: false,
      evalTimeoutMs: 5000,
      maxWorkers: 3,
      defaultMainDriver: 'claude',
      defaultExecutorDriver: 'claude',
      rules: [],
    })
    const p2: PolicyConfig = { ...p1, maxWorkers: 5 }
    const p3: PolicyConfig = { ...p1, paused: true, maxWorkers: 2 }

    const v1 = store.policyVersions.save(p1, 'init')
    const v2 = store.policyVersions.save(p2, 'cli')
    const v3 = store.policyVersions.save(p3, 'cli')
    expect(v1.revision).toBe(1)
    expect(v2.revision).toBe(2)
    expect(v3.revision).toBe(3)
    expect(store.policyVersions.revision()).toBe(3)

    const v4 = store.policyVersions.rollback(1, 'cli')
    expect(v4.revision).toBe(4)
    expect(v4.value).toEqual(p1)
    expect(store.policyVersions.current()?.value).toEqual(p1)
    expect(store.policyVersions.history()).toHaveLength(4)

    const sources = new Map<string, SourceRecord>([
      [
        'feishu',
        SourceRecordSchema.parse({
          id: 'feishu',
          title: 'Feishu',
          kind: 'feishu',
          command: 'famlr-feishu',
          mode: 'auto',
          config: {},
          enabled: true,
        }),
      ],
    ])
    const view = buildPolicyView(v4.value, sources, v4.revision)
    expect(view.isPaused()).toBe(false)
    expect(view.policyRevision()).toBe(4)
    expect(view.isOwner({ source: 'feishu', id: 'ou_owner' })).toBe(true)
    expect(view.isOwner({ source: 'feishu', id: 'ou_other' })).toBe(false)
    expect(view.sourceMode('feishu')).toBe('auto')
    expect(view.sourceMode('unknown')).toBe('off')
    expect(view.maxConcurrentExecutors()).toBe(3)
    expect(view.gate(makeTrigger('tr_1', { addressed: 'direct', meta: { direct: true } }))).toMatchObject({
      allow: true,
      mode: 'auto',
      strength: 'explicit',
      basis: 'owner',
    })
  })

  it('enforces DSH 3-cell admission matrix, cron bypass of observe, allowedBots, and revalidate', () => {
    const policy = PolicyConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      acceptMode: 'observe',
      rules: [{ id: 'ci-fix', enabled: true, pattern: 'fix', action: 'auto' }],
      sourcePolicies: {
        feishu: {
          allowedActors: ['ou_teammate'],
          allowedBots: ['cli_ci_bot'],
          admission: {
            oc_open_grp: {
              listedUnaddressed: 'inferred',
              unlistedAddressed: 'explicit',
              unlistedUnaddressed: 'ignore',
            },
          },
        },
      },
    })
    const sources = new Map<string, SourceRecord>([
      [
        'cron',
        SourceRecordSchema.parse({
          id: 'cron',
          title: 'Cron',
          kind: 'interval',
          mode: 'auto',
          enabled: true,
        }),
      ],
      [
        'feishu',
        SourceRecordSchema.parse({
          id: 'feishu',
          title: 'Feishu',
          kind: 'daemon',
          mode: 'auto',
          enabled: true,
          config: {
            directMessages: true,
            otherChats: 'mention_only',
            chats: {
              oc_open_grp: { mode: 'all_messages' },
              oc_mention_grp: { mode: 'mention_only' },
            },
          },
        }),
      ],
    ])

    const view = buildPolicyView(policy, sources, 2)

    // Built-in cron stays explicit even when acceptMode is 'observe'
    expect(view.gate(makeTrigger('cron_1', {
      source: 'cron',
      actor: { source: 'cron', id: 'cron' },
      isOwner: true,
      addressed: undefined,
    }))).toMatchObject({ allow: true, mode: 'auto', strength: 'explicit', basis: 'owner' })

    // Unlisted member @bot in other_chats -> ignored by default
    expect(view.gate(makeTrigger('tr_stranger', {
      actor: { source: 'feishu', id: 'ou_stranger' },
      isOwner: false,
      addressed: 'mention',
      meta: { chatId: 'oc_new_grp' },
    }))).toMatchObject({ allow: false })

    // Unlisted member @bot in oc_open_grp (unlistedAddressed: 'explicit') -> explicit!
    expect(view.gate(makeTrigger('tr_open', {
      actor: { source: 'feishu', id: 'ou_stranger' },
      isOwner: false,
      addressed: 'mention',
      meta: { chatId: 'oc_open_grp' },
    }))).toMatchObject({
      allow: true,
      mode: 'auto',
      strength: 'explicit',
      basis: 'admission_cell',
      cell: 'unlistedAddressed',
    })

    // Allowed bot in all_messages group -> inferred in observe mode
    expect(view.gate(makeTrigger('tr_bot', {
      actor: { source: 'feishu', id: 'cli_ci_bot' },
      isOwner: false,
      human: false,
      strength: 'inferred',
      meta: { chatId: 'oc_open_grp' },
    }))).toMatchObject({ allow: true, mode: 'observe', strength: 'inferred', basis: 'bot' })

    // Participating thread follow-up after handback: listed without @bot -> explicit
    expect(view.gate(makeTrigger('tr_hb', {
      actor: { source: 'feishu', id: 'ou_teammate' },
      isOwner: false,
      addressed: undefined,
      meta: { chatId: 'oc_mention_grp' },
    }), { hasOwnTickets: true })).toMatchObject({
      allow: true,
      mode: 'auto',
      strength: 'explicit',
      basis: 'followup',
    })

    // Revalidate: other_chats ticket promoted into chats[oc_new_grp] while otherChats turned off -> still valid!
    const migratedView = buildPolicyView(
      policy,
      new Map([
        ['feishu', SourceRecordSchema.parse({
          id: 'feishu',
          title: 'Feishu',
          kind: 'daemon',
          mode: 'auto',
          enabled: true,
          config: {
            otherChats: 'off',
            chats: { oc_new_grp: { mode: 'mention_only' } },
          },
        })],
      ]),
      3,
    )
    expect(migratedView.revalidate({
      policyRevision: 2,
      source: 'feishu',
      scope: 'other_chats',
      scopeMeta: { chatId: 'oc_new_grp' },
      strength: 'explicit',
      basis: 'listed',
      actorId: 'ou_teammate',
      matchedRules: [],
      at: '2026-11-26T10:00:00.000Z',
    })).toEqual({ ok: true })
  })

  it('durableOutbox preserves strict per-(ticketId, channelKey) FIFO order, deduplicates ids, and unblocks after 3 consecutive failures', () => {
    let nowMs = 1_000_000
    const outbox = new DurableOutbox(store, { now: () => nowMs })
    const chat1 = { source: 'feishu', thread: { source: 'feishu', id: 'chat:1' } }

    const ackMessage: OutboundMessage = {
      idempotencyKey: 't1_ack',
      ticketId: 't1',
      channel: chat1,
      kind: 'ack',
      text: 'ack',
      at: '2026-11-26T10:00:00.000Z',
    }
    const resultMessage: OutboundMessage = {
      idempotencyKey: 't1_result',
      ticketId: 't1',
      assignmentId: 'asg_1',
      channel: chat1,
      kind: 'result',
      text: 'done',
      at: '2026-11-26T10:00:01.000Z',
    }
    const otherTicketMessage: OutboundMessage = {
      idempotencyKey: 't2_ack',
      ticketId: 't2',
      channel: chat1,
      kind: 'ack',
      text: 't2 ack',
      at: '2026-11-26T10:00:02.000Z',
    }

    outbox.send(ackMessage)
    outbox.send(ackMessage) // duplicate idempotencyKey ignored
    outbox.send(resultMessage)
    outbox.send(otherTicketMessage)

    expect(outbox.status('t1_result')?.assignmentId).toBe('asg_1')
    expect(outbox.hasAssignmentResult('t1', 'asg_1')).toBe(true)
    expect(outbox.hasAssignmentResult('t1', 'asg_1', '2026-11-26T10:00:00.500Z')).toBe(true)
    expect(outbox.hasAssignmentResult('t1', 'asg_1', '2026-11-26T10:00:01.000Z')).toBe(false)
    expect(outbox.hasAssignmentResult('t1', 'asg_other')).toBe(false)
    expect(outbox.list({ channelKey: threadKey(chat1.thread), excludeWithdrawn: true }).total).toBe(3)

    // First claim: t1_ack and t2_ack are claimed; t1_result is blocked behind t1_ack
    const batch1 = outbox.claim('feishu', 10)
    expect(batch1.map(r => r.id)).toEqual(['t1_ack', 't2_ack'])

    // Settle t1_ack as sent -> t1_result becomes claimable
    outbox.settle('t1_ack', { status: 'sent' })
    const batch2 = outbox.claim('feishu', 10)
    expect(batch2.map(r => r.id)).toEqual(['t1_result'])

    // Simulate 3 consecutive failures on t1_result -> marks failed and unblocks subsequent messages
    const followMessage: OutboundMessage = {
      idempotencyKey: 't1_follow',
      ticketId: 't1',
      channel: chat1,
      kind: 'proactive',
      text: 'follow up',
      at: '2026-11-26T10:00:03.000Z',
    }
    outbox.send(followMessage)
    expect(outbox.claim('feishu', 10)).toEqual([])

    outbox.settle('t1_result', { status: 'retry', error: 'err1' })
    expect(outbox.claim('feishu', 10)).toEqual([]) // backoff 5s
    nowMs += 5000
    expect(outbox.claim('feishu', 10).map(r => r.id)).toEqual(['t1_result'])
    outbox.settle('t1_result', { status: 'retry', error: 'err2' })
    expect(outbox.claim('feishu', 10)).toEqual([]) // backoff 10s
    nowMs += 10_000
    expect(outbox.claim('feishu', 10).map(r => r.id)).toEqual(['t1_result'])
    outbox.settle('t1_result', { status: 'retry', error: 'err3' })

    expect(outbox.status('t1_result')?.status).toBe('failed')
    expect(outbox.claim('feishu', 10).map(r => r.id)).toEqual(['t1_follow'])
  })

  it('effectsQueue coalesces waiting (kind, key), retries with backoff, and honors Later without incrementing failure count', async () => {
    let nowMs = 1_000_000
    const effects = new EffectsQueue(store, { now: () => nowMs })

    effects.enqueue('sync', 'doc:1', { rev: 1 })
    effects.enqueue('sync', 'doc:2', { rev: 1 })
    effects.enqueue('sync', 'doc:1', { rev: 2 }) // coalesces into first slot

    const seen: Array<{ key: string, rev: number, attempts: number }> = []
    let mode: 'later' | 'fail' | 'ok' = 'later'

    effects.handle(
      'sync',
      async (payload, context) => {
        const p = payload as { rev: number }
        seen.push({ key: context.key, rev: p.rev, attempts: context.attempts })
        if (context.key === 'doc:1') {
          if (mode === 'later') {
            return new Later(50)
          }
          if (mode === 'fail') {
            throw new Error('transient')
          }
        }
        return 'ok'
      },
      { concurrency: 2, baseDelayMs: 100, maxDelayMs: 1000, maxAttempts: 4 },
    )

    await effects.tick()
    await effects.drain()

    // doc:1 ran first with coalesced rev:2 and returned Later; doc:2 succeeded
    expect(seen).toEqual([
      { key: 'doc:1', rev: 2, attempts: 0 },
      { key: 'doc:2', rev: 1, attempts: 0 },
    ])

    // Before 50ms deferral expires, doc:1 does not run
    nowMs += 20
    await effects.tick()
    expect(seen).toHaveLength(2)

    // After 50ms, doc:1 runs with attempts still 0, then fails transiently
    nowMs += 30
    mode = 'fail'
    await effects.tick()
    await effects.drain()
    expect(seen.at(-1)).toEqual({ key: 'doc:1', rev: 2, attempts: 0 })

    // Retry backoff is 100ms (attempts = 1)
    nowMs += 99
    await effects.tick()
    expect(seen).toHaveLength(3)

    nowMs += 1
    mode = 'ok'
    await effects.tick()
    await effects.drain()
    expect(seen.at(-1)).toEqual({ key: 'doc:1', rev: 2, attempts: 1 })
  })

  it('migrates legacy DBs for goals table, outbox assignment_id & indexes, memory upkeep prompts, and compact ticket queries', () => {
    const legacy = makeTemporaryDatabase()
    try {
      const legacyDatabase = new DatabaseSync(legacy.dbPath)
      legacyDatabase.exec('CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY)')
      expect(migrateGoalsSchema(legacyDatabase)).toEqual({ migrated: true })
      expect(migrateGoalsSchema(legacyDatabase)).toEqual({ migrated: false })

      // Before outbox table exists, outbox migrations are no-ops
      expect(migrateOutboxChannelIndex(legacyDatabase)).toEqual({ migrated: false })
      expect(migrateOutboxAssignmentIdColumn(legacyDatabase)).toEqual({ migrated: false })

      // Create a legacy outbox table WITHOUT assignment_id or new indexes, and insert a row with assignmentId in JSON payload
      legacyDatabase.exec(`
        CREATE TABLE outbox (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          ticket_id TEXT,
          channel_key TEXT NOT NULL,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL,
          last_error TEXT,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `)
      legacyDatabase
        .prepare(
          `INSERT INTO outbox (id, source, ticket_id, channel_key, kind, status, attempts, next_attempt_at, payload, created_at, updated_at)
           VALUES ('legacy_out_1', 'feishu', 'tkt_legacy', 'feishu:c1', 'result', 'sent', 1, 0, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
        )
        .run(JSON.stringify({ idempotencyKey: 'legacy_out_1', ticketId: 'tkt_legacy', assignmentId: 'asg_legacy_1', text: 'ok' }))

      expect(migrateOutboxChannelIndex(legacyDatabase)).toEqual({ migrated: true })
      expect(migrateOutboxChannelIndex(legacyDatabase)).toEqual({ migrated: false })
      expect(migrateOutboxAssignmentIdColumn(legacyDatabase)).toEqual({ migrated: true })
      expect(migrateOutboxAssignmentIdColumn(legacyDatabase)).toEqual({ migrated: false })

      const backfilled = legacyDatabase
        .prepare('SELECT assignment_id FROM outbox WHERE id = ?')
        .get('legacy_out_1') as { assignment_id: string }
      expect(backfilled.assignment_id).toBe('asg_legacy_1')

      // Drop only the index to verify index-only recovery branch
      legacyDatabase.exec('DROP INDEX idx_outbox_ticket_assignment;')
      expect(migrateOutboxAssignmentIdColumn(legacyDatabase)).toEqual({ migrated: true })
      legacyDatabase.close()

      // Verify all PREVIOUS_MEMORY_UPKEEP_PROMPTS migrate cleanly to DEFAULT_MEMORY_UPKEEP_PROMPT
      expect(DEFAULT_MEMORY_UPKEEP_PROMPT).toContain('famlr_wiki_save')
      expect(DEFAULT_MEMORY_UPKEEP_PROMPT).toContain('famlr_complete')
      for (const legacyPrompt of PREVIOUS_MEMORY_UPKEEP_PROMPTS) {
        store.sources.save(SourceRecordSchema.parse({
          id: 'cron',
          title: 'Cron',
          kind: 'interval',
          mode: 'auto',
          enabled: true,
          config: { jobs: [{ id: 'memory-upkeep', prompt: legacyPrompt, enabled: true }] },
        }))
        expect(migrateMemoryUpkeepPrompt(store.sources)).toEqual({ migrated: true })
        const jobs = store.sources.get('cron')?.config.jobs as Array<{ prompt: string }>
        expect(jobs[0].prompt).toBe(DEFAULT_MEMORY_UPKEEP_PROMPT)
      }
      expect(migrateMemoryUpkeepPrompt(store.sources)).toEqual({ migrated: false })

      // Verify compact ticket projection and store.query.compactTickets
      const richTicket: Ticket = {
        ...makeTicket('tkt_compact', 'compact-slug'),
        goalId: 'goal-1',
        parentTicketId: 'tkt_parent',
        repo: 'famlr',
        deliveryMode: TicketDeliveryMode.MainReview,
        silentWhenReady: false,
        inputs: [{ id: 'in_1', kind: 'trigger', triggerId: 'tr_1', text: 'hi', at: '2026-11-28T10:00:00.000Z', isOwner: true }],
        undelivered: ['in_1'],
        attention: { id: 'att_1', question: 'Confirm?', at: '2026-11-28T10:01:00.000Z' },
        assignments: [{
          id: 'asg_1',
          state: 'completed',
          driver: 'codex',
          model: 'gpt-5',
          createdAt: '2026-11-28T10:00:00.000Z',
          report: { state: 'ready', summary: 'All green', at: '2026-11-28T10:02:00.000Z' },
        }],
        ended: { reason: 'ready', at: '2026-11-28T10:02:00.000Z' },
      }
      store.tickets.save(richTicket)
      const compactPage = store.query.compactTickets({ ended: true })
      expect(compactPage.total).toBe(1)
      expect(compactPage.items[0]).toEqual(toCompactTicket(richTicket))
      expect(compactPage.items[0]).toMatchObject({
        id: 'tkt_compact',
        slug: 'compact-slug',
        status: 'ready',
        goalId: 'goal-1',
        parentTicketId: 'tkt_parent',
        repo: 'famlr',
        deliveryMode: TicketDeliveryMode.MainReview,
        silentWhenReady: false,
        driver: 'codex',
        model: 'gpt-5',
        summary: 'All green',
        question: 'Confirm?',
        assignmentCount: 1,
        inputCount: 1,
        undeliveredCount: 1,
      })

      const goal: Goal = {
        id: 'goal-1',
        slug: 'weekly-release',
        title: 'Weekly Release',
        status: 'active',
        wikiPath: 'wiki/goals/weekly-release.md',
        channel: { source: 'local', thread: { source: 'local', id: 'goal:weekly-release' } },
        consecutiveFailures: 0,
        createdAt: '2026-11-28T10:00:00.000Z',
        updatedAt: '2026-11-28T10:00:00.000Z',
      }
      store.goals.create(goal)
      expect(store.goals.get('goal-1')).toEqual(goal)
      expect(store.goals.getBySlug('weekly-release')).toEqual(goal)
      expect(store.goals.list({ status: 'active' })).toEqual([goal])

      const paused: Goal = { ...goal, status: 'paused', updatedAt: '2026-11-28T11:00:00.000Z' }
      store.goals.update(paused)
      expect(store.goals.list({ status: 'active' })).toEqual([])
      expect(store.goals.list({ status: 'paused' })).toEqual([paused])

      const wikiDirectory = path.join(legacy.directory, 'wiki')
      mkdirSync(path.join(wikiDirectory, 'wiki', 'projects'), { recursive: true })
      mkdirSync(path.join(wikiDirectory, 'wiki', 'goals'), { recursive: true })
      writeFileSync(path.join(wikiDirectory, 'wiki', 'projects', 'famlr.md'), '# Famlr\n', 'utf8')
      writeFileSync(path.join(wikiDirectory, 'wiki', 'goals', 'weekly-release.md'), '# Weekly Release\n', 'utf8')
      writeFileSync(path.join(wikiDirectory, 'wiki', 'goals', '.gitkeep'), '', 'utf8')

      expect(renderWikiIndex(wikiDirectory)).toBe(
        ['## Wiki Index', '- projects: famlr', '- goals: weekly-release'].join('\n'),
      )
    }
    finally {
      rmSync(legacy.directory, { recursive: true, force: true })
    }
  })

  it('logs structured error on dead effects (with onDead callback) and failed outbox rows', async () => {
    const stderrWrites: string[] = []
    const originalWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = (chunk: string | Uint8Array) => {
      stderrWrites.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))
      return true
    }

    try {
      const deadEvents: Array<{ id: number, kind: string, key: string, attempts: number, error: string }> = []
      const effects = new EffectsQueue(store, {
        onDead: (event) => {
          deadEvents.push(event)
        },
      })
      effects.handle('boom.effect', () => {
        throw new Error('permanent boom')
      }, { maxAttempts: 1 })
      effects.enqueue('boom.effect', 'k-dead', {})
      await effects.drain()

      expect(deadEvents).toHaveLength(1)
      expect(deadEvents[0]).toMatchObject({ kind: 'boom.effect', key: 'k-dead', attempts: 1, error: 'permanent boom' })
      expect(stderrWrites.some(line => line.includes('[effects] effect.dead'))).toBe(true)

      const outbox = new DurableOutbox(store)
      outbox.send({
        idempotencyKey: 'out-fail-1',
        channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1' } },
        kind: 'result',
        text: 'hello',
        at: '2026-11-28T10:00:00.000Z',
      })
      for (let index = 0; index < 3; index += 1) {
        const claimed = outbox.claim('feishu', 1)
        if (claimed.length === 0) {
          store.db.prepare('UPDATE outbox SET next_attempt_at = 0 WHERE id = ?').run('out-fail-1')
          outbox.claim('feishu', 1)
        }
        outbox.settle('out-fail-1', { status: 'retry', error: 'send failed' })
      }

      expect(outbox.status('out-fail-1')?.status).toBe('failed')
      expect(stderrWrites.some(line => line.includes('[outbox] outbox.failed') && line.includes('out-fail-1'))).toBe(true)
    }
    finally {
      process.stderr.write = originalWrite
    }
  })
})
