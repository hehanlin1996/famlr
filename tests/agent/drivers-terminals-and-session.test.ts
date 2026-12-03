import type { DriverKind, DriverLaunchContext } from '../../src/agent/driver.ts'
import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  ExecCommandFunction,
  PaneInfo,
  PaneMetadata,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import type { Assignment, Candidate, Ticket, Trigger } from '../../src/core/index.ts'
import type { PolicyConfig, SourceRecord, SqliteStore } from '../../src/store/index.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgyDriver,
  asDriverKind,
  ClaudeDriver,
  CodexDriver,
  createBuiltinDrivers,
  detectInstalledDrivers,
  DRIVER_KINDS,
  DshDriver,
  PiDriver,
  resolveAvailableExecutorDrivers,
  resolveExecutorModel,
  TraexDriver,
  validateExecutorRouteDriver,
} from '../../src/agent/driver.ts'
import {
  composeExecutorPrompt,
  composeMainPrompt,
  formatCandidateEnvelope,
  formatWorkerEnvelope,
  renderWikiIndex,
} from '../../src/agent/prompt-composer.ts'
import { SessionManager } from '../../src/agent/session/index.ts'
import { HerdrHost, TmuxHost } from '../../src/agent/terminal-host.ts'
import { defaultExecCommand, normalizePaneState } from '../../src/agent/terminal/types.ts'
import { initFamlrHome } from '../../src/cli/init.ts'
import { buildPolicyView, Engine } from '../../src/core/index.ts'
import {
  DurableOutbox,
  EffectsQueue,
  openSqliteStore,
  PolicyConfigSchema,
} from '../../src/store/index.ts'

const temporaryDirectories: string[] = []
const openStores: SqliteStore[] = []

function makeTemporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

function makeLaunchContext(overrides: Partial<DriverLaunchContext> = {}): DriverLaunchContext {
  const root = overrides.runtimeDir ?? makeTemporaryDirectory('famlr-driver-')
  const cwd = overrides.cwd ?? path.join(root, 'cwd')
  fs.mkdirSync(cwd, { recursive: true })
  return {
    agentName: 'worker-t1',
    role: 'executor',
    runtimeDir: path.join(root, 'runtime'),
    socketPath: path.join(root, 'famlr.sock'),
    systemPrompt: 'System prompt body',
    cwd,
    ...overrides,
  }
}

function makePolicy(overrides: Partial<PolicyConfig> = {}): PolicyConfig {
  return PolicyConfigSchema.parse({
    defaultMainDriver: 'claude',
    defaultExecutorDriver: 'claude',
    ...overrides,
  })
}

class MemoryTerminalHost implements TerminalHost {
  private paneSeq = 0
  panes = new Map<string, PaneInfo>()
  submittedPrompts: Array<{ agentName: string, text: string }> = []
  closedPanes: string[] = []
  metadataUpdates: Array<{ paneId: string, meta: PaneMetadata }> = []

  async ensureSession(): Promise<void> {}

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    const existing = this.panes.get(spec.agentName)
    if (existing && existing.state !== 'missing') {
      return existing
    }
    this.paneSeq += 1
    const pane: PaneInfo = {
      paneId: `w1:p${this.paneSeq}`,
      agentName: spec.agentName,
      state: 'idle',
      cwd: spec.cwd,
      kind: spec.kind,
      sessionId: `sess-${this.paneSeq}`,
    }
    this.panes.set(spec.agentName, pane)
    return pane
  }

  async getAgentState(agentName: string): Promise<AgentPaneState> {
    return this.panes.get(agentName)?.state ?? 'missing'
  }

  async getAgentInfo(agentName: string): Promise<PaneInfo | undefined> {
    return this.panes.get(agentName)
  }

  async submitPrompt(agentName: string, text: string): Promise<void> {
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

  async reportMetadata(paneId: string, meta: PaneMetadata): Promise<void> {
    this.metadataUpdates.push({ paneId, meta })
  }

  async closePane(paneId: string): Promise<void> {
    this.closedPanes.push(paneId)
    for (const [name, pane] of this.panes) {
      if (pane.paneId === paneId) {
        this.panes.delete(name)
      }
    }
  }

  attachCommand(agentName: string): string[] {
    return ['herdr', '--session', 'famlr', 'agent', 'attach', agentName]
  }
}

interface SessionHarness {
  home: string
  store: SqliteStore
  effects: EffectsQueue
  outbox: DurableOutbox
  engine: Engine
  host: MemoryTerminalHost
  manager: SessionManager
  policy: PolicyConfig
}

async function createSessionHarness(policyOverrides: Partial<PolicyConfig> = {}): Promise<SessionHarness> {
  const home = makeTemporaryDirectory('famlr-session-')
  await initFamlrHome(home)
  const store = openSqliteStore(path.join(home, 'famlr.db'))
  openStores.push(store)
  let policy = makePolicy(policyOverrides)
  const effects = new EffectsQueue(store)
  const outbox = new DurableOutbox(store)
  const host = new MemoryTerminalHost()
  let manager: SessionManager | undefined
  const engine = new Engine({
    repo: store,
    outbox,
    policy: buildPolicyView(policy, new Map()),
    assessor: {
      enqueue: candidate => manager?.enqueue(candidate),
      cancel: evalId => manager?.cancel(evalId),
      isBusy: () => manager?.isBusy() ?? false,
    },
    executor: {
      startTicket: (ticketId, assignmentId) => manager?.startTicket(ticketId, assignmentId),
      deliverInputs: (ticketId, inputIds) => manager?.deliverInputs(ticketId, inputIds),
      stopTicket: (ticketId, reason) => manager?.stopTicket(ticketId, reason),
      resumeTicket: (ticketId, assignmentId) => manager?.resumeTicket(ticketId, assignmentId),
    },
    now: () => '2026-01-01T00:00:00.000Z',
  })
  manager = new SessionManager({
    engine,
    store,
    effects,
    outbox,
    host,
    drivers: createBuiltinDrivers(),
    wikiDir: path.join(home, 'wiki'),
    famlrHome: home,
    runtimeDir: path.join(home, 'runtime'),
    socketPath: path.join(home, 'famlr.sock'),
    defaultCwd: home,
    getPolicy: () => policy,
    now: () => '2026-01-01T00:00:00.000Z',
    blockedAlertChannel: () => ({ source: 'local', thread: { source: 'local', id: 'owner' } }),
    detectInstalledDrivers: () => new Set<DriverKind>(['claude', 'codex', 'agy']),
  })
  return {
    home,
    store,
    effects,
    outbox,
    engine,
    host,
    manager,
    get policy() {
      return policy
    },
    set policy(next: PolicyConfig) {
      policy = next
    },
  }
}

function createTicketWithAssignment(
  harness: SessionHarness,
  options: { id: string, driver?: DriverKind, model?: string, state?: Assignment['state'] },
): Ticket {
  const now = '2026-01-01T00:00:00.000Z'
  const ticket: Ticket = {
    id: options.id,
    slug: `slug-${options.id}`,
    title: `Title ${options.id}`,
    scope: `Scope ${options.id}`,
    origin: { triggerId: `tr-${options.id}`, triggerIds: [`tr-${options.id}`] },
    channels: [{ source: 'local', thread: { source: 'local', id: 'owner' } }],
    createdAt: now,
    updatedAt: now,
    inputs: [
      {
        id: `in-${options.id}-1`,
        kind: 'trigger',
        isOwner: true,
        text: 'Please run task',
        at: now,
      },
    ],
    undelivered: [`in-${options.id}-1`],
    assignments: [
      {
        id: `asg-${options.id}-1`,
        state: options.state ?? 'queued',
        driver: options.driver,
        model: options.model,
        createdAt: now,
      },
    ],
  }
  harness.store.tickets.save(ticket)
  return ticket
}

const execAlwaysServerNotRunning: ExecCommandFunction = async (_bin, arguments_) => {
  if (arguments_[2] === 'workspace' && arguments_[3] === 'list') {
    return { stdout: '', stderr: 'server_not_running', exitCode: 1 }
  }
  return { stdout: '', stderr: '', exitCode: 0 }
}

const execSplitFallback: ExecCommandFunction = async (_bin, arguments_) => {
  const sub = arguments_.slice(2, 4).join(' ')
  if (sub === 'agent get') {
    return { stdout: '', stderr: '', exitCode: 1 }
  }
  if (sub === 'workspace list') {
    return { stdout: JSON.stringify({ workspaces: [] }), stderr: '', exitCode: 0 }
  }
  if (sub === 'workspace create') {
    return { stdout: JSON.stringify({ result: { workspace: {}, root_pane: {} } }), stderr: '', exitCode: 0 }
  }
  if (sub === 'pane split') {
    return { stdout: JSON.stringify({ pane: { pane_id: 'w9:p9' } }), stderr: '', exitCode: 0 }
  }
  if (sub === 'agent prompt') {
    return { stdout: '', stderr: 'boom', exitCode: 1 }
  }
  return { stdout: 'raw text output', stderr: '', exitCode: 0 }
}

const execTmuxEmptyPaneId: ExecCommandFunction = async (_bin, arguments_) => {
  if (arguments_[0] === 'has-session') {
    return { stdout: '', stderr: '', exitCode: 0 }
  }
  if (arguments_[0] === 'list-panes' || arguments_[0] === 'new-window') {
    return { stdout: '', stderr: '', exitCode: 0 }
  }
  return { stdout: '', stderr: 'tmux boom', exitCode: 1 }
}

const execTabMissingPane: ExecCommandFunction = async (_bin, arguments_) => {
  const sub = arguments_.slice(2, 4).join(' ')
  if (sub === 'agent get')
    return { stdout: '', stderr: '', exitCode: 1 }
  if (sub === 'workspace list')
    return { stdout: JSON.stringify({ workspaces: [{ id: 'w1' }] }), stderr: '', exitCode: 0 }
  if (sub === 'pane list')
    return { stdout: JSON.stringify({ panes: [{ id: 'w1:p1' }] }), stderr: '', exitCode: 0 }
  return { stdout: '{}', stderr: '', exitCode: 0 }
}

function createTrustTimeoutExec(): ExecCommandFunction {
  let calls = 0
  return async (_bin, arguments_) => {
    const sub = arguments_.slice(2, 4).join(' ')
    if (sub === 'agent get') {
      calls += 1
      return calls === 1
        ? { stdout: '', stderr: '', exitCode: 1 }
        : { stdout: JSON.stringify({ pane_id: 'w1:p2', state: 'blocked' }), stderr: '', exitCode: 0 }
    }
    if (sub === 'workspace list')
      return { stdout: JSON.stringify({ workspaces: [{ id: 'w1' }] }), stderr: '', exitCode: 0 }
    if (sub === 'pane list')
      return { stdout: '', stderr: 'no panes', exitCode: 1 }
    if (sub === 'workspace create')
      return { stdout: JSON.stringify({ workspace: { id: 'w1' }, root_pane: { id: 'w1:p1' } }), stderr: '', exitCode: 0 }
    if (sub === 'tab create')
      return { stdout: JSON.stringify({ pane: { id: 'w1:p2' } }), stderr: '', exitCode: 0 }
    if (sub === 'agent start')
      return { stdout: 'agent_not_ready', stderr: '', exitCode: 1 }
    if (sub === 'agent read')
      return { stdout: JSON.stringify({ output: 'trust this folder' }), stderr: '', exitCode: 0 }
    return { stdout: '{}', stderr: '', exitCode: 0 }
  }
}

afterEach(() => {
  vi.useRealTimers()
  for (const store of openStores.splice(0)) {
    store.close()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('e2E: agent drivers & helpers', () => {
  it('resolves driver kinds, installed sets, available drivers, validation, and models', () => {
    expect(DRIVER_KINDS).toEqual(['claude', 'codex', 'agy', 'traex', 'pi', 'dsh'])
    expect(asDriverKind('claude')).toBe('claude')
    expect(asDriverKind('unknown-driver')).toBeUndefined()

    const detected = detectInstalledDrivers(bin => bin === 'claude' || bin === 'pi')
    expect([...detected]).toEqual(['claude', 'pi'])
    expect(detectInstalledDrivers()).toBeInstanceOf(Set)

    const policy = makePolicy({
      defaultExecutorDriver: 'codex',
      defaultExecutorModel: 'gpt-5',
      executorDrivers: {
        codex: { enabled: true },
        claude: { enabled: false, defaultModel: 'sonnet' },
        pi: { enabled: true, defaultModel: 'pi-fast' },
      },
    })
    expect(resolveAvailableExecutorDrivers(policy, new Set(['claude', 'codex', 'pi']))).toEqual(['codex', 'pi'])
    expect(validateExecutorRouteDriver(undefined, policy, () => new Set(['codex']))).toBeUndefined()
    expect(validateExecutorRouteDriver('pi', policy, () => new Set(['codex', 'pi']))).toBeUndefined()
    expect(validateExecutorRouteDriver('claude', policy, () => new Set(['codex']))).toContain('not available')
    expect(validateExecutorRouteDriver('bogus', policy, () => new Set())).toContain('Available drivers: none')

    const disabledDefaultPolicy = makePolicy({
      defaultExecutorDriver: 'claude',
      executorDrivers: { claude: { enabled: false } },
    })
    expect(validateExecutorRouteDriver(undefined, disabledDefaultPolicy, () => new Set(['codex']))).toContain('disabled')

    expect(resolveExecutorModel(policy, 'codex', 'explicit')).toBe('explicit')
    expect(resolveExecutorModel(policy, 'pi')).toBe('pi-fast')
    expect(resolveExecutorModel(policy, 'codex')).toBe('gpt-5')
    expect(resolveExecutorModel(policy, 'agy')).toBeUndefined()
  })

  it('prepares ClaudeDriver and CodexDriver launch specs with resume, session, model, and hooks', () => {
    const drivers = createBuiltinDrivers()
    const baseDirectory = makeTemporaryDirectory('famlr-claude-codex-')
    const famlrBinPath = path.join(baseDirectory, 'famlr.js')
    const mcpPath = path.join(baseDirectory, 'mcp.mjs')

    expect(drivers.claude).toBeInstanceOf(ClaudeDriver)
    expect(drivers.codex).toBeInstanceOf(CodexDriver)

    const claudeResume = drivers.claude.prepareLaunch(makeLaunchContext({
      famlrHome: baseDirectory,
      ticketId: 'T-1',
      busToken: 'tok-1',
      famlrBin: famlrBinPath,
      mcpCommand: mcpPath,
      mcpArgs: ['--stdio'],
      resumeSessionId: 'sess-old',
      model: 'opus',
    }))
    expect(claudeResume.args).toContain('--resume')
    expect(claudeResume.args).toContain('sess-old')
    expect(claudeResume.args).toContain('--model')
    expect(claudeResume.env.FAMLR_HOME).toBe(baseDirectory)
    expect(claudeResume.env.FAMLR_TICKET_ID).toBe('T-1')
    expect(claudeResume.env.FAMLR_BUS_TOKEN).toBe('tok-1')
    expect(fs.existsSync(claudeResume.mcpConfigPath)).toBe(true)
    expect(fs.readFileSync(claudeResume.hooksPath, 'utf8')).toContain(famlrBinPath)

    const claudeNew = drivers.claude.prepareLaunch(makeLaunchContext({ sessionId: 'sess-new' }))
    expect(claudeNew.args).toContain('--session-id')
    expect(claudeNew.args).toContain('sess-new')

    const codexSpec = drivers.codex.prepareLaunch(makeLaunchContext({
      resumeSessionId: 'codex-1',
      autonomous: false,
      model: 'o3',
    }))
    expect(codexSpec.args.slice(0, 2)).toEqual(['resume', 'codex-1'])
    expect(codexSpec.args).not.toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(codexSpec.args).toContain('model="o3"')

    const codexAuto = drivers.codex.prepareLaunch(makeLaunchContext())
    expect(codexAuto.args).toContain('--dangerously-bypass-approvals-and-sandbox')
  })

  it('prepares AgyDriver, TraexDriver, PiDriver, and DshDriver launch specs', () => {
    const drivers = createBuiltinDrivers()
    expect(drivers.agy).toBeInstanceOf(AgyDriver)
    expect(drivers.traex).toBeInstanceOf(TraexDriver)
    expect(drivers.pi).toBeInstanceOf(PiDriver)
    expect(drivers.dsh).toBeInstanceOf(DshDriver)

    const agyContext = makeLaunchContext({
      resumeSessionId: 'agy-1',
      autonomous: false,
      model: 'gemini-2.5-pro',
    })
    fs.mkdirSync(path.join(agyContext.cwd, '.git'), { recursive: true })
    fs.writeFileSync(path.join(agyContext.cwd, '.gitignore'), 'node_modules', 'utf8')
    const agySpec = drivers.agy.prepareLaunch(agyContext)
    expect(agySpec.args).toContain('--resume')
    expect(agySpec.args).not.toContain('--dangerously-skip-permissions')
    expect(agySpec.args).toContain('--model')
    expect(fs.readFileSync(path.join(agyContext.cwd, '.gitignore'), 'utf8')).toBe('node_modules')
    const agyExcludePath = path.join(agyContext.cwd, '.git', 'info', 'exclude')
    expect(fs.readFileSync(agyExcludePath, 'utf8')).toContain('.agents/plugins/famlr/')
    drivers.agy.prepareLaunch(agyContext)
    const lines = fs.readFileSync(agyExcludePath, 'utf8')
      .split('\n')
      .filter(line => line.includes('.agents/plugins/famlr/'))
    expect(lines).toHaveLength(1)

    const traexSpec = drivers.traex.prepareLaunch(makeLaunchContext({ resumeSessionId: 'tx-1', model: 'traex-m' }))
    expect(traexSpec.args.slice(0, 3)).toEqual(['exec', 'resume', 'tx-1'])
    expect(traexSpec.args).toContain('model="traex-m"')

    const piResume = drivers.pi.prepareLaunch(makeLaunchContext({ resumeSessionId: 'pi-1', model: 'pi-m' }))
    expect(piResume.args).toContain('--session')
    expect(piResume.env.PI_MCP_CONFIG).toBe(piResume.mcpConfigPath)
    const piHooks = JSON.parse(fs.readFileSync(piResume.hooksPath, 'utf8')) as { stop?: string }
    expect(piHooks.stop).toContain('hook-event')
    expect(piHooks.stop).toContain('--event')
    const piSession = drivers.pi.prepareLaunch(makeLaunchContext({ sessionId: 'pi-new' }))
    expect(piSession.args).toContain('--session-id')

    const dshSpec = drivers.dsh.prepareLaunch(makeLaunchContext({
      dshProfile: 'custom',
      resumeSessionId: 'dsh-1',
      autonomous: false,
    }))
    expect(dshSpec.args).toEqual(['--profile', 'custom', '--session-id', 'dsh-1'])
    expect(dshSpec.env.DSH_MCP_CONFIG).toBe(dshSpec.mcpConfigPath)
    expect(dshSpec.env.DSH_SYSTEM_PROMPT_FILE).toBe(dshSpec.promptPath)
    const dshHooks = JSON.parse(fs.readFileSync(dshSpec.hooksPath, 'utf8')) as { stop?: string }
    expect(dshHooks.stop).toContain('hook-event')
    expect(dshHooks.stop).toContain('--event')

    const dshAuto = drivers.dsh.prepareLaunch(makeLaunchContext())
    expect(dshAuto.args).toEqual(['--profile', 'tui', '--approval-policy', 'never'])

    // Exercise default/no-resume/no-model/no-git branches across drivers
    const agyNoGit = drivers.agy.prepareLaunch(makeLaunchContext({ autonomous: true }))
    expect(agyNoGit.args).toContain('--dangerously-skip-permissions')
    expect(agyNoGit.args).not.toContain('--resume')

    const claudeMinimal = drivers.claude.prepareLaunch(makeLaunchContext({ autonomous: false }))
    expect(claudeMinimal.args).not.toContain('--resume')
    expect(claudeMinimal.args).not.toContain('--model')
    expect(claudeMinimal.args).not.toContain('--dangerously-skip-permissions')

    const traexMinimal = drivers.traex.prepareLaunch(makeLaunchContext({ autonomous: false }))
    expect(traexMinimal.args[0]).toBe('-c')
    const traexAuto = drivers.traex.prepareLaunch(makeLaunchContext())
    expect(traexAuto.args).toContain('--dangerously-bypass-approvals-and-sandbox')

    const piMinimal = drivers.pi.prepareLaunch(makeLaunchContext({ autonomous: false }))
    expect(piMinimal.args).toEqual(['--append-system-prompt', piMinimal.promptPath])
    const piAuto = drivers.pi.prepareLaunch(makeLaunchContext())
    expect(piAuto.args).toEqual(['--append-system-prompt', piAuto.promptPath, '--approve'])

    const dshWithModel = drivers.dsh.prepareLaunch(makeLaunchContext({ model: 'deepseek-chat' }))
    expect(dshWithModel.args).toContain('--model')
    expect(dshWithModel.args).toContain('deepseek-chat')
  })
})

describe('e2E: HerdrHost and terminal types', () => {
  it('normalizes pane states and runs defaultExecCommand on success and failure', async () => {
    expect(normalizePaneState('idle')).toBe('idle')
    expect(normalizePaneState('blocked')).toBe('blocked')
    expect(normalizePaneState('invalid')).toBe('unknown')
    expect(normalizePaneState(123)).toBe('unknown')

    const ok = await defaultExecCommand(process.execPath, ['-e', 'process.stdout.write("hi")'])
    expect(ok).toEqual({ stdout: 'hi', stderr: '', exitCode: 0 })

    const fail = await defaultExecCommand(process.execPath, ['-e', 'process.stderr.write("bad"); process.exit(2)'])
    expect(fail.exitCode).toBe(2)
    expect(fail.stderr).toBe('bad')
  })

  it('reuses existing workspace, creates tabs, reads output, reports metadata, and closes panes', async () => {
    const cwd = makeTemporaryDirectory('famlr-herdr-cwd-')
    const calls: string[][] = []
    const exec: ExecCommandFunction = async (_bin, arguments_) => {
      calls.push(arguments_)
      const key = arguments_.slice(2, 4).join(' ')
      if (key === 'agent get') {
        const agent = arguments_[4]
        if (agent === 'worker-new') {
          return { stdout: '', stderr: 'not found', exitCode: 1 }
        }
        return {
          stdout: JSON.stringify({
            result: {
              agent: { pane_id: 'w1:p2', name: agent, agent_status: 'idle', cwd, agent: 'claude', agent_session: { value: 's-1' } },
            },
          }),
          stderr: '',
          exitCode: 0,
        }
      }
      if (key === 'workspace list') {
        return { stdout: JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'famlr' }] }), stderr: '', exitCode: 0 }
      }
      if (key === 'pane list') {
        return { stdout: JSON.stringify({ panes: [{ pane_id: 'w1:p1' }] }), stderr: '', exitCode: 0 }
      }
      if (key === 'tab create') {
        return { stdout: JSON.stringify({ root_pane: { pane_id: 'w1:p3' } }), stderr: '', exitCode: 0 }
      }
      if (key === 'agent read') {
        return { stdout: JSON.stringify({ result: { text: 'hello output' } }), stderr: '', exitCode: 0 }
      }
      return { stdout: '{}', stderr: '', exitCode: 0 }
    }

    const host = new HerdrHost({ sessionName: 'test-sess', defaultCwd: cwd, exec })
    const existing = await host.ensureAgentPane({ agentName: 'famlr-main', kind: 'claude', cwd, args: [] })
    expect(existing.paneId).toBe('w1:p2')
    expect(existing.sessionId).toBe('s-1')

    const created = await host.ensureAgentPane({
      agentName: 'worker-new',
      kind: 'claude',
      cwd,
      args: ['--model', 'sonnet'],
      env: { FOO: 'bar' },
    })
    expect(created.paneId).toBe('w1:p3')
    expect(calls.some(c => c.includes('tab') && c.includes('create'))).toBe(true)

    expect(await host.readOutput('famlr-main', 20)).toBe('hello output')
    await host.submitPrompt('famlr-main', 'hi')
    await host.sendKeys('famlr-main', [])
    await host.sendKeys('famlr-main', ['Enter'])
    await host.reportMetadata('w1:p1', {
      title: 'Main',
      displayAgent: 'Famlr',
      stateLabels: { idle: 'Ready' },
      tokens: { ticket: 'T-1' },
    })
    await host.closePane('w1:p1')
    expect(host.attachCommand('famlr-main')).toEqual(['herdr', '--session', 'test-sess', 'agent', 'attach', 'famlr-main'])
  })

  it('creates new workspace, falls back to split pane, and handles non-zero exit errors', async () => {
    const cwd = makeTemporaryDirectory('famlr-herdr-split-')
    const host = new HerdrHost({ sessionName: 's2', defaultCwd: cwd, exec: execSplitFallback })
    const pane = await host.ensureAgentPane({ agentName: 'worker-split', kind: 'codex', cwd, args: [], env: { A: '1' } })
    expect(pane.paneId).toBe('w9:p9')
    expect(await host.getAgentState('worker-split')).toBe('missing')
    expect(await host.readOutput('worker-split')).toBe('raw text output')
    await expect(host.submitPrompt('worker-split', 'x')).rejects.toThrow('boom')
  })

  it('auto-starts herdr server on server_not_running and throws on timeout', async () => {
    vi.useFakeTimers()
    let listAttempts = 0
    let spawnCount = 0
    const execOk: ExecCommandFunction = async (_bin, arguments_) => {
      if (arguments_[2] === 'workspace' && arguments_[3] === 'list') {
        listAttempts += 1
        return listAttempts === 1
          ? { stdout: '', stderr: 'server_not_running', exitCode: 1 }
          : { stdout: JSON.stringify({ workspaces: [{ id: 'w1' }] }), stderr: '', exitCode: 0 }
      }
      if (arguments_[2] === 'pane' && arguments_[3] === 'list') {
        return { stdout: JSON.stringify({ panes: [{ id: 'w1:p1' }] }), stderr: '', exitCode: 0 }
      }
      return { stdout: '{}', stderr: '', exitCode: 0 }
    }

    const hostOk = new HerdrHost({
      sessionName: 'auto',
      exec: execOk,
      spawnServer: () => {
        spawnCount += 1
      },
    })
    const ensurePromise = hostOk.ensureSession()
    await vi.runAllTimersAsync()
    await ensurePromise
    expect(spawnCount).toBe(1)

    const hostTimeout = new HerdrHost({
      sessionName: 'timeout',
      exec: execAlwaysServerNotRunning,
      spawnServer: () => {},
    })
    const timeoutPromise = hostTimeout.ensureSession()
    const assertion = expect(timeoutPromise).rejects.toThrow('Timed out waiting for herdr')
    await vi.runAllTimersAsync()
    await assertion
  })

  it('accepts trust prompt for claude and agy, and closes pane on unrecoverable start error', async () => {
    vi.useFakeTimers()
    const cwd = makeTemporaryDirectory('famlr-herdr-trust-')
    const sentKeys: string[][] = []
    let claudePolls = 0
    const execTrust: ExecCommandFunction = async (_bin, arguments_) => {
      const sub = arguments_.slice(2, 4).join(' ')
      if (sub === 'agent get') {
        claudePolls += 1
        return claudePolls <= 2
          ? { stdout: '', stderr: '', exitCode: 1 }
          : { stdout: JSON.stringify({ pane_id: 'w1:p2', state: 'idle' }), stderr: '', exitCode: 0 }
      }
      if (sub === 'workspace list') {
        return { stdout: JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'famlr' }] }), stderr: '', exitCode: 0 }
      }
      if (sub === 'pane list') {
        return { stdout: JSON.stringify({ panes: [{ pane_id: 'w1:p1' }] }), stderr: '', exitCode: 0 }
      }
      if (sub === 'tab create') {
        return { stdout: JSON.stringify({ pane: { pane_id: 'w1:p2' } }), stderr: '', exitCode: 0 }
      }
      if (sub === 'agent start') {
        return { stdout: '', stderr: 'agent_not_ready', exitCode: 1 }
      }
      if (sub === 'agent read') {
        return { stdout: JSON.stringify({ output: 'Quick safety check: trust this folder?' }), stderr: '', exitCode: 0 }
      }
      if (sub === 'agent send-keys') {
        sentKeys.push(arguments_.slice(5))
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return { stdout: '{}', stderr: '', exitCode: 0 }
    }

    const host = new HerdrHost({ sessionName: 'trust', defaultCwd: cwd, exec: execTrust })
    const claudePromise = host.ensureAgentPane({ agentName: 'w-claude', kind: 'claude', cwd, args: [] })
    await vi.runAllTimersAsync()
    const pane = await claudePromise
    expect(pane.paneId).toBe('w1:p2')
    expect(sentKeys).toEqual([['Down'], ['Enter']])

    sentKeys.length = 0
    claudePolls = 0
    const agyPromise = host.ensureAgentPane({ agentName: 'w-agy', kind: 'agy', cwd, args: [] })
    await vi.runAllTimersAsync()
    await agyPromise
    expect(sentKeys).toEqual([['Enter']])

    const closed: string[] = []
    const execFailStart: ExecCommandFunction = async (_bin, arguments_) => {
      const sub = arguments_.slice(2, 4).join(' ')
      if (sub === 'agent get')
        return { stdout: '', stderr: '', exitCode: 1 }
      if (sub === 'workspace list')
        return { stdout: JSON.stringify({ workspaces: [{ workspace_id: 'w1' }] }), stderr: '', exitCode: 0 }
      if (sub === 'pane list')
        return { stdout: JSON.stringify({ panes: [{ pane_id: 'w1:p1' }] }), stderr: '', exitCode: 0 }
      if (sub === 'tab create')
        return { stdout: JSON.stringify({ pane: { pane_id: 'w1:p5' } }), stderr: '', exitCode: 0 }
      if (sub === 'agent start')
        return { stdout: '', stderr: 'fatal start error', exitCode: 1 }
      if (sub === 'pane close')
        closed.push(arguments_[4] ?? '')
      return { stdout: '{}', stderr: '', exitCode: 0 }
    }
    const failHost = new HerdrHost({ sessionName: 'fail', defaultCwd: cwd, exec: execFailStart })
    await expect(failHost.ensureAgentPane({ agentName: 'w-fail', kind: 'claude', cwd, args: [] }))
      .rejects
      .toThrow('fatal start error')
    expect(closed).toEqual(['w1:p5'])
  })

  it('handles HerdrHost edge cases: invalid JSON, missing pane_id, trust timeout, and non-trust output', async () => {
    vi.useFakeTimers()
    const cwd = makeTemporaryDirectory('famlr-herdr-edge-')

    const badJsonHost = new HerdrHost({
      sessionName: 'bad-json',
      defaultCwd: cwd,
      exec: async () => ({ stdout: 'not json', stderr: '', exitCode: 0 }),
    })
    expect(await badJsonHost.getAgentInfo('a')).toBeUndefined()
    await expect(badJsonHost.ensureAgentPane({ agentName: 'a', kind: 'claude', cwd, args: [] }))
      .rejects
      .toThrow('did not return a pane_id')

    const tabErrorHost = new HerdrHost({ sessionName: 'tab-err', defaultCwd: cwd, exec: execTabMissingPane })
    await expect(tabErrorHost.ensureAgentPane({ agentName: 'w-tab', kind: 'claude', cwd, args: [] }))
      .rejects
      .toThrow('herdr tab create did not return a pane_id')

    const timeoutHost = new HerdrHost({ sessionName: 'trust-to', defaultCwd: cwd, exec: createTrustTimeoutExec() })
    const trustPromise = timeoutHost.ensureAgentPane({ agentName: 'w-to', kind: 'claude', cwd, args: [] })
    const trustAssertion = expect(trustPromise).rejects.toThrow('agent_not_ready')
    await vi.runAllTimersAsync()
    await trustAssertion
  })
})

describe('e2E: TmuxHost', () => {
  it('manages sessions, panes, heuristic states, prompts, metadata, and error cases', async () => {
    const cwd = makeTemporaryDirectory('famlr-tmux-')
    let nowMs = 1000
    let hasSession = false
    let paneListOutput = ''
    let captureResult = { stdout: '$ ', stderr: '', exitCode: 0 }

    const exec: ExecCommandFunction = async (_bin, arguments_) => {
      const command = arguments_[0]
      if (command === 'has-session') {
        return { stdout: '', stderr: '', exitCode: hasSession ? 0 : 1 }
      }
      if (command === 'new-session') {
        hasSession = true
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      if (command === 'list-panes') {
        return { stdout: paneListOutput, stderr: '', exitCode: 0 }
      }
      if (command === 'new-window') {
        paneListOutput = '%1\tworker-1\n'
        return { stdout: '%1\n', stderr: '', exitCode: 0 }
      }
      if (command === 'capture-pane') {
        return captureResult
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    }

    const host = new TmuxHost({ sessionName: 'tmux-e2e', defaultCwd: cwd, quiescenceMs: 3000, now: () => nowMs, exec })
    expect(await host.getAgentInfo('worker-1')).toBeUndefined()
    expect(await host.getAgentState('worker-1')).toBe('missing')
    expect(await host.readOutput('worker-1')).toBe('')

    const created = await host.ensureAgentPane({
      agentName: 'worker-1',
      kind: 'claude',
      cwd,
      args: ['--model', 'sonnet'],
      env: { FOO: 'a\'b' },
    })
    expect(created.paneId).toBe('%1')
    expect(await host.getAgentInfo('worker-1')).toMatchObject({ paneId: '%1', state: 'idle' })

    const reused = await host.ensureAgentPane({ agentName: 'worker-1', kind: 'claude', cwd, args: [] })
    expect(reused.paneId).toBe('%1')

    captureResult = { stdout: 'running step 1', stderr: '', exitCode: 0 }
    expect(await host.getAgentState('worker-1')).toBe('working')
    nowMs += 1000
    expect(await host.getAgentState('worker-1')).toBe('working')
    nowMs += 2500
    expect(await host.getAgentState('worker-1')).toBe('idle')

    captureResult = { stdout: '', stderr: 'capture failed', exitCode: 1 }
    expect(await host.getAgentState('worker-1')).toBe('unknown')

    await host.submitPrompt('worker-1', 'hello')
    await host.sendKeys('worker-1', [])
    await host.sendKeys('worker-1', ['C-c'])
    expect(await host.readOutput('worker-1', 50)).toBe('')
    await host.reportMetadata('%1', { title: 'worker-1' })
    await host.reportMetadata('%1', {})

    // Cached paneId fallback when title changes
    paneListOutput = '%1\trenamed-title\n'
    expect(await host.getAgentInfo('worker-1')).toMatchObject({ paneId: '%1' })

    await host.closePane('%1')
    paneListOutput = ''
    await expect(host.submitPrompt('worker-1', 'nope')).rejects.toThrow('Tmux pane not found')
    await expect(host.sendKeys('worker-1', ['Enter'])).rejects.toThrow('Tmux pane not found')
    expect(host.attachCommand('worker-1')).toEqual(['tmux', 'attach-session', '-t', 'tmux-e2e'])
  })

  it('throws on tmux command failures and empty new-window pane_id', async () => {
    const cwd = makeTemporaryDirectory('famlr-tmux-err-')
    const host = new TmuxHost({ sessionName: 'tmux-err', defaultCwd: cwd, exec: execTmuxEmptyPaneId })
    await expect(host.ensureAgentPane({ agentName: 'w', kind: 'claude', cwd, args: [] }))
      .rejects
      .toThrow('did not return a pane_id')
  })
})

describe('e2E: prompt-composer', () => {
  it('composes main/executor prompts with wiki index, sources, rules, and envelopes', () => {
    const home = makeTemporaryDirectory('famlr-prompt-')
    const wikiDirectory = path.join(home, 'wiki')
    fs.mkdirSync(path.join(wikiDirectory, 'wiki', 'projects'), { recursive: true })
    fs.writeFileSync(path.join(wikiDirectory, 'wiki', 'projects', 'alpha.md'), '# Alpha', 'utf8')
    fs.writeFileSync(path.join(wikiDirectory, 'wiki', 'projects', '.hidden.md'), 'skip', 'utf8')
    fs.writeFileSync(path.join(wikiDirectory, 'IDENTITY.md'), 'Id', 'utf8')
    fs.writeFileSync(path.join(wikiDirectory, 'USER.md'), 'Owner', 'utf8')
    fs.writeFileSync(path.join(wikiDirectory, 'MEMORY.md'), 'Mem', 'utf8')
    const customPrompt = path.join(home, 'custom.md')
    fs.writeFileSync(customPrompt, 'Custom Main Base', 'utf8')

    expect(renderWikiIndex(wikiDirectory)).toContain('- projects: alpha')

    const policy = makePolicy({
      defaultMainModel: 'opus',
      defaultExecutorDriver: 'codex',
      defaultExecutorModel: 'o3',
      quietHours: { start: '23:00', end: '07:00', timezone: 'UTC' },
      rules: [
        { id: 'r1', name: 'Rule One', enabled: true, action: 'deny' },
        { id: 'r2', enabled: false, action: 'observe' },
      ],
      sourcePolicies: {
        feishu: { allowedActors: ['u1'], allowedBots: ['b1'], admission: {} },
      },
      executorDrivers: {
        codex: { enabled: false },
        claude: { enabled: true, defaultModel: 'sonnet', description: 'Fast Claude' },
      },
    })
    const sources: SourceRecord[] = [
      { id: 's1', title: 'Feishu', kind: 'feishu', command: '', mode: 'auto', enabled: true, config: {} },
      { id: 's2', title: 'Local', kind: 'local', command: '', mode: 'auto', enabled: false, config: {} },
    ]
    const mainPrompt = composeMainPrompt(wikiDirectory, policy, {
      basePromptPath: customPrompt,
      famlrHome: home,
      sources,
      installedDrivers: new Set<DriverKind>(['claude']),
    })
    expect(mainPrompt).toContain('Custom Main Base')
    expect(mainPrompt).toContain('- projects: alpha')
    expect(mainPrompt).toContain('`codex` is (disabled)')
    expect(mainPrompt).toContain('Fast Claude')

    const ticket: Ticket = {
      id: 'T-1',
      slug: 'alpha',
      title: 'Alpha Task',
      scope: 'Do alpha',
      origin: { triggerId: 'tr-1', triggerIds: ['tr-1'] },
      channels: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      inputs: [],
      undelivered: [],
      assignments: [],
    }
    const executorPrompt = composeExecutorPrompt(wikiDirectory, ticket, makePolicy(), { famlrHome: home })
    expect(executorPrompt).toContain('ticketId: T-1')

    const candidate: Candidate = {
      evalId: 'ev-1',
      threadKey: 'th-1',
      mode: 'auto',
      deadlineAt: '2026-01-01T00:05:00Z',
      triggerIds: ['tr-1'],
    }
    const localFile = path.join(home, 'a.txt')
    const specFile = path.join(home, 'spec.md')
    const trigger: Trigger = {
      id: 'tr-1',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'th-1' }],
      actor: { source: 'feishu', id: 'u1' },
      isOwner: true,
      strength: 'explicit',
      addressed: 'direct',
      scope: 'chat',
      text: 'Check attachment',
      at: '2026-01-01T00:00:00Z',
      meta: {
        attachments: [
          { kind: 'file', fileName: 'a.txt', sizeBytes: 12, localPath: localFile },
          { resourceType: 'image', fileName: 'b.png', downloadHint: 'famlr dl' },
          { kind: 'doc', downloadError: '403' },
        ],
      },
    }
    const candEnvironment = formatCandidateEnvelope(candidate, [trigger], { availableDrivers: [] })
    expect(candEnvironment).toContain('availableDrivers: none')
    expect(candEnvironment).toContain(`localPath=${localFile}`)
    expect(candEnvironment).toContain('run: famlr dl')
    expect(candEnvironment).toContain('error=403')

    const workerEnvironment = formatWorkerEnvelope(
      ticket,
      { id: 'asg-1', state: 'running', createdAt: '2026-01-01T00:00:00Z' },
      [{ id: 'in-1', kind: 'trigger', isOwner: true, text: 'Go', at: '2026-01-01T00:00:00Z' }],
      'Resumed!',
      {
        contextFields: { project: 'alpha', priority: 1, urgent: true },
        _internal: 'ignored',
        attachments: [{ kind: 'file', fileName: 'spec.md', localPath: specFile }],
      },
    )
    expect(workerEnvironment).toContain('recoveryNote: Resumed!')
    expect(workerEnvironment).toContain('project: alpha')
    expect(workerEnvironment).toContain('spec.md')

    // Minimal prompt-composer branches: empty wiki, no installed drivers, contextFields array
    const emptyWiki = makeTemporaryDirectory('famlr-empty-wiki-')
    expect(renderWikiIndex(emptyWiki)).toBe('')
    const minimalMain = composeMainPrompt(emptyWiki, makePolicy(), { installedDrivers: new Set() })
    expect(minimalMain).toContain('- rules: none')
    expect(minimalMain).toContain('- none (no enabled and installed executor drivers)')
    expect(formatCandidateEnvelope(candidate, [], { availableDrivers: ['claude'] })).toContain('availableDrivers: claude')
    const arrayContextEnvironment = formatWorkerEnvelope(
      ticket,
      { id: 'asg-2', state: 'running', createdAt: '2026-01-01T00:00:00Z' },
      [],
      undefined,
      { contextFields: ['topic'], topic: 'db', _secret: 'hide', attachments: [null, {}] },
    )
    expect(arrayContextEnvironment).toContain('topic: db')
    expect(arrayContextEnvironment).not.toContain('hide')
  })
})

describe('e2E: SessionManager, DeliveryQueue, and PaneLifecycle', () => {
  it('queues when busy/blocked, flushes on hook turn_end, and sends fallback main reply', async () => {
    const harness = await createSessionHarness()
    const ticket = createTicketWithAssignment(harness, { id: 'T1', driver: 'claude' })

    await harness.manager.deliverMainNotice('Notice 1', {
      idempotencyKey: 'fb-1',
      ticketId: ticket.id,
      purpose: 'result',
      text: 'Fallback result',
      reportedAt: '2026-01-01T00:00:00.000Z',
    })
    expect(harness.manager.isBusy()).toBe(true)

    harness.manager.enqueue({
      evalId: 'ev-1',
      threadKey: 'th-1',
      mode: 'auto',
      deadlineAt: '2026-01-01T00:01:00Z',
      triggerIds: [],
    })
    await harness.effects.drain()
    expect(harness.host.submittedPrompts).toHaveLength(1)

    const mainPane = harness.host.panes.get('famlr-main')
    if (mainPane) {
      mainPane.state = 'idle'
    }
    await harness.manager.onHookEvent({ agentName: 'famlr-main', event: 'stop' })
    expect(harness.host.submittedPrompts).toHaveLength(2)
    expect(harness.outbox.list().items.some(m => m.message.text === 'Fallback result')).toBe(true)

    harness.manager.enqueue({
      evalId: 'ev-cancel',
      threadKey: 'th-2',
      mode: 'auto',
      deadlineAt: '2026-01-01T00:01:00Z',
      triggerIds: [],
    })
    harness.manager.cancel('ev-cancel')
    await harness.effects.drain()
    expect(harness.host.submittedPrompts).toHaveLength(2)
  })

  it('starts, queues blocked alert, polls missing/idle workers, resumes, and stops tickets', async () => {
    const harness = await createSessionHarness({ maxWorkers: 1 })
    const t1 = createTicketWithAssignment(harness, { id: 'T1', driver: 'codex' })
    harness.manager.startTicket(t1.id, 'asg-T1-1')
    await harness.effects.drain()
    expect(harness.host.panes.get('worker-T1')?.kind).toBe('codex')

    const workerPane = harness.host.panes.get('worker-T1')
    if (workerPane) {
      workerPane.state = 'blocked'
    }
    t1.inputs.push({ id: 'in-T1-2', kind: 'trigger', isOwner: true, text: 'Followup', at: '2026-01-01T00:00:05Z' })
    t1.undelivered.push('in-T1-2')
    harness.store.tickets.save(t1)
    harness.manager.deliverInputs(t1.id, ['in-T1-2'])
    await harness.effects.drain()
    expect(harness.outbox.list().items.some(m => m.kind === 'attention')).toBe(true)

    if (workerPane) {
      workerPane.state = 'working'
    }
    await harness.manager.pollAgents()
    const updated = harness.store.tickets.get(t1.id)
    if (updated) {
      updated.assignments[0].state = 'running'
      updated.assignments[0].report = { state: 'waiting', summary: 'Done', at: '2026-01-01T00:01:00Z' }
      harness.store.tickets.save(updated)
    }
    if (workerPane) {
      workerPane.state = 'idle'
    }
    await harness.manager.pollAgents()
    expect(harness.host.submittedPrompts.some(p => p.text.includes('Followup'))).toBe(true)

    harness.manager.stopTicket(t1.id, 'done')
    await harness.effects.drain()
    expect(harness.host.panes.has('worker-T1')).toBe(false)
    expect(harness.manager.slots.has(t1.id)).toBe(false)
  })

  it('reconciles interrupted assignments and syncs main policy changes', async () => {
    const harness = await createSessionHarness()
    createTicketWithAssignment(harness, { id: 'T-missing', state: 'running' })
    createTicketWithAssignment(harness, { id: 'T-live', state: 'running' })
    await harness.host.ensureAgentPane({ agentName: 'worker-T-live', kind: 'claude', cwd: harness.home, args: [] })
    const livePane = harness.host.panes.get('worker-T-live')
    if (livePane) {
      livePane.state = 'working'
    }

    await harness.manager.reconcileInterruptedAssignments()
    expect(harness.store.tickets.get('T-missing')?.assignments[0].state).toBe('interrupted')
    expect(harness.manager.slots.has('T-live')).toBe(true)

    harness.host.panes.delete('worker-T-live')
    await harness.manager.pollAgents()
    expect(harness.store.tickets.get('T-live')?.assignments[0].state).toBe('interrupted')
    expect(harness.manager.slots.has('T-live')).toBe(false)

    await harness.manager.deliverMainNotice('Hello')
    harness.policy = makePolicy({ defaultMainDriver: 'codex' })
    await harness.manager.syncMainPolicy()
    expect(harness.host.panes.has('famlr-main')).toBe(true)
    const mainPane = harness.host.panes.get('famlr-main')
    if (mainPane) {
      mainPane.state = 'idle'
    }
    await harness.manager.onHookEvent({ agentName: 'famlr-main', event: 'stop', sessionId: 's-main' })
    expect(harness.host.panes.has('famlr-main')).toBe(false)

    harness.manager.resumeTicket('T-live', 'asg-T-live-1')
    await harness.effects.drain()
    expect(harness.host.submittedPrompts.some(p => p.text.includes('Resumed assignment'))).toBe(true)
  })

  it('exercises WorkerSlots priority/limit, trigger-meta merging, missing main recovery, and idle-closeable worker', async () => {
    const harness = await createSessionHarness({ maxWorkers: 1 })
    const specFile = path.join(harness.home, 'spec.md')
    harness.store.triggers.save({
      id: 'tr-meta-1',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'th-m' }],
      actor: { source: 'feishu', id: 'u-m1' },
      isOwner: false,
      strength: 'explicit',
      text: 'Trigger 1',
      at: '2026-01-01T00:00:00Z',
      meta: {
        contextFields: { a: '1' },
        attachments: [{ kind: 'file', localPath: specFile }],
      },
    })
    harness.store.triggers.save({
      id: 'tr-meta-2',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'th-m' }],
      actor: { source: 'feishu', id: 'u-owner' },
      isOwner: true,
      strength: 'explicit',
      text: 'Trigger 2',
      at: '2026-01-01T00:00:01Z',
      meta: {
        contextFields: { b: '2' },
        attachments: [{ kind: 'file', localPath: specFile }],
      },
    })

    const t1 = createTicketWithAssignment(harness, { id: 'TW1', driver: 'claude' })
    t1.inputs[0].triggerId = 'tr-meta-1'
    t1.inputs.push({ id: 'in-TW1-2', triggerId: 'tr-meta-2', kind: 'trigger', isOwner: false, text: 'More', at: '2026-01-01T00:00:01Z' })
    t1.undelivered.push('in-TW1-2')
    harness.store.tickets.save(t1)

    harness.manager.startTicket(t1.id, 'asg-TW1-1')
    await harness.effects.drain()
    expect(harness.host.submittedPrompts[0]?.text).toContain('a: 1')
    expect(harness.host.submittedPrompts[0]?.text).toContain('b: 2')

    // Second non-owner ticket cannot acquire normal slot -> deferred with Later
    const t2 = createTicketWithAssignment(harness, { id: 'TW2', driver: 'claude' })
    t2.inputs[0].isOwner = false
    harness.store.tickets.save(t2)
    harness.manager.startTicket(t2.id, 'asg-TW2-1')
    await harness.effects.tick()
    expect(harness.manager.slots.has(t2.id)).toBe(false)

    // Owner-wake ticket uses priority slot
    const t3 = createTicketWithAssignment(harness, { id: 'TW3', driver: 'claude' })
    harness.manager.startTicket(t3.id, 'asg-TW3-1')
    await harness.effects.drain()
    expect(harness.manager.slots.snapshot().priority).toBe(t3.id)

    // Idle-closeable worker closes pane on hook stop when no pending messages
    const w1Pane = harness.host.panes.get('worker-TW1')
    if (w1Pane) {
      w1Pane.state = 'idle'
    }
    const savedT1 = harness.store.tickets.get(t1.id)
    if (savedT1) {
      savedT1.assignments[0].state = 'running'
      savedT1.assignments[0].report = { state: 'waiting', summary: 'Wait', at: '2026-01-01T00:01:00Z' }
      harness.store.tickets.save(savedT1)
    }
    await harness.manager.onHookEvent({ agentName: 'worker-TW1', event: 'stop', sessionId: 'sess-tw1' })
    expect(harness.host.panes.has('worker-TW1')).toBe(false)

    // Missing main pane during pollAgents re-creates pane and delivers queued message
    await harness.manager.deliverMainNotice('First')
    harness.manager.enqueue({ evalId: 'ev-m', threadKey: 'th-m', mode: 'auto', deadlineAt: '2026-01-01T00:01:00Z', triggerIds: [] })
    await harness.effects.drain()
    harness.host.panes.delete('famlr-main')
    await harness.manager.pollAgents()
    expect(harness.host.panes.has('famlr-main')).toBe(true)
  })

  it('covers agy worker, deliverInputs respawn, hook blocked/working, and trigger-meta array merge', async () => {
    const harness = await createSessionHarness({ maxWorkers: 2 })
    harness.store.triggers.save({
      id: 'tr-arr-1',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'th-a' }],
      actor: { source: 'feishu', id: 'u-owner' },
      isOwner: true,
      strength: 'explicit',
      text: 'A1',
      at: '2026-01-01T00:00:00Z',
      meta: { contextFields: ['f1'], attachments: [{ kind: 'doc', fileName: 'x' }] },
    })
    harness.store.triggers.save({
      id: 'tr-arr-2',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'th-a' }],
      actor: { source: 'feishu', id: 'u-owner' },
      isOwner: true,
      strength: 'explicit',
      text: 'A2',
      at: '2026-01-01T00:00:01Z',
      meta: { contextFields: ['f2'], attachments: [{ kind: 'doc', fileName: 'x' }] },
    })

    const t = createTicketWithAssignment(harness, { id: 'TA1', driver: 'agy' })
    t.inputs[0].triggerId = 'tr-arr-1'
    t.inputs.push({ id: 'in-TA1-2', triggerId: 'tr-arr-2', kind: 'trigger', isOwner: true, text: 'More', at: '2026-01-01T00:00:01Z' })
    t.undelivered.push('in-TA1-2')
    harness.store.tickets.save(t)

    harness.manager.startTicket(t.id, 'asg-TA1-1')
    await harness.effects.drain()
    expect(harness.host.panes.get('worker-TA1')?.kind).toBe('agy')

    // Worker pane disappears, deliverInputs respawns it
    harness.host.panes.delete('worker-TA1')
    const saved = harness.store.tickets.get(t.id)
    if (saved) {
      saved.inputs.push({ id: 'in-TA1-3', kind: 'trigger', isOwner: true, text: 'Respawn', at: '2026-01-01T00:00:02Z' })
      saved.undelivered.push('in-TA1-3')
      harness.store.tickets.save(saved)
    }
    harness.manager.deliverInputs(t.id, ['in-TA1-3'])
    await harness.effects.drain()
    expect(harness.host.panes.has('worker-TA1')).toBe(true)

    // Hook events for blocked & working
    const pane = harness.host.panes.get('worker-TA1')
    if (pane) {
      pane.state = 'blocked'
    }
    await harness.manager.onHookEvent({ agentName: 'worker-TA1', event: 'notification' })
    await harness.manager.pollAgents()
    if (pane) {
      pane.state = 'working'
    }
    await harness.manager.onHookEvent({ agentName: 'worker-TA1', event: 'stop' })
    expect(harness.host.panes.has('worker-TA1')).toBe(true)
  })
})
