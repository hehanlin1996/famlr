import type { CronJobSpec } from '../../src/sources/cron/index.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { dispatchBusRpc } from '../../src/bus/rpc-handlers.ts'
import { buildPolicyView, Engine } from '../../src/core/index.ts'
import { createDefaultCronSourceRecord, CronCursorSchema, evaluateAllJobs } from '../../src/sources/cron/index.ts'
import { DurableOutbox, openSqliteStore, PolicyConfigSchema } from '../../src/store/index.ts'

const temporaryDirectories: string[] = []

function makeTemporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-hb-crud-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('proactive heartbeat & tiered source CRUD', () => {
  it('seeds proactive-heartbeat with 30m interval, quiet hours, and silentUpkeep', async () => {
    const cronSource = createDefaultCronSourceRecord()
    const config = cronSource.config as { jobs: CronJobSpec[] }
    const heartbeat = config.jobs.find(job => job.id === 'proactive-heartbeat')
    expect(heartbeat).toBeDefined()
    expect(heartbeat?.kind).toBe('heartbeat')
    expect(heartbeat?.intervalMs).toBe(1_800_000)
    expect(heartbeat?.respectQuietHours).toBe(true)
    expect(heartbeat?.silentUpkeep).toBe(true)

    const cursor = CronCursorSchema.parse({})
    const quietEval = await evaluateAllJobs(config.jobs, cursor, {
      nowMs: Date.parse('2026-11-28T23:30:00.000Z'),
      nowIso: '2026-11-28T23:30:00.000Z',
      quietHours: { start: '22:00', end: '08:00', timezone: 'UTC' },
    })
    expect(quietEval.triggersToEmit.some(trigger => trigger.meta?.jobId === 'proactive-heartbeat')).toBe(false)

    const activeEval = await evaluateAllJobs(config.jobs, cursor, {
      nowMs: Date.parse('2026-11-28T10:30:00.000Z'),
      nowIso: '2026-11-28T10:30:00.000Z',
      quietHours: { start: '22:00', end: '08:00', timezone: 'UTC' },
    })
    expect(activeEval.triggersToEmit.some(trigger => trigger.meta?.jobId === 'proactive-heartbeat')).toBe(true)
  })

  it('enforces tiered approval for external source creation and source deletion', async () => {
    const homeDirectory = makeTemporaryDirectory()
    const store = openSqliteStore(path.join(homeDirectory, 'state.db'))
    try {
      const outbox = new DurableOutbox(store)
      const resolvePolicyView = (): ReturnType<typeof buildPolicyView> =>
        buildPolicyView(store.policyVersions.current()?.value ?? PolicyConfigSchema.parse({}), new Map())
      const engine = new Engine({
        repo: store,
        policy: resolvePolicyView(),
        assessor: { enqueue: () => {}, cancel: () => {}, isBusy: () => false },
        executor: { startTicket: () => {}, deliverInputs: () => {}, stopTicket: () => {}, resumeTicket: () => {} },
        outbox,
        config: { evalWindowMs: 50, evalTimeoutMs: () => 60_000 },
      })
      const context = {
        store,
        outbox,
        engine,
        resolvePolicyView,
      }

      const cronResult = await dispatchBusRpc(context, {
        method: 'configure',
        target: 'source',
        actor: 'agent:famlr-main',
        source: createDefaultCronSourceRecord(),
      }) as { ok: boolean }
      expect(cronResult.ok).toBe(true)

      const blockedCreate = await dispatchBusRpc(context, {
        method: 'configure',
        target: 'source',
        actor: 'agent:famlr-main',
        source: {
          id: 'webhook-ext',
          title: 'External Webhook',
          kind: 'webhook',
          command: 'echo ok',
          mode: 'observe',
          config: {},
          enabled: true,
        },
      }) as { ok: boolean, approvalRequired?: boolean, action?: string }
      expect(blockedCreate.ok).toBe(false)
      expect(blockedCreate.approvalRequired).toBe(true)
      expect(blockedCreate.action).toBe('createSource')

      const approvedCreate = await dispatchBusRpc(context, {
        method: 'configure',
        target: 'source',
        actor: 'agent:famlr-main',
        approved: true,
        source: {
          id: 'webhook-ext',
          title: 'External Webhook',
          kind: 'webhook',
          command: 'echo ok',
          mode: 'observe',
          config: {},
          enabled: true,
        },
      }) as { ok: boolean }
      expect(approvedCreate.ok).toBe(true)

      const blockedDelete = await dispatchBusRpc(context, {
        method: 'configure',
        target: 'deleteSource',
        actor: 'agent:famlr-main',
        id: 'webhook-ext',
      }) as { ok: boolean, approvalRequired?: boolean, action?: string }
      expect(blockedDelete.ok).toBe(false)
      expect(blockedDelete.approvalRequired).toBe(true)
      expect(blockedDelete.action).toBe('deleteSource')

      const ownerDelete = await dispatchBusRpc(context, {
        method: 'configure',
        target: 'deleteSource',
        actor: 'web:owner',
        id: 'webhook-ext',
      }) as { deleted?: boolean }
      expect(ownerDelete.deleted).toBe(true)
    }
    finally {
      store.close()
    }
  })
})
