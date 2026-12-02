import type { DriverKind } from '../../src/agent/driver.ts'
import type { ExecCommandFunction } from '../../src/agent/terminal-host.ts'
import type { Assignment, Candidate, Ticket, Trigger } from '../../src/core/index.ts'
import type { PolicyConfig } from '../../src/store/index.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBuiltinDrivers, DRIVER_KINDS, resolveTrustedPaths } from '../../src/agent/driver.ts'
import { SessionManager } from '../../src/agent/session/index.ts'
import { HerdrHost, TmuxHost } from '../../src/agent/terminal-host.ts'
import {
  extractStartupGateKey,
  isInteractiveStartupGate,
  resolveStartupGateKeys,
} from '../../src/agent/terminal/startup-gates.ts'
import { buildShellCommandLine } from '../../src/agent/terminal/types.ts'
import { buildPolicyView, Engine } from '../../src/core/index.ts'
import { DurableOutbox, EffectsQueue, openSqliteStore, PolicyConfigSchema } from '../../src/store/index.ts'

const temporaryDirectories: string[] = []

function makeTemporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-e2e-startup-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  vi.useRealTimers()
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

function makeLocalOwnerTrigger(id: string, text: string, nowIso: string): Trigger {
  return {
    id,
    source: 'local',
    at: nowIso,
    actor: { source: 'local', id: 'web:owner', name: 'Owner' },
    isOwner: true,
    addressed: 'direct',
    strength: 'explicit',
    threads: [{ source: 'local', id: `web-main-${id}` }],
    channel: { source: 'local', thread: { source: 'local', id: `web-main-${id}` } },
    text,
    meta: { direct: true },
  }
}

interface ManagedPaneSim {
  hasPane: boolean
  isGateCleared: boolean
  gatePrompt?: string
  paneReadExitCode?: number
  paneStatus?: string
  screenText: string
  sentTexts: string[]
  sentKeys: string[][]
  shouldFailRun?: boolean
}

function resolveManagedPaneRead(sim: ManagedPaneSim): { stdout: string, stderr: string, exitCode: number } {
  if (sim.paneReadExitCode !== undefined && sim.paneReadExitCode !== 0) {
    return { stdout: '', stderr: 'pane read failed', exitCode: sim.paneReadExitCode }
  }
  const activeGate = sim.gatePrompt ?? 'Workspace safety check: trust this folder?\n❯ 1. Yes, trust\n  2. No, exit'
  return {
    stdout: JSON.stringify({ text: sim.isGateCleared ? sim.screenText : activeGate }),
    stderr: '',
    exitCode: 0,
  }
}

function createManagedHerdrExec(sim: ManagedPaneSim): ExecCommandFunction {
  const handlers: Record<string, (sub: string[]) => { stdout: string, stderr: string, exitCode: number }> = {
    'workspace list': () => ({ stdout: JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'famlr' }] }), stderr: '', exitCode: 0 }),
    'pane list': () => ({
      stdout: JSON.stringify({
        panes: [
          { pane_id: 'w1:p1' },
          ...(sim.hasPane
            ? [{
                pane_id: 'w1:p2',
                title: 'famlr-main',
                ...(sim.paneStatus !== undefined && { agent_status: sim.paneStatus }),
              }]
            : []),
        ],
      }),
      stderr: '',
      exitCode: 0,
    }),
    'tab create': () => {
      sim.hasPane = true
      return { stdout: JSON.stringify({ root_pane: { pane_id: 'w1:p2' } }), stderr: '', exitCode: 0 }
    },
    'pane close': () => {
      sim.hasPane = false
      return { stdout: '{}', stderr: '', exitCode: 0 }
    },
    'pane run': () => (sim.shouldFailRun === true
      ? { stdout: '', stderr: 'pane run error', exitCode: 1 }
      : { stdout: '{"type":"ok"}', stderr: '', exitCode: 0 }),
    'agent start': () => ({ stdout: '', stderr: 'error: invalid value for --kind', exitCode: 2 }),
    'agent get': () => ({ stdout: '', stderr: 'not found', exitCode: 1 }),
    'pane read': () => resolveManagedPaneRead(sim),
    'pane send-keys': (sub) => {
      const keys = sub.slice(3)
      sim.sentKeys.push(keys)
      if (keys.includes('Enter')) {
        sim.isGateCleared = true
      }
      return { stdout: '{"type":"ok"}', stderr: '', exitCode: 0 }
    },
    'pane send-text': (sub) => {
      sim.sentTexts.push(sub[3] ?? '')
      return { stdout: '{"type":"ok"}', stderr: '', exitCode: 0 }
    },
  }
  return async (_bin, arguments_) => {
    const sub = arguments_.slice(2)
    const commandKey = `${sub[0] ?? ''} ${sub[1] ?? ''}`
    return handlers[commandKey]?.(sub) ?? { stdout: '{}', stderr: '', exitCode: 0 }
  }
}

function createPostBlockedHerdrExec(state: { isPostGateCleared: boolean, isStartCalled: boolean }): ExecCommandFunction {
  const handlers: Record<string, () => { stdout: string, stderr: string, exitCode: number }> = {
    'workspace list': () => ({ stdout: JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'famlr' }] }), stderr: '', exitCode: 0 }),
    'pane list': () => ({ stdout: JSON.stringify({ panes: [{ pane_id: 'w1:p1' }] }), stderr: '', exitCode: 0 }),
    'tab create': () => ({ stdout: JSON.stringify({ root_pane: { pane_id: 'w1:p2' } }), stderr: '', exitCode: 0 }),
    'agent start': () => {
      state.isStartCalled = true
      return { stdout: '{}', stderr: '', exitCode: 0 }
    },
    'agent get': () => (state.isStartCalled
      ? { stdout: JSON.stringify({ agent: { pane_id: 'w1:p2', agent_status: state.isPostGateCleared ? 'idle' : 'blocked' } }), stderr: '', exitCode: 0 }
      : { stdout: '', stderr: 'not found', exitCode: 1 }),
    'agent read': () => ({ stdout: 'raw-fallback', stderr: 'agent_not_idle', exitCode: 1 }),
    'pane read': () => ({
      stdout: JSON.stringify({
        text: state.isPostGateCleared
          ? 'ready > '
          : 'Do you trust the files in this folder?\n❯ 1. Trust folder\n  2. Exit',
      }),
      stderr: '',
      exitCode: 0,
    }),
    'agent send-keys': () => {
      state.isPostGateCleared = true
      return { stdout: '{}', stderr: '', exitCode: 0 }
    },
  }
  return async (_bin, arguments_) => {
    const sub = arguments_.slice(2)
    return handlers[`${sub[0] ?? ''} ${sub[1] ?? ''}`]?.() ?? { stdout: '{}', stderr: '', exitCode: 0 }
  }
}

function makeWorkerTicketFixture(id: string, nowIso: string, driver?: DriverKind): { ticket: Ticket, assignment: Assignment } {
  const assignment: Assignment = {
    id: `asgn_${id}`,
    ...(driver !== undefined && { driver }),
    state: 'running',
    createdAt: nowIso,
  }
  const ticket: Ticket = {
    id,
    slug: `slug-${id}`,
    title: `Worker ${id}`,
    scope: 'Verify worker startup gate resolution',
    origin: { triggerId: `trg_${id}`, triggerIds: [`trg_${id}`] },
    channels: [{ source: 'local', thread: { source: 'local', id: `th_${id}` } }],
    inputs: [{ id: `inp_${id}`, kind: 'trigger', at: nowIso, text: `run ${id}`, isOwner: true }],
    undelivered: [`inp_${id}`],
    assignments: [assignment],
    createdAt: nowIso,
    updatedAt: nowIso,
  }
  return { ticket, assignment }
}

describe('e2E: main agent startup gates, managed Herdr panes, and DeliveryQueue across all 6 drivers', () => {
  it('evaluates cursor-aware startup gate navigation (Up, Down, Enter, Update Skip, and cursorless fallbacks)', () => {
    expect(isInteractiveStartupGate('Normal ready output\n> ')).toBe(false)
    expect(extractStartupGateKey('Normal ready output')).toBeUndefined()
    expect(buildShellCommandLine('pi', ['--approve'])).toBe('\'pi\' \'--approve\'')

    const option1Selected = 'Quick safety check: Is this a project you created or one you trust?\n❯ 1. Yes, I trust this folder\n  2. No, exit'
    expect(resolveStartupGateKeys(option1Selected, 'claude')).toEqual([['Enter']])

    const option2SelectedNeedUp = 'Do you trust the files in this folder?\n  1. Yes, proceed\n❯ 2. No, exit'
    expect(resolveStartupGateKeys(option2SelectedNeedUp, 'codex')).toEqual([['Up'], ['Enter']])

    const bypassOption2Target = 'WARNING: Claude Code running in Bypass Permissions mode\n❯ 1. No, exit\n  2. Yes, I accept'
    expect(resolveStartupGateKeys(bypassOption2Target, 'claude')).toEqual([['Down'], ['Enter']])

    const noTargetMatchRows = 'Quick safety check: trust this folder?\n❯ 1. Cancel\n  2. Quit'
    expect(resolveStartupGateKeys(noTargetMatchRows, 'agy')).toEqual([['Enter']])

    const updateGate = 'Update available! 0.115.0 -> 0.116.0\n› 1. Update now\n  2. Skip'
    expect(isInteractiveStartupGate(updateGate)).toBe(true)
    expect(resolveStartupGateKeys(updateGate, 'codex')).toEqual([['Down'], ['Enter']])

    const cursorlessUpdate = 'Update available! Skip or update now'
    expect(resolveStartupGateKeys(cursorlessUpdate, 'codex')).toEqual([['Down'], ['Enter']])

    expect(extractStartupGateKey(option1Selected)).toBe(
      extractStartupGateKey('Quick safety check: Is this a project you created or one you trust?\n  1. Yes, I trust this folder\n❯ 2. No, exit'),
    )

    const missingPath = path.join(os.tmpdir(), `famlr-nonexistent-${Date.now()}`)
    expect(resolveTrustedPaths(missingPath)).toEqual([missingPath])
  })

  it('prepares non-autonomous, model-scoped, and resume launch specs cleanly across all 6 drivers', () => {
    const drivers = createBuiltinDrivers()
    const baseDirectory = makeTemporaryDirectory()
    const cwd = path.join(baseDirectory, 'workspace')
    fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })

    for (const kind of DRIVER_KINDS) {
      const runtimeDirectory = path.join(baseDirectory, `rt-${kind}`)
      const spec = drivers[kind].prepareLaunch({
        agentName: `agent-${kind}`,
        role: 'executor',
        ticketId: `tkt-${kind}`,
        famlrHome: baseDirectory,
        runtimeDir: runtimeDirectory,
        socketPath: path.join(baseDirectory, 'famlr.sock'),
        systemPrompt: 'System prompt',
        resumeSessionId: 'resume-session-1',
        model: kind === 'agy' ? 'orchestrator-pro' : 'custom-model-v1',
        autonomous: false,
        cwd,
      })
      expect(spec.herdrKind).toBe(kind)
      expect(spec.args.length).toBeGreaterThan(0)
    }

    const agyStandard = drivers.agy.prepareLaunch({
      agentName: 'agent-agy-std',
      role: 'main',
      famlrHome: baseDirectory,
      runtimeDir: path.join(baseDirectory, 'rt-agy-std'),
      socketPath: path.join(baseDirectory, 'famlr.sock'),
      systemPrompt: 'Main prompt',
      model: 'gemini-2.5-pro',
      autonomous: true,
      cwd,
    })
    expect(agyStandard.args).toContain('--dangerously-skip-permissions')
  })

  it('supports managed Herdr panes for traex/dsh, multi-key gates, unsupported --kind fallback, and visible read fallback', async () => {
    vi.useFakeTimers()
    const cwd = makeTemporaryDirectory()
    const sim: ManagedPaneSim = {
      hasPane: false,
      isGateCleared: false,
      gatePrompt: 'WARNING: Claude Code running in Bypass Permissions mode\n❯ 1. No, exit\n  2. Yes, I accept',
      screenText: 'traex booting...',
      sentTexts: [],
      sentKeys: [],
    }
    const host = new HerdrHost({ sessionName: 'managed-e2e', defaultCwd: cwd, exec: createManagedHerdrExec(sim) })

    const panePromise = host.ensureAgentPane({
      agentName: 'famlr-main',
      kind: 'traex',
      cwd,
      args: ['--dangerously-bypass-approvals-and-sandbox'],
      env: { FAMLR_ROLE: 'main' },
    })
    await vi.runAllTimersAsync()
    const pane = await panePromise
    expect(pane.paneId).toBe('w1:p2')
    expect(sim.isGateCleared).toBe(true)
    expect(sim.sentKeys).toEqual([['Down'], ['Enter']])
    expect(await host.getAgentState('famlr-main')).toBe('working')
    vi.advanceTimersByTime(3500)
    expect(await host.getAgentState('famlr-main')).toBe('idle')

    sim.screenText = 'traex ready\n> '
    expect(await host.getAgentState('famlr-main')).toBe('idle')

    sim.isGateCleared = false
    const reusedBlockedPromise = host.ensureAgentPane({ agentName: 'famlr-main', kind: 'traex', cwd, args: [] })
    await vi.runAllTimersAsync()
    const reused = await reusedBlockedPromise
    expect(reused.paneId).toBe('w1:p2')

    await host.submitPrompt('famlr-main', 'hello traex')
    expect(sim.sentTexts).toEqual(['hello traex'])
    await host.sendKeys('famlr-main', [])
    await host.sendKeys('famlr-main', ['Escape'])
    expect(await host.readOutput('famlr-main')).toContain('traex ready')
    sim.paneReadExitCode = 1
    expect(await host.readOutput('famlr-main', 20)).toBe('')
    sim.paneReadExitCode = 0
    await host.reportMetadata('w1:p2', {})
    await host.reportMetadata('w1:p2', { stateLabels: { idle: 'Ready' }, tokens: { role: 'main' } })
    expect(host.attachCommand('famlr-main')).toEqual(['herdr', '--session', 'managed-e2e', 'attach'])
    await host.closePane('w1:p2')
    expect(await host.getAgentState('famlr-main')).toBe('missing')

    const fallbackSim: ManagedPaneSim = {
      hasPane: false,
      isGateCleared: true,
      paneStatus: 'idle',
      screenText: 'ready > ',
      sentTexts: [],
      sentKeys: [],
    }
    const fallbackHost = new HerdrHost({ sessionName: 'fallback-kind', defaultCwd: cwd, exec: createManagedHerdrExec(fallbackSim) })
    const fallbackPane = await fallbackHost.ensureAgentPane({ agentName: 'famlr-main', kind: 'pi', cwd, args: [] })
    expect(fallbackPane.state).toBe('idle')

    const failRunSim: ManagedPaneSim = {
      hasPane: false,
      isGateCleared: true,
      screenText: '',
      sentTexts: [],
      sentKeys: [],
      shouldFailRun: true,
    }
    const failRunHost = new HerdrHost({ sessionName: 'fail-run', defaultCwd: cwd, exec: createManagedHerdrExec(failRunSim) })
    await expect(failRunHost.ensureAgentPane({ agentName: 'famlr-main', kind: 'dsh', cwd, args: [] }))
      .rejects
      .toThrow('pane run failed')

    const postState = { isPostGateCleared: false, isStartCalled: false }
    const postStartBlockedHost = new HerdrHost({
      sessionName: 'post-blocked',
      defaultCwd: cwd,
      exec: createPostBlockedHerdrExec(postState),
    })
    const postBlockedPromise = postStartBlockedHost.ensureAgentPane({
      agentName: 'famlr-main',
      kind: 'agy',
      cwd,
      args: [],
    })
    await vi.runAllTimersAsync()
    const postBlockedPane = await postBlockedPromise
    expect(postBlockedPane.state).toBe('idle')
    expect(await postStartBlockedHost.readOutput('famlr-main')).toBe('raw-fallback')

    const visibleFallbackHost = new HerdrHost({
      sessionName: 'vis-fb',
      defaultCwd: cwd,
      exec: async (_bin, arguments_) => {
        const sub = arguments_.slice(2)
        if (sub[0] === 'agent' && sub[1] === 'read') {
          return sub.includes('--source')
            ? { stdout: JSON.stringify({ text: 'visible screen text' }), stderr: '', exitCode: 0 }
            : { stdout: '', stderr: 'agent_not_idle', exitCode: 1 }
        }
        return { stdout: JSON.stringify({ agent: { pane_id: 'w1:p2', agent_status: 'idle' } }), stderr: '', exitCode: 0 }
      },
    })
    expect(await visibleFallbackHost.readOutput('famlr-main', 30)).toBe('visible screen text')
    expect(await visibleFallbackHost.tryAcceptStartupGate('famlr-main')).toBe(false)
    vi.useRealTimers()
  })

  it('clears delayed startup gates, flushes pending startup queues, and handles worker & respawned main startup blocks across all 6 drivers', async () => {
    const cwd = makeTemporaryDirectory()
    let gateStage = 0
    let captureReadsAfterEnter = 0
    const gates = [
      'Quick safety check: Do you trust the files in this folder?\n❯ 1. Yes, proceed\n  2. No, exit',
      'WARNING: Claude Code running in Bypass Permissions mode\n❯ 1. No, exit\n  2. Yes, I accept',
      'Ready\n❯ ',
    ]
    const tmux = new TmuxHost({
      sessionName: 'tmux-gates',
      defaultCwd: cwd,
      exec: async (_bin, arguments_) => {
        const sub = arguments_[0]
        if (sub === 'list-panes') {
          return { stdout: '%1\tfamlr-main\n', stderr: '', exitCode: 0 }
        }
        if (sub === 'capture-pane') {
          if (captureReadsAfterEnter === 1) {
            captureReadsAfterEnter = 0
            gateStage = Math.min(gates.length - 1, gateStage + 1)
          }
          else if (captureReadsAfterEnter > 1) {
            captureReadsAfterEnter -= 1
          }
          return { stdout: gates[gateStage] ?? 'Ready\n❯ ', stderr: '', exitCode: 0 }
        }
        if (sub === 'send-keys' && arguments_.includes('Enter')) {
          captureReadsAfterEnter = 2
        }
        return { stdout: '%1\n', stderr: '', exitCode: 0 }
      },
    })
    await tmux.ensureAgentPane({ agentName: 'famlr-main', kind: 'claude', cwd, args: [] })
    expect(await tmux.getAgentState('famlr-main')).toBe('blocked')
    expect(await tmux.tryAcceptStartupGate('famlr-main')).toBe(true)
    expect(await tmux.tryAcceptStartupGate('famlr-main')).toBe(false)
    expect(await tmux.getAgentState('famlr-main')).toBe('working')
    expect(await tmux.getAgentState('famlr-main')).toBe('idle')

    for (const kind of DRIVER_KINDS) {
      const homeDirectory = makeTemporaryDirectory()
      const store = openSqliteStore(path.join(homeDirectory, 'state.db'))
      let nowMs = Date.parse('2026-11-29T12:00:00.000Z')
      const policy: PolicyConfig = PolicyConfigSchema.parse({
        ownerActors: [{ source: 'local', id: 'web:owner' }],
        acceptMode: 'auto',
        defaultMainDriver: kind,
        defaultExecutorDriver: kind,
      })
      store.policyVersions.save(policy, 'test')
      store.sources.save({ id: 'local', title: 'Local', kind: 'on_demand', command: 'echo', mode: 'auto', enabled: true, config: {} })
      const outbox = new DurableOutbox(store)
      const effects = new EffectsQueue(store, { now: () => nowMs })

      const paneStates = new Map<string, 'missing' | 'blocked' | 'working' | 'idle'>([['famlr-main', 'missing']])
      let mainRespawnState: 'blocked' | 'working' = 'blocked'
      let canUnblockNow = false
      const receivedByAgent: Array<{ agentName: string, kind?: DriverKind, text: string }> = []
      const observedGateKinds = new Map<string, DriverKind | undefined>()

      let manager!: SessionManager
      const sourceMap = new Map(store.sources.list().map(s => [s.id, s]))
      const engine = new Engine({
        repo: store,
        policy: buildPolicyView(policy, sourceMap),
        assessor: {
          enqueue: (c: Candidate) => manager.enqueue(c),
          cancel: (evalId: string) => manager.cancel(evalId),
          isBusy: () => manager.isBusy(),
        },
        executor: {
          startTicket: (t, a) => manager.startTicket(t, a),
          deliverInputs: (t, index) => manager.deliverInputs(t, index),
          stopTicket: (t, r) => manager.stopTicket(t, r),
          resumeTicket: (t, a) => manager.resumeTicket(t, a),
        },
        outbox,
        config: { evalWindowMs: 0, evalTimeoutMs: () => 60_000 },
        now: () => new Date(nowMs).toISOString(),
        events: () => {},
      })

      manager = new SessionManager({
        engine,
        store,
        effects,
        outbox,
        host: {
          ensureSession: async () => {},
          ensureAgentPane: async (spec) => {
            const nextState = spec.agentName === 'famlr-main' ? mainRespawnState : 'blocked'
            paneStates.set(spec.agentName, nextState)
            return { paneId: `pane-${spec.agentName}`, agentName: spec.agentName, state: nextState }
          },
          getAgentState: async agentName => paneStates.get(agentName) ?? 'missing',
          getAgentInfo: async (agentName) => {
            const current = paneStates.get(agentName) ?? 'missing'
            return current === 'missing'
              ? undefined
              : { paneId: `pane-${agentName}`, agentName, state: current }
          },
          tryAcceptStartupGate: async (agentName, driverKind) => {
            observedGateKinds.set(agentName, driverKind)
            if (!canUnblockNow) {
              return false
            }
            paneStates.set(agentName, 'idle')
            return true
          },
          submitPrompt: async (agentName, text) => {
            receivedByAgent.push({ agentName, kind: observedGateKinds.get(agentName), text })
            paneStates.set(agentName, 'working')
          },
          sendKeys: async () => {},
          readOutput: async () => '',
          reportMetadata: async () => {},
          closePane: async () => {},
          attachCommand: () => ['herdr', 'attach'],
        },
        drivers: createBuiltinDrivers(),
        famlrHome: homeDirectory,
        defaultCwd: homeDirectory,
        wikiDir: path.join(homeDirectory, 'wiki'),
        runtimeDir: path.join(homeDirectory, 'runtime'),
        socketPath: path.join(homeDirectory, 'famlr.sock'),
        getPolicy: () => policy,
        now: () => new Date(nowMs).toISOString(),
        blockedAlertChannel: () => ({ source: 'local', thread: { source: 'local', id: 'ops' } }),
        detectInstalledDrivers: () => new Set(DRIVER_KINDS),
      })

      // 1. First delivery hits blocked gate -> queues; then main pane crashes (missing) and respawns in 'working' -> re-queues pending
      engine.receive(makeLocalOwnerTrigger(`e2e_${kind}`, `BOOT_${kind}`, new Date(nowMs).toISOString()))
      nowMs += 50
      engine.evaluateDue()
      await effects.drain()
      expect(receivedByAgent).toHaveLength(0)

      paneStates.set('famlr-main', 'missing')
      mainRespawnState = 'working'
      await manager.pollAgents()
      expect(receivedByAgent).toHaveLength(0)

      // 2. Main transitions to blocked gate, then unblocks -> flushes queued BOOT_<kind>
      paneStates.set('famlr-main', 'blocked')
      canUnblockNow = true
      await manager.pollAgents()
      expect(observedGateKinds.get('famlr-main')).toBe(kind)
      expect(receivedByAgent).toHaveLength(1)
      expect(receivedByAgent[0]?.text).toContain(`BOOT_${kind}`)

      // 3. Worker agent startup gate resolves driver kind from assignment or defaultExecutorDriver
      const workerFixture = makeWorkerTicketFixture(`tkt_${kind}`, new Date(nowMs).toISOString())
      store.tickets.save(workerFixture.ticket)
      manager.startTicket(workerFixture.ticket.id, workerFixture.assignment.id)
      await effects.drain()
      expect(observedGateKinds.get(`worker-tkt_${kind}`)).toBe(kind)
      store.close()
    }
  })

  it('waits for managed pane boot and settles before Enter when boot/submit delays are configured', async () => {
    const cwd = makeTemporaryDirectory()
    const sim: ManagedPaneSim = {
      hasPane: false,
      isGateCleared: true,
      screenText: '',
      sentTexts: [],
      sentKeys: [],
    }
    const baseExec = createManagedHerdrExec(sim)
    let readCount = 0
    const pollingExec: ExecCommandFunction = async (command, arguments_, options) => {
      if (arguments_.includes('read')) {
        readCount += 1
        if (readCount >= 2) {
          sim.screenText = 'traex ready\n> '
        }
      }
      return baseExec(command, arguments_, options)
    }

    const host = new HerdrHost({
      sessionName: 'managed-boot',
      defaultCwd: cwd,
      exec: pollingExec,
      managedPaneTimings: { bootWaitMs: 50, bootPollMs: 5, submitDelayMs: 5 },
    })
    const pane = await host.ensureAgentPane({
      agentName: 'famlr-main',
      kind: 'traex',
      cwd,
      args: [],
    })
    expect(pane.paneId).toBe('w1:p2')
    expect(readCount).toBeGreaterThanOrEqual(2)

    await host.submitPrompt('famlr-main', 'hello delayed')
    expect(sim.sentTexts).toEqual(['hello delayed'])
    expect(sim.sentKeys).toContainEqual(['Enter'])

    const alreadyBootedSim: ManagedPaneSim = {
      hasPane: false,
      isGateCleared: true,
      screenText: 'traex ready\n> ',
      sentTexts: [],
      sentKeys: [],
    }
    const fastHost = new HerdrHost({
      sessionName: 'managed-fast',
      defaultCwd: cwd,
      exec: createManagedHerdrExec(alreadyBootedSim),
      managedPaneTimings: { bootWaitMs: 50, bootPollMs: 5 },
    })
    await fastHost.ensureAgentPane({ agentName: 'famlr-fast', kind: 'traex', cwd, args: [] })

    const shellOnlySim: ManagedPaneSim = {
      hasPane: false,
      isGateCleared: true,
      screenText: 'zsh %',
      sentTexts: [],
      sentKeys: [],
    }
    const timeoutHost = new HerdrHost({
      sessionName: 'managed-timeout',
      defaultCwd: cwd,
      exec: createManagedHerdrExec(shellOnlySim),
      managedPaneTimings: { bootWaitMs: 15, bootPollMs: 5 },
    })
    await timeoutHost.ensureAgentPane({ agentName: 'famlr-timeout', kind: 'traex', cwd, args: [] })
  })
})
