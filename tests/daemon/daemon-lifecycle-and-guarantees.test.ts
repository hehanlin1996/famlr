import type { TerminalHost } from '../../src/agent/terminal-host.ts'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { tryBusRpc } from '../../src/cli/commands/helpers.ts'
import {
  classifyDaemonPassError,
  DaemonFatalError,
  DaemonResourceStack,
  FamlrDaemon,
} from '../../src/daemon/daemon.ts'
import { MAX_UNIX_SOCKET_PATH_BYTES, resolveSocketPath, sleep } from '../../src/shared/runtime.ts'
import { DurableOutbox, EffectsQueue, openSqliteStore } from '../../src/store/index.ts'
import { migrateOutboxChannelIndex } from '../../src/store/migrations.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

function createMockHost(overrides?: Partial<TerminalHost>): TerminalHost {
  const panes = new Map<string, 'idle' | 'working' | 'missing'>()
  return {
    ensureSession: async () => {},
    ensureAgentPane: async (spec) => {
      panes.set(spec.agentName, 'idle')
      return { paneId: `pane-${spec.agentName}`, agentName: spec.agentName, state: 'idle' }
    },
    getAgentState: async agentName => panes.get(agentName) ?? 'missing',
    getAgentInfo: async (agentName) => {
      const state = panes.get(agentName)
      return state ? { paneId: `pane-${agentName}`, agentName, state } : undefined
    },
    submitPrompt: async () => {},
    sendKeys: async () => {},
    readOutput: async () => '',
    reportMetadata: async () => {},
    closePane: async (paneId) => {
      for (const [name] of panes) {
        if (`pane-${name}` === paneId) {
          panes.delete(name)
        }
      }
    },
    attachCommand: agentName => ['herdr', 'attach', agentName],
    ...overrides,
  }
}

describe('daemon lifecycle consolidation, scheduler error isolation, and crash-window guarantees', () => {
  const cleanupTasks: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      const task = cleanupTasks.pop()!
      await task()
    }
  })

  it('unwinds acquired resources in LIFO order on partial startup failure and cleans lock/token files', async () => {
    const order: string[] = []
    const stack = new DaemonResourceStack()
    stack.own('first', () => {
      order.push('first')
    })
    stack.own('second-throws', () => {
      order.push('second-throws')
      throw new Error('teardown glitch')
    })
    stack.own('third', () => {
      order.push('third')
    })
    expect(stack.labels()).toEqual(['first', 'second-throws', 'third'])
    await stack.unwindAll('startup_rollback')
    expect(order).toEqual(['third', 'second-throws', 'first'])
    expect(stack.size).toBe(0)

    const root = createShortTestTemporaryDirectory('famlr-partial-start-')
    cleanupTasks.push(() => fs.rmSync(root, { recursive: true, force: true }))

    const invalidSocketParent = path.join(root, 'not-a-directory')
    fs.writeFileSync(invalidSocketParent, 'blocker', 'utf8')
    const daemon = new FamlrDaemon({
      famlrHome: root,
      socketPath: path.join(invalidSocketParent, 'famlr.sock'),
      host: createMockHost(),
    })

    expect(daemon.lifecycleState).toBe('idle')
    await expect(daemon.start()).rejects.toThrow()
    expect(daemon.lifecycleState).toBe('failed')
    expect(fs.existsSync(daemon.lockPath)).toBe(false)
    expect(fs.existsSync(daemon.busTokenPath)).toBe(false)

    const healthy = new FamlrDaemon({
      famlrHome: root,
      host: createMockHost(),
      passIntervalMs: 5000,
    })
    await healthy.start()
    expect(healthy.lifecycleState).toBe('running')
    await healthy.stop()
    expect(healthy.lifecycleState).toBe('stopped')
  })

  it('isolates retryable pollAgents failures without unhandled rejections and executes the next pass', async () => {
    const root = createShortTestTemporaryDirectory('famlr-pass-retry-')
    cleanupTasks.push(() => fs.rmSync(root, { recursive: true, force: true }))

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    cleanupTasks.push(() => {
      process.off('unhandledRejection', onUnhandled)
    })

    const daemon = new FamlrDaemon({
      famlrHome: root,
      host: createMockHost(),
      passIntervalMs: 35,
    })
    await daemon.start()
    cleanupTasks.push(async () => daemon.stop())

    let pollCallCount = 0
    const originalPoll = daemon.sessionManager.pollAgents.bind(daemon.sessionManager)
    daemon.sessionManager.pollAgents = async () => {
      pollCallCount += 1
      if (pollCallCount === 1) {
        throw new Error('transient herdr poll timeout')
      }
      await originalPoll()
    }

    daemon.scheduleImmediatePass()
    await sleep(130)

    expect(unhandled).toHaveLength(0)
    expect(daemon.lifecycleState).toBe('running')
    expect(daemon.passStats.retryableErrors).toBe(1)
    expect(daemon.passStats.completedPasses).toBeGreaterThanOrEqual(2)
    expect(daemon.passStats.consecutiveErrors).toBe(0)
    expect(pollCallCount).toBeGreaterThanOrEqual(2)
  })

  it('stops scheduling new passes during shutdown and halts daemon on fatal SQLite corruption error', async () => {
    expect(classifyDaemonPassError(new Error('network blip'))).toBe('retryable')
    expect(classifyDaemonPassError(new DaemonFatalError('corrupt index'))).toBe('fatal')
    expect(classifyDaemonPassError({ code: 'SQLITE_CORRUPT', message: 'malformed' })).toBe('fatal')
    expect(classifyDaemonPassError({ errstr: 'database disk image is malformed' })).toBe('fatal')

    const root = createShortTestTemporaryDirectory('famlr-fatal-stop-')
    cleanupTasks.push(() => fs.rmSync(root, { recursive: true, force: true }))

    const fatalEvents: unknown[] = []
    const daemon = new FamlrDaemon({
      famlrHome: root,
      host: createMockHost(),
      passIntervalMs: 30,
      onFatalError: (error) => {
        fatalEvents.push(error)
      },
    })
    await daemon.start()

    let passExecutionsAfterStop = 0
    daemon.sessionManager.pollAgents = async () => {
      if (daemon.lifecycleState !== 'running') {
        passExecutionsAfterStop += 1
      }
      throw new DaemonFatalError('simulated SQLITE_CORRUPT')
    }

    daemon.scheduleImmediatePass()
    await sleep(90)

    expect(fatalEvents).toHaveLength(1)
    expect(daemon.lifecycleState).toBe('failed')
    expect(daemon.passStats.fatalErrors).toBe(1)
    expect(fs.existsSync(daemon.lockPath)).toBe(false)

    daemon.scheduleImmediatePass()
    await sleep(50)
    expect(passExecutionsAfterStop).toBe(0)
  })

  it('handles crash-before-bookkeeping windows across EffectsQueue, DurableOutbox, and SessionManager', async () => {
    const root = createShortTestTemporaryDirectory('famlr-crash-win-')
    cleanupTasks.push(() => fs.rmSync(root, { recursive: true, force: true }))

    const submittedPrompts: Array<{ agentName: string, text: string }> = []
    const livePanes = new Map<string, 'idle' | 'working' | 'missing'>()
    const persistentHost: TerminalHost = {
      ensureSession: async () => {},
      ensureAgentPane: async (spec) => {
        livePanes.set(spec.agentName, 'idle')
        return { paneId: `pane-${spec.agentName}`, agentName: spec.agentName, state: 'idle' }
      },
      getAgentState: async name => livePanes.get(name) ?? 'missing',
      getAgentInfo: async (name) => {
        const state = livePanes.get(name)
        return state ? { paneId: `pane-${name}`, agentName: name, state } : undefined
      },
      submitPrompt: async (agentName, text) => {
        submittedPrompts.push({ agentName, text })
        livePanes.set(agentName, 'working')
      },
      sendKeys: async () => {},
      readOutput: async () => '',
      reportMetadata: async () => {},
      closePane: async () => {},
      attachCommand: name => ['herdr', 'attach', name],
    }

    const databasePath = path.join(root, 'state.db')
    const store1 = openSqliteStore(databasePath)
    const outbox1 = new DurableOutbox(store1)
    outbox1.enqueue({
      idempotencyKey: 'idem-crash-1',
      ticketId: 'tkt_1',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1' } },
      kind: 'result',
      text: 'final answer',
      at: '2026-11-30T00:00:00.000Z',
    })
    const claimedBeforeCrash = outbox1.claim('feishu', 10)
    expect(claimedBeforeCrash).toHaveLength(1)
    expect(claimedBeforeCrash[0].status).toBe('sending')
    store1.recoverInflight()
    const reClaimedAfterCrash = outbox1.claim('feishu', 10)
    expect(reClaimedAfterCrash).toHaveLength(1)
    expect(reClaimedAfterCrash[0].id).toBe('idem-crash-1')
    expect(reClaimedAfterCrash[0].message.idempotencyKey).toBe('idem-crash-1')
    outbox1.enqueue({
      idempotencyKey: 'idem-crash-1',
      ticketId: 'tkt_1',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1' } },
      kind: 'result',
      text: 'final answer',
      at: '2026-11-30T00:00:03.000Z',
    })
    expect(outbox1.list({ source: 'feishu' }).items).toHaveLength(1)
    outbox1.settle(reClaimedAfterCrash[0].id, { status: 'sent' })
    store1.close()

    const daemon1 = new FamlrDaemon({
      famlrHome: root,
      host: persistentHost,
      evalWindowMs: 10,
      passIntervalMs: 5000,
    })
    await daemon1.start()
    const client1 = new BusClient(daemon1.socketPath, {
      token: fs.readFileSync(daemon1.busTokenPath, 'utf8').trim(),
    })

    const dispatched = await client1.rpc<{ id?: string, ticket?: { id: string } }>({
      method: 'dispatch',
      action: 'create',
      title: 'Build X',
      scope: 'implement feature X',
      channel: { source: 'local', thread: { source: 'local', id: 'web-main' } },
    })
    const resolvedId = dispatched.id ?? dispatched.ticket!.id
    const ticket = daemon1.store.tickets.get(resolvedId)!
    const ticketId = ticket.id
    const assignmentId = ticket.assignments[0].id
    await daemon1.runPass()

    const workerPromptsBeforeCrash = submittedPrompts.filter(item => item.agentName === `worker-${ticketId}`)
    expect(workerPromptsBeforeCrash).toHaveLength(1)

    const effects = new EffectsQueue(daemon1.store)
    effects.enqueue('executor.start', `replay-${ticketId}`, { ticketId, assignmentId })
    daemon1.store.db.prepare('UPDATE effects SET state = \'running\' WHERE key = ?').run(`replay-${ticketId}`)
    await daemon1.stop()

    const daemon2 = new FamlrDaemon({
      famlrHome: root,
      host: persistentHost,
      passIntervalMs: 5000,
    })
    await daemon2.start()
    await daemon2.runPass()
    const workerPromptsAfterRecovery = submittedPrompts.filter(item => item.agentName === `worker-${ticketId}`)
    expect(workerPromptsAfterRecovery).toHaveLength(1)
    await daemon2.stop()
  })

  it('supports >120-byte famlrHome socket paths, ENOTSOCK offline fallback, and outbox index migration', async () => {
    const baseRoot = createShortTestTemporaryDirectory('famlr-long-')
    cleanupTasks.push(() => fs.rmSync(baseRoot, { recursive: true, force: true }))

    const deeplyNestedHome = path.join(
      baseRoot,
      'very-long-segment-alpha-0123456789',
      'very-long-segment-bravo-0123456789',
      'very-long-segment-charlie-0123456789',
    )
    fs.mkdirSync(deeplyNestedHome, { recursive: true })
    expect(Buffer.byteLength(path.join(deeplyNestedHome, 'famlr.sock'))).toBeGreaterThan(120)

    const resolvedSocket = resolveSocketPath(deeplyNestedHome)
    expect(Buffer.byteLength(resolvedSocket)).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES)
    cleanupTasks.push(() => fs.rmSync(resolvedSocket, { force: true }))

    const daemon = new FamlrDaemon({
      famlrHome: deeplyNestedHome,
      host: createMockHost(),
      passIntervalMs: 5000,
    })
    await daemon.start()
    const client = new BusClient(daemon.socketPath, {
      token: fs.readFileSync(daemon.busTokenPath, 'utf8').trim(),
    })
    const statusPayload = await client.rpc<{ status: string }>({ method: 'daemonStatus' })
    expect(statusPayload.status).toBe('ok')
    await daemon.stop()

    const offlineHome = path.join(baseRoot, 'offline-home')
    fs.mkdirSync(offlineHome, { recursive: true })
    fs.writeFileSync(path.join(offlineHome, 'famlr.sock'), 'regular-file-not-socket', 'utf8')
    expect(await tryBusRpc(offlineHome, { method: 'daemonStatus' })).toBeUndefined()

    const rawDatabasePath = path.join(baseRoot, 'legacy.db')
    const rawDatabase = new DatabaseSync(rawDatabasePath)
    expect(migrateOutboxChannelIndex(rawDatabase)).toEqual({ migrated: false })
    rawDatabase.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, source TEXT NOT NULL, channel_key TEXT NOT NULL);')
    expect(migrateOutboxChannelIndex(rawDatabase)).toEqual({ migrated: true })
    expect(migrateOutboxChannelIndex(rawDatabase)).toEqual({ migrated: false })
    rawDatabase.close()
  })
})
