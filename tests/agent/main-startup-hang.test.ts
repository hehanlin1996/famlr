import type { DriverKind } from '../../src/agent/driver.ts'
import type { ExecCommandFunction } from '../../src/agent/terminal-host.ts'
import type { Candidate, Trigger } from '../../src/core/index.ts'
import type { PolicyConfig } from '../../src/store/index.ts'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuiltinDrivers, DRIVER_KINDS } from '../../src/agent/driver.ts'
import { SessionManager } from '../../src/agent/session/index.ts'
import { HerdrHost, TmuxHost } from '../../src/agent/terminal-host.ts'
import { defaultExecCommand } from '../../src/agent/terminal/types.ts'
import { buildPolicyView, Engine } from '../../src/core/index.ts'
import { sleep } from '../../src/shared/runtime.ts'
import { DurableOutbox, EffectsQueue, openSqliteStore, PolicyConfigSchema } from '../../src/store/index.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

const TMUX_BIN_PATH = '/usr/bin/tmux'
const HERDR_NATIVE_KINDS = new Set([
  'pi',
  'claude',
  'codex',
  'gemini',
  'cursor',
  'devin',
  'agy',
  'cline',
  'omp',
  'mastracode',
  'opencode',
  'copilot',
  'kimi',
  'kiro',
  'droid',
  'amp',
  'grok',
  'hermes',
  'kilo',
  'qodercli',
  'qwen',
  'letta',
  'maki',
  'muse',
])

const temporaryDirectories: string[] = []
const liveTmuxSessions: string[] = []

function makeTemporaryDirectory(): string {
  const directory = createShortTestTemporaryDirectory('famlr-main-startup-')
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const session of liveTmuxSessions.splice(0)) {
    try {
      execFileSync(TMUX_BIN_PATH, ['-L', session, 'kill-server'], { stdio: 'ignore' })
    }
    catch {
      // ignore if already stopped
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

function makeOwnerTrigger(id: string, text: string, nowIso: string): Trigger {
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

interface ClaudeGateSimulation {
  stage: 'unstarted' | 'gate1' | 'gate2' | 'idle' | 'exited'
  cursorRow: number
}

function renderClaudeGateScreen(sim: ClaudeGateSimulation): string {
  if (sim.stage === 'gate1') {
    const option0 = `${sim.cursorRow === 0 ? '❯' : ' '} 1. Yes, I trust this folder`
    const option1 = `${sim.cursorRow === 1 ? '❯' : ' '} 2. No, exit`
    return `Quick safety check: Is this a project you created or one you trust?\n${option0}\n${option1}`
  }
  if (sim.stage === 'gate2') {
    const option0 = `${sim.cursorRow === 0 ? '❯' : ' '} 1. No, exit`
    const option1 = `${sim.cursorRow === 1 ? '❯' : ' '} 2. Yes, I accept`
    return `WARNING: Claude Code running in Bypass Permissions mode\n${option0}\n${option1}`
  }
  return 'Claude Code ready\n❯ '
}

function applyClaudeGateKey(sim: ClaudeGateSimulation, keyName: string): void {
  switch (keyName) {
    case 'Down': {
      sim.cursorRow = Math.min(1, sim.cursorRow + 1)
      break
    }
    case 'Up': {
      sim.cursorRow = Math.max(0, sim.cursorRow - 1)
      break
    }
    case 'Enter': {
      if (sim.stage === 'gate1') {
        sim.stage = sim.cursorRow === 0 ? 'gate2' : 'exited'
      }
      else if (sim.stage === 'gate2') {
        sim.stage = sim.cursorRow === 1 ? 'idle' : 'exited'
      }
      sim.cursorRow = 0
      break
    }
  }
}

function createClaudeGateExec(sim: ClaudeGateSimulation): ExecCommandFunction {
  const handlers: Record<string, (sub: string[]) => { stdout: string, stderr: string, exitCode: number }> = {
    'workspace list': () => ({ stdout: JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'famlr' }] }), stderr: '', exitCode: 0 }),
    'pane list': () => ({ stdout: JSON.stringify({ panes: [{ pane_id: 'w1:p1' }] }), stderr: '', exitCode: 0 }),
    'tab create': () => ({ stdout: JSON.stringify({ root_pane: { pane_id: 'w1:p2' } }), stderr: '', exitCode: 0 }),
    'agent start': () => {
      sim.stage = 'gate1'
      sim.cursorRow = 0
      return { stdout: '', stderr: '{"error":{"code":"agent_not_ready","message":"blocked during startup"}}', exitCode: 1 }
    },
    'agent get': () => {
      if (sim.stage === 'unstarted' || sim.stage === 'exited') {
        return { stdout: '', stderr: 'not found', exitCode: 1 }
      }
      const status = sim.stage === 'idle' ? 'idle' : 'blocked'
      return { stdout: JSON.stringify({ agent: { name: 'famlr-main', pane_id: 'w1:p2', agent_status: status } }), stderr: '', exitCode: 0 }
    },
    'agent read': (sub) => {
      const sourceIndex = sub.indexOf('--source')
      const isVisible = sourceIndex !== -1 && sub[sourceIndex + 1] === 'visible'
      if (!isVisible && sim.stage !== 'idle') {
        return { stdout: '', stderr: '{"error":{"code":"agent_not_idle"}}', exitCode: 1 }
      }
      return { stdout: JSON.stringify({ text: renderClaudeGateScreen(sim) }), stderr: '', exitCode: 0 }
    },
    'agent send-keys': (sub) => {
      for (const keyName of sub.slice(3)) {
        applyClaudeGateKey(sim, keyName)
      }
      return { stdout: '{"type":"ok"}', stderr: '', exitCode: 0 }
    },
  }
  return async (_bin, arguments_) => {
    const sub = arguments_.slice(2)
    const commandKey = `${sub[0] ?? ''} ${sub[1] ?? ''}`
    return handlers[commandKey]?.(sub) ?? { stdout: '{}', stderr: '', exitCode: 0 }
  }
}

interface MultiDriverHerdrState {
  kind: DriverKind
  wikiDirectory: string
  gateTemplate: string
  cursorRow: number
  isGateCleared: boolean
  hasPane: boolean
  promptsReceived: string[]
}

function renderIndexedGate(template: string, cursorRow: number): string {
  return template
    .split('\n')
    .map((line, lineIndex) => {
      if (lineIndex === 0) {
        return line
      }
      const stripped = line.replace(/^[❯›●○\s]+/, '')
      const prefix = lineIndex - 1 === cursorRow ? '❯ ' : '  '
      return `${prefix}${stripped}`
    })
    .join('\n')
}

function applyMultiDriverKey(state: MultiDriverHerdrState, keyName: string): void {
  switch (keyName) {
    case 'Down': {
      state.cursorRow = Math.min(1, state.cursorRow + 1)
      break
    }
    case 'Up': {
      state.cursorRow = Math.max(0, state.cursorRow - 1)
      break
    }
    case 'Enter': {
      const expectedRow = state.kind === 'codex' ? 1 : 0
      if (state.cursorRow === expectedRow) {
        state.isGateCleared = true
      }
      else {
        state.hasPane = false
      }
      break
    }
  }
}

function createMultiDriverHerdrExec(state: MultiDriverHerdrState): ExecCommandFunction {
  const readScreen = (): { stdout: string, stderr: string, exitCode: number } => {
    const text = state.isGateCleared
      ? `${state.kind} ready\n> `
      : renderIndexedGate(state.gateTemplate, state.cursorRow)
    return { stdout: JSON.stringify({ text }), stderr: '', exitCode: 0 }
  }
  const handleSendKeys = (sub: string[]): { stdout: string, stderr: string, exitCode: number } => {
    for (const keyName of sub.slice(3)) {
      applyMultiDriverKey(state, keyName)
    }
    return { stdout: '{"type":"ok"}', stderr: '', exitCode: 0 }
  }
  const handlers: Record<string, (sub: string[]) => { stdout: string, stderr: string, exitCode: number }> = {
    'workspace list': () => ({ stdout: JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'famlr' }] }), stderr: '', exitCode: 0 }),
    'pane list': () => ({
      stdout: JSON.stringify({
        panes: [
          { pane_id: 'w1:p1' },
          ...(state.hasPane
            ? [{ pane_id: 'w1:p2', title: 'famlr-main', agent_status: state.isGateCleared ? 'idle' : 'blocked', cwd: state.wikiDirectory }]
            : []),
        ],
      }),
      stderr: '',
      exitCode: 0,
    }),
    'tab create': () => {
      state.hasPane = true
      return { stdout: JSON.stringify({ root_pane: { pane_id: 'w1:p2' } }), stderr: '', exitCode: 0 }
    },
    'pane close': () => {
      state.hasPane = false
      return { stdout: '{}', stderr: '', exitCode: 0 }
    },
    'agent start': (sub) => {
      const requestedKind = sub[sub.indexOf('--kind') + 1] ?? ''
      if (!HERDR_NATIVE_KINDS.has(requestedKind)) {
        return { stdout: '', stderr: `error: invalid value '${requestedKind}' for '--kind <KIND>'`, exitCode: 2 }
      }
      return { stdout: '', stderr: '{"error":{"code":"agent_not_ready","message":"blocked during startup"}}', exitCode: 1 }
    },
    'pane run': () => ({ stdout: '{"type":"ok"}', stderr: '', exitCode: 0 }),
    'agent get': () => {
      if (!state.hasPane || !HERDR_NATIVE_KINDS.has(state.kind)) {
        return { stdout: '', stderr: 'not found', exitCode: 1 }
      }
      return {
        stdout: JSON.stringify({
          agent: { name: 'famlr-main', pane_id: 'w1:p2', agent_status: state.isGateCleared ? 'idle' : 'blocked', cwd: state.wikiDirectory, agent: state.kind },
        }),
        stderr: '',
        exitCode: 0,
      }
    },
    'agent read': readScreen,
    'pane read': readScreen,
    'agent send-keys': handleSendKeys,
    'pane send-keys': handleSendKeys,
    'agent prompt': (sub) => {
      state.promptsReceived.push(sub[3] ?? '')
      return { stdout: '{"type":"ok"}', stderr: '', exitCode: 0 }
    },
    'pane send-text': (sub) => {
      state.promptsReceived.push(sub[3] ?? '')
      return { stdout: '{"type":"ok"}', stderr: '', exitCode: 0 }
    },
  }
  return async (_bin, arguments_) => {
    const sub = arguments_.slice(2)
    const commandKey = `${sub[0] ?? ''} ${sub[1] ?? ''}`
    return handlers[commandKey]?.(sub) ?? { stdout: '{}', stderr: '', exitCode: 0 }
  }
}

function assertDriverNonInteractiveFlags(
  kind: DriverKind,
  launchArguments: string[],
  paths: { runtimeDirectory: string, wikiDirectory: string },
): void {
  switch (kind) {
    case 'codex': {
      expect(launchArguments).toContain('check_for_update_on_startup=false')
      expect(launchArguments.some(item => item.includes('.trust_level="trusted"'))).toBe(true)
      break
    }
    case 'traex': {
      expect(launchArguments).toContain('--dangerously-bypass-approvals-and-sandbox')
      expect(launchArguments).toContain('check_for_update_on_startup=false')
      expect(launchArguments.some(item => item.startsWith('notify='))).toBe(true)
      expect(launchArguments.some(item => item.includes('.trust_level="trusted"'))).toBe(true)
      break
    }
    case 'agy': {
      const settingsPath = path.join(paths.runtimeDirectory, 'agy-settings.json')
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
        trustedWorkspaces?: string[]
        security?: unknown
        mcpServers?: unknown
      }
      expect(settings.trustedWorkspaces).toContain(paths.wikiDirectory)
      expect(settings.trustedWorkspaces).toContain(fs.realpathSync(paths.wikiDirectory))
      expect(settings.security).toBeUndefined()
      expect(settings.mcpServers).toBeUndefined()
      break
    }
    case 'pi': {
      expect(launchArguments).toContain('--approve')
      expect(fs.existsSync(path.join(paths.wikiDirectory, '.pi', 'mcp.json'))).toBe(true)
      const gitExclude = fs.readFileSync(path.join(paths.wikiDirectory, '.git', 'info', 'exclude'), 'utf8')
      expect(gitExclude).toContain('.pi/')
      break
    }
    case 'dsh': {
      expect(launchArguments).toContain('--model')
      expect(launchArguments).toContain(`model-${kind}`)
      break
    }
    case 'claude': {
      expect(launchArguments).toContain('--dangerously-skip-permissions')
      break
    }
  }
}

function writeInteractiveDriverShim(binDirectory: string, inboxDirectory: string, kind: DriverKind): void {
  const scriptPath = path.join(binDirectory, kind)
  const outFile = path.join(inboxDirectory, `${kind}.txt`)
  const scriptBody = [
    `#!${process.execPath}`,
    `const fs = require('node:fs');`,
    `const readline = require('node:readline');`,
    `const outFile = ${JSON.stringify(outFile)};`,
    `let gateCleared = false;`,
    `let cursor = 0;`,
    `function renderGate() {`,
    String.raw`  process.stdout.write('\x1bcQuick safety check: Do you trust the files in this folder?\n');`,
    String.raw`  process.stdout.write((cursor === 0 ? '❯ ' : '  ') + '1. Yes, I trust this folder\n');`,
    String.raw`  process.stdout.write((cursor === 1 ? '❯ ' : '  ') + '2. No, exit\n');`,
    `}`,
    `renderGate();`,
    `if (process.stdin.isTTY) process.stdin.setRawMode(true);`,
    `readline.emitKeypressEvents(process.stdin);`,
    `let lineBuf = '';`,
    `process.stdin.on('keypress', (str, key) => {`,
    `  if (!gateCleared) {`,
    `    if (key && key.name === 'down') { cursor = 1; renderGate(); return; }`,
    `    if (key && key.name === 'up') { cursor = 0; renderGate(); return; }`,
    `    if (key && (key.name === 'return' || key.name === 'enter')) {`,
    `      if (cursor !== 0) process.exit(1);`,
    `      gateCleared = true;`,
    `      if (process.stdin.isTTY) process.stdin.setRawMode(false);`,
    String.raw`      process.stdout.write('\nAgent ${kind} ready\n> ');`,
    `      return;`,
    `    }`,
    `    return;`,
    `  }`,
    `  if (key && (key.name === 'return' || key.name === 'enter')) {`,
    String.raw`    fs.appendFileSync(outFile, lineBuf + '\n', 'utf8');`,
    `    lineBuf = '';`,
    String.raw`    process.stdout.write('\n> ');`,
    `  } else if (typeof str === 'string') {`,
    `    lineBuf += str;`,
    `  }`,
    `});`,
    `process.stdin.resume();`,
    '',
  ].join('\n')
  fs.writeFileSync(scriptPath, scriptBody, { mode: 0o755 })
}

async function pollUntilInboxContains(
  manager: SessionManager,
  inboxFile: string,
  expectedToken: string,
): Promise<string> {
  let deliveredText = ''
  for (let poll = 0; poll < 20; poll += 1) {
    await sleep(150)
    await manager.pollAgents()
    if (!fs.existsSync(inboxFile)) {
      continue
    }
    deliveredText = fs.readFileSync(inboxFile, 'utf8')
    if (deliveredText.includes(expectedToken)) {
      return deliveredText
    }
  }
  return deliveredText
}

describe('main agent startup hang reproduction across all 6 drivers', () => {
  it('repro 1: ClaudeDriver & HerdrHost do not exit when Gate 1 defaults cursor to Option 1 (Yes) and alternate-screen requires --source visible', async () => {
    const baseDirectory = makeTemporaryDirectory()
    const drivers = createBuiltinDrivers()
    const claudeSpec = drivers.claude.prepareLaunch({
      agentName: 'famlr-main',
      role: 'main',
      famlrHome: baseDirectory,
      runtimeDir: path.join(baseDirectory, 'runtime', 'famlr-main'),
      socketPath: path.join(baseDirectory, 'famlr.sock'),
      systemPrompt: 'Main prompt',
      cwd: path.join(baseDirectory, 'wiki'),
    })
    const settingsJson = JSON.parse(fs.readFileSync(claudeSpec.hooksPath, 'utf8')) as Record<string, unknown>
    expect(settingsJson.skipDangerousModePermissionPrompt).toBe(true)

    const sim: ClaudeGateSimulation = { stage: 'unstarted', cursorRow: 0 }
    const host = new HerdrHost({
      sessionName: 'repro-claude',
      defaultCwd: baseDirectory,
      exec: createClaudeGateExec(sim),
    })

    const pane = await host.ensureAgentPane({
      agentName: 'famlr-main',
      kind: 'claude',
      cwd: path.join(baseDirectory, 'wiki'),
      args: claudeSpec.args,
      env: claudeSpec.env,
    })
    expect(sim.stage).toBe('idle')
    expect(pane.state).toBe('idle')
  })

  it('repro 2: all 6 drivers pass non-interactive startup flags/configs so first-run trust & update dialogs are suppressed', () => {
    const baseDirectory = makeTemporaryDirectory()
    const wikiDirectory = path.join(baseDirectory, 'wiki')
    fs.mkdirSync(path.join(wikiDirectory, '.git'), { recursive: true })
    const drivers = createBuiltinDrivers()

    for (const kind of DRIVER_KINDS) {
      const runtimeDirectory = path.join(baseDirectory, 'runtime', `main-${kind}`)
      const spec = drivers[kind].prepareLaunch({
        agentName: 'famlr-main',
        role: 'main',
        famlrHome: baseDirectory,
        runtimeDir: runtimeDirectory,
        socketPath: path.join(baseDirectory, 'famlr.sock'),
        systemPrompt: `Main prompt for ${kind}`,
        model: `model-${kind}`,
        cwd: wikiDirectory,
      })
      assertDriverNonInteractiveFlags(kind, spec.args, { runtimeDirectory, wikiDirectory })
    }
  })

  it('repro 3: HerdrHost boots and delivers prompt for ALL 6 drivers (including non-native traex/dsh, pi project trust, codex update skip, and agy folder trust)', async () => {
    const baseDirectory = makeTemporaryDirectory()
    const wikiDirectory = path.join(baseDirectory, 'wiki')
    fs.mkdirSync(wikiDirectory, { recursive: true })
    const drivers = createBuiltinDrivers()

    const gateByKind: Record<DriverKind, string> = {
      claude: 'Do you trust the files in this folder?\n❯ 1. Yes, proceed\n  2. No, exit',
      codex: 'Update available! 0.115.0 -> 0.116.0\n› 1. Update now\n  2. Skip',
      agy: 'Do you trust the files in this folder?\n● 1. Trust folder\n○ 2. Don\'t trust',
      pi: 'Approve project configuration (.agents/skills, .pi/mcp.json)?\n❯ 1. Yes, approve project\n  2. No, reject',
      traex: 'Allow TRAE CLI to work in this folder without asking for approval?\n❯ 1. Yes, trust this folder\n  2. No, exit',
      dsh: 'Workspace safety check: trust directory contents?\n❯ 1. Yes, continue\n  2. Quit',
    }

    for (const kind of DRIVER_KINDS) {
      const simState: MultiDriverHerdrState = {
        kind,
        wikiDirectory,
        gateTemplate: gateByKind[kind],
        cursorRow: 0,
        isGateCleared: false,
        hasPane: false,
        promptsReceived: [],
      }

      const host = new HerdrHost({
        sessionName: `repro-${kind}`,
        defaultCwd: baseDirectory,
        exec: createMultiDriverHerdrExec(simState),
      })

      const launch = drivers[kind].prepareLaunch({
        agentName: 'famlr-main',
        role: 'main',
        famlrHome: baseDirectory,
        runtimeDir: path.join(baseDirectory, 'runtime', kind),
        socketPath: path.join(baseDirectory, 'famlr.sock'),
        systemPrompt: 'Main prompt',
        cwd: wikiDirectory,
      })

      const pane = await host.ensureAgentPane({
        agentName: 'famlr-main',
        kind: launch.herdrKind,
        cwd: wikiDirectory,
        args: launch.args,
        env: launch.env,
      })
      expect(pane.paneId, `driver=${kind} should open pane`).toBe('w1:p2')
      expect(simState.isGateCleared, `driver=${kind} should clear startup gate`).toBe(true)

      await host.submitPrompt('famlr-main', `ping-${kind}`)
      expect(simState.promptsReceived, `driver=${kind} should receive prompt`).toContain(`ping-${kind}`)
    }
  })

  it('repro 4: SessionManager + DeliveryQueue flushes queued initial main message across all 6 drivers when startup transitions blocked/working/unknown -> idle', async () => {
    for (const kind of DRIVER_KINDS) {
      const baseDirectory = makeTemporaryDirectory()
      const store = openSqliteStore(path.join(baseDirectory, 'state.db'))
      let nowMs = Date.parse('2026-11-29T10:00:00.000Z')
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
      const paneHolder: { state: 'missing' | 'blocked' | 'working' | 'unknown' | 'idle' } = { state: 'missing' }
      const submitted: string[] = []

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
          ensureAgentPane: async () => {
            paneHolder.state = kind === 'claude' || kind === 'pi' ? 'blocked' : 'working'
            return { paneId: 'w1:p2', agentName: 'famlr-main', state: paneHolder.state }
          },
          getAgentState: async () => paneHolder.state,
          getAgentInfo: async () => (paneHolder.state === 'missing'
            ? undefined
            : { paneId: 'w1:p2', agentName: 'famlr-main', state: paneHolder.state }),
          submitPrompt: async (_agentName, text) => {
            submitted.push(text)
            paneHolder.state = 'working'
          },
          sendKeys: async () => {},
          readOutput: async () => '',
          reportMetadata: async () => {},
          closePane: async () => {
            paneHolder.state = 'missing'
          },
          attachCommand: () => ['herdr', 'attach'],
        },
        drivers: createBuiltinDrivers(),
        famlrHome: baseDirectory,
        defaultCwd: baseDirectory,
        wikiDir: path.join(baseDirectory, 'wiki'),
        runtimeDir: path.join(baseDirectory, 'runtime'),
        socketPath: path.join(baseDirectory, 'famlr.sock'),
        getPolicy: () => policy,
        now: () => new Date(nowMs).toISOString(),
        detectInstalledDrivers: () => new Set(DRIVER_KINDS),
      })

      engine.receive(makeOwnerTrigger(`trg_${kind}`, `Hello main via ${kind}`, new Date(nowMs).toISOString()))
      nowMs += 100
      engine.evaluateDue()
      await effects.drain()

      expect(submitted).toHaveLength(0)

      if (paneHolder.state === 'working') {
        paneHolder.state = 'unknown'
        await manager.pollAgents()
      }
      paneHolder.state = 'idle'
      await manager.pollAgents()

      expect(submitted, `driver=${kind} should flush queued initial candidate once main settles to idle`).toHaveLength(1)
      expect(submitted[0]).toContain(`Hello main via ${kind}`)
      store.close()
    }
  })

  it('repro 5: TmuxHost detects interactive startup gate as blocked (not idle after quiescenceMs) and accepts it cleanly', async () => {
    const cwd = makeTemporaryDirectory()
    let currentTime = 1000
    let paneScreen = 'Quick safety check: Is this a project you created or one you trust?\n❯ 1. Yes, I trust this folder\n  2. No, exit'

    const tmux = new TmuxHost({
      sessionName: 'repro-tmux',
      defaultCwd: cwd,
      quiescenceMs: 3000,
      now: () => currentTime,
      exec: async (_bin, arguments_) => {
        const sub = arguments_[0]
        if (sub === 'has-session') {
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        if (sub === 'list-panes') {
          return { stdout: '%1\tfamlr-main\n', stderr: '', exitCode: 0 }
        }
        if (sub === 'new-window') {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        if (sub === 'capture-pane') {
          return { stdout: paneScreen, stderr: '', exitCode: 0 }
        }
        if (sub === 'send-keys' && arguments_.includes('Enter') && paneScreen.includes('Quick safety check')) {
          paneScreen = 'Agent ready\n❯ '
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    await tmux.getAgentState('famlr-main')
    currentTime += 4000
    const state = await tmux.getAgentState('famlr-main')
    expect(state).toBe('blocked')
    expect(await tmux.tryAcceptStartupGate('famlr-main', 'claude')).toBe(true)
    expect(await tmux.getAgentState('famlr-main')).toBe('working')
    currentTime += 3500
    expect(await tmux.getAgentState('famlr-main')).toBe('idle')
  })

  it('repro 6: live tmux E2E boots famlr-main with a real interactive startup gate and delivers candidate for all 6 drivers', async () => {
    const baseDirectory = makeTemporaryDirectory()
    const binDirectory = path.join(baseDirectory, 'bin')
    const inboxDirectory = path.join(baseDirectory, 'inbox')
    fs.mkdirSync(binDirectory, { recursive: true })
    fs.mkdirSync(inboxDirectory, { recursive: true })

    for (const kind of DRIVER_KINDS) {
      writeInteractiveDriverShim(binDirectory, inboxDirectory, kind)
    }

    const previousPath = process.env.PATH ?? ''
    const previousZdotdir = process.env.ZDOTDIR
    process.env.PATH = `${binDirectory}${path.delimiter}${previousPath}`
    process.env.ZDOTDIR = baseDirectory
    try {
      for (const kind of DRIVER_KINDS) {
        const sessionName = `famlr-live-${kind}-${process.pid}-${Date.now()}`
        liveTmuxSessions.push(sessionName)
        const homeDirectory = path.join(baseDirectory, `home-${kind}`)
        fs.mkdirSync(homeDirectory, { recursive: true })
        const store = openSqliteStore(path.join(homeDirectory, 'state.db'))
        let nowMs = Date.parse('2026-11-29T10:00:00.000Z')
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

        const tmuxHost = new TmuxHost({
          sessionName,
          defaultCwd: homeDirectory,
          quiescenceMs: 300,
          exec: async (command, arguments_, options) => defaultExecCommand(command, ['-L', sessionName, ...arguments_], options),
        })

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
          host: tmuxHost,
          drivers: createBuiltinDrivers(),
          famlrHome: homeDirectory,
          defaultCwd: homeDirectory,
          wikiDir: path.join(homeDirectory, 'wiki'),
          runtimeDir: path.join(homeDirectory, 'runtime'),
          socketPath: path.join(homeDirectory, 'famlr.sock'),
          getPolicy: () => policy,
          now: () => new Date(nowMs).toISOString(),
          detectInstalledDrivers: () => new Set(DRIVER_KINDS),
        })

        const expectedToken = `LIVE_PING_${kind}`
        engine.receive(makeOwnerTrigger(`live_trg_${kind}`, expectedToken, new Date(nowMs).toISOString()))
        nowMs += 100
        engine.evaluateDue()
        await effects.drain()

        const inboxFile = path.join(inboxDirectory, `${kind}.txt`)
        const deliveredText = await pollUntilInboxContains(manager, inboxFile, expectedToken)
        expect(deliveredText, `live tmux main agent (${kind}) should clear gate and receive candidate`).toContain(expectedToken)
        store.close()
      }
    }
    finally {
      process.env.PATH = previousPath
      if (previousZdotdir === undefined) {
        delete process.env.ZDOTDIR
      }
      else {
        process.env.ZDOTDIR = previousZdotdir
      }
    }
  }, 30_000)
})
