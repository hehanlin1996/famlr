import type { TerminalHost } from '../../src/agent/terminal-host.ts'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { CONFIG_FILENAME, loadFamlrConfig } from '../../src/config/loader.ts'
import { DaemonFatalError, FamlrDaemon } from '../../src/daemon/daemon.ts'
import { sleep } from '../../src/shared/runtime.ts'
import { EffectsQueue } from '../../src/store/index.ts'
import { migrateGoalsSchema, migrateOutboxChannelIndex } from '../../src/store/migrations.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

function createPersistentReplayHost(submitted: Array<{ agentName: string, text: string }>): TerminalHost {
  const livePanes = new Map<string, 'idle' | 'working' | 'missing'>()
  return {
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
      submitted.push({ agentName, text })
      livePanes.set(agentName, 'working')
    },
    sendKeys: async () => {},
    readOutput: async () => '',
    reportMetadata: async () => {},
    closePane: async () => {},
    attachCommand: name => ['herdr', 'attach', name],
  }
}

async function verifyCrashWindowReplayAndMigrations(root: string): Promise<void> {
  const rawDatabase = new DatabaseSync(path.join(root, 'legacy-upgrade.db'))
  expect(migrateGoalsSchema(rawDatabase)).toEqual({ migrated: true })
  expect(migrateGoalsSchema(rawDatabase)).toEqual({ migrated: false })
  expect(migrateOutboxChannelIndex(rawDatabase)).toEqual({ migrated: false })
  rawDatabase.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, source TEXT NOT NULL, channel_key TEXT NOT NULL);')
  expect(migrateOutboxChannelIndex(rawDatabase)).toEqual({ migrated: true })
  expect(migrateOutboxChannelIndex(rawDatabase)).toEqual({ migrated: false })
  rawDatabase.close()

  const configDirectory = path.join(root, 'cfg-check')
  fs.mkdirSync(configDirectory, { recursive: true })
  const configFile = path.join(configDirectory, CONFIG_FILENAME)
  fs.writeFileSync(configFile, '[]\n', 'utf8')
  const overridden = loadFamlrConfig(configDirectory, {
    FAMLR_TERMINAL_HOST: 'tmux',
    FAMLR_DEFAULT_DRIVER: 'codex',
    FAMLR_ALLOW_TERMINAL_INPUT: '0',
  })
  expect(overridden.terminalHost).toBe('tmux')
  expect(overridden.defaultDriver).toBe('codex')
  expect(overridden.web.allowTerminalInput).toBe(false)
  expect(loadFamlrConfig(configDirectory, { FAMLR_ALLOW_TERMINAL_INPUT: 'invalid' }).web.allowTerminalInput).toBe(true)
  fs.writeFileSync(configFile, JSON.stringify({ web: { allowTerminalInput: false } }), 'utf8')
  expect(loadFamlrConfig(configDirectory, { FAMLR_ALLOW_TERMINAL_INPUT: '1' }).web.allowTerminalInput).toBe(true)

  const submitted: Array<{ agentName: string, text: string }> = []
  const host = createPersistentReplayHost(submitted)
  const daemonHome = path.join(root, 'replay-home')
  const daemon1 = new FamlrDaemon({ famlrHome: daemonHome, host, evalWindowMs: 10, passIntervalMs: 5000 })
  await daemon1.start()
  const client = new BusClient(daemon1.socketPath, { token: fs.readFileSync(daemon1.busTokenPath, 'utf8').trim() })
  const dispatched = await client.rpc<{ id?: string, ticket?: { id: string } }>({
    method: 'dispatch',
    action: 'create',
    title: 'Replay Check',
    scope: 'verify worker replay idempotency',
    channel: { source: 'local', thread: { source: 'local', id: 'web-main' } },
  })
  const ticketId = dispatched.id ?? dispatched.ticket!.id
  const assignmentId = daemon1.store.tickets.get(ticketId)!.assignments[0].id
  await daemon1.runPass()
  expect(submitted.filter(item => item.agentName === `worker-${ticketId}`)).toHaveLength(1)

  new EffectsQueue(daemon1.store).enqueue('executor.start', `replay-${ticketId}`, { ticketId, assignmentId })
  daemon1.store.db.prepare('UPDATE effects SET state = \'running\' WHERE key = ?').run(`replay-${ticketId}`)
  await daemon1.stop()

  const daemon2 = new FamlrDaemon({ famlrHome: daemonHome, host, passIntervalMs: 5000 })
  await daemon2.start()
  await daemon2.runPass()
  expect(submitted.filter(item => item.agentName === `worker-${ticketId}`)).toHaveLength(1)
  await daemon2.stop()
}

describe('daemonFatalError auto-shutdown, crash-window replay reconciliation, and schema/config upgrades', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('triggers DaemonFatalError auto-shutdown and supports idempotent concurrent stop()', async () => {
    const home = createShortTestTemporaryDirectory('famlr-daemon-fatal-')
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
    const fatalObserved: unknown[] = []
    const daemon = new FamlrDaemon({
      famlrHome: home,
      passIntervalMs: 30,
      onFatalError: (error) => { fatalObserved.push(error) },
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())
    await Promise.all([daemon.start(), Promise.resolve()])

    daemon.sessionManager.pollAgents = async () => {
      throw new DaemonFatalError('SQLite disk image corrupted')
    }
    daemon.scheduleImmediatePass()
    await sleep(90)
    expect(daemon.lifecycleState).toBe('failed')
    expect(fatalObserved).toHaveLength(1)

    const daemon2 = new FamlrDaemon({ famlrHome: createShortTestTemporaryDirectory('famlr-daemon-stop2-'), passIntervalMs: 100 })
    cleanups.push(() => fs.rmSync(daemon2.famlrHome, { recursive: true, force: true }))
    await daemon2.start()
    await Promise.all([daemon2.stop(), daemon2.stop()])
    expect(daemon2.lifecycleState).toBe('stopped')
  })

  it('reconciles crash-window running effects without duplicate worker prompts and upgrades legacy SQLite schemas', async () => {
    const upgradeRoot = createShortTestTemporaryDirectory('famlr-daemon-upg-')
    cleanups.push(() => fs.rmSync(upgradeRoot, { recursive: true, force: true }))
    await verifyCrashWindowReplayAndMigrations(upgradeRoot)
  })

  it('awaits in-flight asynchronous executor.start effects inside runPass() before resolving or polling', async () => {
    const slowHome = createShortTestTemporaryDirectory('famlr-daemon-slow-fx-')
    cleanups.push(() => fs.rmSync(slowHome, { recursive: true, force: true }))
    const submitted: Array<{ agentName: string, text: string }> = []
    const baseHost = createPersistentReplayHost(submitted)
    const slowHost: TerminalHost = {
      ...baseHost,
      ensureAgentPane: async (spec) => {
        await sleep(35)
        return baseHost.ensureAgentPane(spec)
      },
      submitPrompt: async (agentName, text) => {
        await sleep(20)
        await baseHost.submitPrompt(agentName, text)
      },
    }
    const daemon = new FamlrDaemon({ famlrHome: slowHome, host: slowHost, passIntervalMs: 5000 })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const client = new BusClient(daemon.socketPath, { famlrHome: slowHome })
    const dispatched = await client.rpc<{ id?: string, ticket?: { id: string } }>({
      method: 'dispatch',
      action: 'create',
      title: 'Slow Host Inflight Regression',
      scope: 'Ensure runPass awaits waitForInflight',
    })
    const ticketId = dispatched.id ?? dispatched.ticket!.id
    await daemon.runPass()
    expect(submitted.filter(item => item.agentName === `worker-${ticketId}`)).toHaveLength(1)
  })
})
