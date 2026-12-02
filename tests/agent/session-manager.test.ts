import type { AgentDriver, DriverKind, DriverLaunchContext, DriverLaunchSpec } from '../../src/agent/driver.ts'
import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  PaneInfo,
  PaneMetadata,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import type { ChannelReference, Trigger } from '../../src/core/index.ts'
import type { PolicyConfig, SqliteStore } from '../../src/store/index.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  AgyDriver,
  asDriverKind,
  ClaudeDriver,
  CodexDriver,
  createBuiltinDrivers,
  detectInstalledDrivers,
  DRIVER_KINDS,
  resolveAvailableExecutorDrivers,
  resolveExecutorModel,
} from '../../src/agent/driver.ts'
import {
  composeExecutorPrompt,
  composeMainPrompt,
  formatCandidateEnvelope,
  formatWorkerEnvelope,
  renderWikiIndex,
} from '../../src/agent/prompt-composer.ts'
import { SessionManager } from '../../src/agent/session/index.ts'
import { HerdrHost, resolveHerdrSessionName } from '../../src/agent/terminal-host.ts'
import { initFamlrHome } from '../../src/cli/init.ts'
import { buildPolicyView, Engine } from '../../src/core/index.ts'
import { registerFeishuSourceAdapter } from '../../src/sources/feishu-policy.ts'
import {
  DEFAULT_MEMORY_UPKEEP_PROMPT,
  DurableOutbox,
  EffectsQueue,
  openSqliteStore,
  PolicyConfigSchema,
} from '../../src/store/index.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

interface RecordedPrompt {
  agentName: string
  text: string
}

class FakeTerminalHost implements TerminalHost {
  private paneSeq = 0
  sessionEnsured = false
  panes = new Map<string, PaneInfo>()
  specs = new Map<string, EnsureAgentPaneSpec>()
  submittedPrompts: RecordedPrompt[] = []
  sentKeys: Array<{ agentName: string, keys: string[] }> = []
  closedPanes: string[] = []
  metadataUpdates: Array<{ paneId: string, meta: PaneMetadata }> = []

  async ensureSession(): Promise<void> {
    this.sessionEnsured = true
  }

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    this.sessionEnsured = true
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
      sessionId: `sess-${spec.agentName}-${this.paneSeq}`,
    }
    this.panes.set(spec.agentName, pane)
    this.specs.set(spec.agentName, spec)
    return pane
  }

  async getAgentState(agentName: string): Promise<AgentPaneState> {
    return this.panes.get(agentName)?.state ?? 'missing'
  }

  async getAgentInfo(agentName: string): Promise<PaneInfo | undefined> {
    return this.panes.get(agentName)
  }

  async submitPrompt(agentName: string, text: string): Promise<void> {
    const pane = this.panes.get(agentName)
    if (!pane || pane.state === 'missing') {
      throw new Error(`Agent ${agentName} is missing`)
    }
    if (pane.state === 'blocked') {
      throw new Error(`agent_blocked: ${agentName}`)
    }
    this.submittedPrompts.push({ agentName, text })
    pane.state = 'working'
  }

  async sendKeys(agentName: string, keys: string[]): Promise<void> {
    this.sentKeys.push({ agentName, keys })
  }

  async readOutput(_agentName: string, _lines?: number): Promise<string> {
    return ''
  }

  async reportMetadata(paneId: string, meta: PaneMetadata): Promise<void> {
    this.metadataUpdates.push({ paneId, meta })
  }

  async closePane(paneId: string): Promise<void> {
    this.closedPanes.push(paneId)
    for (const [agentName, pane] of this.panes) {
      if (pane.paneId === paneId) {
        this.panes.delete(agentName)
      }
    }
  }

  attachCommand(agentName: string): string[] {
    return ['herdr', '--session', 'famlr', 'agent', 'attach', agentName]
  }

  setAgentState(agentName: string, state: AgentPaneState): void {
    const pane = this.panes.get(agentName)
    if (pane) {
      pane.state = state
    }
  }
}

describe('agent Plane: Drivers, PromptComposer, and SessionManager', () => {
  registerFeishuSourceAdapter()
  let temporaryDirectory: string
  let wikiDirectory: string
  let runtimeDirectory: string
  let databasePath: string
  let store: SqliteStore
  let effects: EffectsQueue
  let outbox: DurableOutbox
  let host: FakeTerminalHost
  let policy: PolicyConfig
  let nowMs: number

  const ownerChannel: ChannelReference = {
    source: 'feishu',
    thread: { source: 'feishu', id: 'oc_owner_chat' },
  }

  beforeEach(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-agent-test-'))
    wikiDirectory = path.join(temporaryDirectory, 'wiki')
    runtimeDirectory = path.join(temporaryDirectory, 'runtime')
    databasePath = path.join(temporaryDirectory, 'famlr.db')
    fs.mkdirSync(wikiDirectory, { recursive: true })
    fs.mkdirSync(runtimeDirectory, { recursive: true })

    fs.writeFileSync(path.join(wikiDirectory, 'IDENTITY.md'), '# Famlr\nPersonal chief-of-staff.', 'utf8')
    fs.writeFileSync(path.join(wikiDirectory, 'USER.md'), '# Owner\nPrefers concise Chinese updates.', 'utf8')
    fs.writeFileSync(path.join(wikiDirectory, 'MEMORY.md'), '# Memory\nRepo is /srv/app.', 'utf8')

    nowMs = Date.parse('2026-11-26T10:00:00.000Z')
    store = openSqliteStore(databasePath)
    effects = new EffectsQueue(store, { now: () => nowMs })
    outbox = new DurableOutbox(store, { now: () => nowMs })
    host = new FakeTerminalHost()

    policy = PolicyConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      maxWorkers: 3,
      quietHours: { start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' },
      rules: [
        {
          id: 'rule-1',
          name: 'Auto-handle owner DMs',
          ownerOnly: true,
          action: 'auto',
        },
      ],
    })

    store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      enabled: true,
      config: {},
    })
  })

  afterEach(() => {
    store.close()
    fs.rmSync(temporaryDirectory, { recursive: true, force: true })
  })

  function createHarness(options?: {
    detectInstalledDrivers?: () => ReadonlySet<DriverKind>
    drivers?: Record<DriverKind, AgentDriver>
    mcpReadyTimeoutMs?: number
    mcpReadyPollMs?: number
  }) {
    const managerReference: { current?: SessionManager } = {}
    const lazyAssessor = {
      enqueue: (candidate: Parameters<SessionManager['enqueue']>[0]) => managerReference.current!.enqueue(candidate),
      cancel: (evalId: string) => managerReference.current!.cancel(evalId),
    }
    const lazyExecutor = {
      startTicket: (ticketId: string, assignmentId: string) => managerReference.current!.startTicket(ticketId, assignmentId),
      deliverInputs: (ticketId: string, inputIds: string[]) => managerReference.current!.deliverInputs(ticketId, inputIds),
      stopTicket: (ticketId: string, reason?: string) => managerReference.current!.stopTicket(ticketId, reason),
      resumeTicket: (ticketId: string, assignmentId: string) => managerReference.current!.resumeTicket(ticketId, assignmentId),
    }

    const sourceMap = new Map(store.sources.list().map(s => [s.id, s]))
    const engine = new Engine({
      repo: store,
      policy: buildPolicyView(policy, sourceMap),
      assessor: lazyAssessor,
      executor: lazyExecutor,
      outbox,
      now: () => new Date(nowMs).toISOString(),
    })

    const manager = new SessionManager({
      engine,
      store,
      effects,
      outbox,
      host,
      drivers: options?.drivers ?? createBuiltinDrivers(),
      wikiDir: wikiDirectory,
      runtimeDir: runtimeDirectory,
      socketPath: path.join(temporaryDirectory, 'famlr.sock'),
      defaultCwd: temporaryDirectory,
      getPolicy: () => policy,
      now: () => new Date(nowMs).toISOString(),
      blockedAlertChannel: () => ownerChannel,
      detectInstalledDrivers: options?.detectInstalledDrivers,
      mcpReadyTimeoutMs: options?.mcpReadyTimeoutMs,
      mcpReadyPollMs: options?.mcpReadyPollMs,
    })
    managerReference.current = manager

    return { engine, manager }
  }

  function makeTrigger(id: string, text: string, options?: { isOwner?: boolean, threadId?: string }): Trigger {
    return {
      id,
      source: 'feishu',
      threads: [{ source: 'feishu', id: options?.threadId ?? `oc_thread_${id}` }],
      actor: { source: 'feishu', id: options?.isOwner === false ? 'ou_other' : 'ou_owner' },
      isOwner: options?.isOwner ?? true,
      addressed: 'direct',
      strength: 'explicit',
      at: new Date(nowMs).toISOString(),
      text,
      channel: {
        source: 'feishu',
        thread: { source: 'feishu', id: options?.threadId ?? `oc_thread_${id}` },
      },
      meta: { direct: true },
    }
  }

  it('claudeDriver and CodexDriver generate fresh vs resume args, write mcp.json, and configure stop hooks', () => {
    const claude = new ClaudeDriver()
    const codex = new CodexDriver()
    const testSocketPath = path.join(os.tmpdir(), 'famlr.sock')

    const claudeFresh = claude.prepareLaunch({
      agentName: 'famlr-main',
      role: 'main',
      runtimeDir: path.join(runtimeDirectory, 'famlr-main'),
      socketPath: testSocketPath,
      systemPrompt: 'Main system prompt',
      cwd: temporaryDirectory,
    })

    expect(claudeFresh.herdrKind).toBe('claude')
    expect(claudeFresh.args).toContain('--mcp-config')
    expect(claudeFresh.args).toContain('--settings')
    expect(claudeFresh.args).toContain('--append-system-prompt-file')
    expect(claudeFresh.args).not.toContain('--resume')
    expect(claudeFresh.env.FAMLR_SOCKET).toBe(testSocketPath)
    expect(claudeFresh.env.FAMLR_ROLE).toBe('main')
    expect(claudeFresh.env.FAMLR_TICKET_ID).toBeUndefined()

    const claudeMcp = JSON.parse(fs.readFileSync(path.join(runtimeDirectory, 'famlr-main', 'mcp.json'), 'utf8')) as {
      mcpServers: { famlr: { command: string, env: Record<string, string> } }
    }
    expect(claudeMcp.mcpServers.famlr.command).toBe('famlr-mcp')
    expect(claudeMcp.mcpServers.famlr.env.FAMLR_SOCKET).toBe(testSocketPath)
    expect(claudeMcp.mcpServers.famlr.env.FAMLR_ROLE).toBe('main')

    const claudeHooks = JSON.parse(fs.readFileSync(path.join(runtimeDirectory, 'famlr-main', 'hooks.json'), 'utf8')) as {
      hooks: {
        Stop: Array<{ hooks: Array<{ command: string }> }>
        Notification: Array<{ hooks: Array<{ command: string }> }>
      }
    }
    expect(claudeHooks.hooks.Stop[0].hooks[0].command).toContain('\'hook-event\'')
    expect(claudeHooks.hooks.Stop[0].hooks[0].command).toContain('\'famlr-main\'')
    expect(claudeHooks.hooks.Notification[0].hooks[0].command).toContain('\'notification\'')

    const claudeResume = claude.prepareLaunch({
      agentName: 'worker-tk1',
      role: 'executor',
      ticketId: 'tk_1',
      runtimeDir: path.join(runtimeDirectory, 'worker-tk1'),
      socketPath: testSocketPath,
      systemPrompt: 'Executor prompt',
      resumeSessionId: 'sess-prev-123',
      cwd: temporaryDirectory,
    })
    expect(claudeResume.args).toContain('--resume')
    expect(claudeResume.args).toContain('sess-prev-123')
    expect(claudeResume.env.FAMLR_TICKET_ID).toBe('tk_1')

    const codexFresh = codex.prepareLaunch({
      agentName: 'worker-tk2',
      role: 'executor',
      ticketId: 'tk_2',
      runtimeDir: path.join(runtimeDirectory, 'worker-tk2'),
      socketPath: testSocketPath,
      systemPrompt: 'Codex executor prompt',
      cwd: temporaryDirectory,
    })
    expect(codexFresh.herdrKind).toBe('codex')
    expect(codexFresh.args[0]).not.toBe('resume')
    expect(codexFresh.args).toContain('--dangerously-bypass-approvals-and-sandbox')
    expect(codexFresh.args.join(' ')).toContain('"hook-event"')
    expect(codexFresh.env.FAMLR_ROLE).toBe('executor')
    expect(codexFresh.env.FAMLR_TICKET_ID).toBe('tk_2')

    const codexResume = codex.prepareLaunch({
      agentName: 'worker-tk2',
      role: 'executor',
      ticketId: 'tk_2',
      runtimeDir: path.join(runtimeDirectory, 'worker-tk2'),
      socketPath: testSocketPath,
      systemPrompt: 'Codex executor prompt',
      resumeSessionId: 'codex-sess-999',
      cwd: temporaryDirectory,
    })
    expect(codexResume.args.slice(0, 2)).toEqual(['resume', 'codex-sess-999'])
  })

  it('promptComposer uses wikiDir markdown and SQLite PolicyConfig as single source of truth', () => {
    const mainPrompt = composeMainPrompt(wikiDirectory, policy, {
      sources: [
        {
          id: 'feishu',
          title: 'Feishu',
          kind: 'daemon',
          command: 'famlr internal source-feishu',
          mode: 'auto',
          enabled: true,
          config: {
            otherChats: 'mention_only',
            chats: { oc_team_1: { mode: 'all_messages', name: 'Team One' } },
          },
        },
      ],
    })
    expect(mainPrompt).toContain('Personal chief-of-staff.')
    expect(mainPrompt).toContain('Prefers concise Chinese updates.')
    expect(mainPrompt).toContain('23:00')
    expect(mainPrompt).toContain('Asia/Shanghai')
    expect(mainPrompt).toContain('Auto-handle owner DMs')
    expect(mainPrompt).toContain('acceptMode: observe')
    expect(mainPrompt).toContain('Team One(oc_team_1): all_messages')

    const candidateText = formatCandidateEnvelope({
      evalId: 'eval_1',
      threadKey: 'feishu:oc_1',
      triggerIds: ['trg_1'],
      mode: 'auto',
      deadlineAt: '2026-11-26T10:01:00.000Z',
    })
    expect(candidateText).toContain('eval_1')
    expect(candidateText).toContain('trg_1')

    const ticket = {
      id: 'tk_1',
      slug: 'fix-bug',
      title: 'Fix bug',
      scope: 'Fix login crash',
      origin: { triggerId: 'trg_1', triggerIds: ['trg_1'] },
      channels: [ownerChannel],
      inputs: [{ id: 'in_1', kind: 'trigger' as const, text: 'Please fix it', at: '2026-11-26T10:00:00.000Z', isOwner: true }],
      undelivered: ['in_1'],
      assignments: [{ id: 'asg_1', state: 'queued' as const, createdAt: '2026-11-26T10:00:00.000Z' }],
      createdAt: '2026-11-26T10:00:00.000Z',
      updatedAt: '2026-11-26T10:00:00.000Z',
    }
    const execPrompt = composeExecutorPrompt(wikiDirectory, ticket, policy)
    expect(execPrompt).toContain('tk_1')
    expect(execPrompt).toContain('Fix login crash')
    const workerEnvironment = formatWorkerEnvelope(ticket, ticket.assignments[0], ticket.inputs, 'Recovered from restart')
    expect(workerEnvironment).toContain('in_1')
    expect(workerEnvironment).toContain('Recovered from restart')
  })

  it('workerSlots enforces maxWorkers=3 while owner wake on idle 4th ticket uses reserved priority slot', async () => {
    policy = PolicyConfigSchema.parse({
      ...policy,
      sourcePolicies: {
        feishu: { allowedActors: ['ou_other'], allowedBots: [], admission: {} },
      },
    })
    const { engine } = createHarness()

    const ticketIds: string[] = []
    for (let index = 1; index <= 4; index += 1) {
      const trig = makeTrigger(`trg_${index}`, `Task ${index}`, { isOwner: false })
      engine.receive(trig)
      const dec = engine.decide(trig.id, {
        kind: 'accept',
        title: `Task ${index}`,
        scope: `Scope ${index}`,
      })
      ticketIds.push(dec.ticketId!)
    }

    await effects.drain()

    // First 3 automated tickets get panes; 4th stays queued via Later
    expect(host.panes.has(`worker-${ticketIds[0]}`)).toBe(true)
    expect(host.panes.has(`worker-${ticketIds[1]}`)).toBe(true)
    expect(host.panes.has(`worker-${ticketIds[2]}`)).toBe(true)
    expect(host.panes.has(`worker-${ticketIds[3]}`)).toBe(false)

    // Now an owner follow-up arrives on the 4th ticket -> uses reserved priority slot immediately
    const ownerFollowup = makeTrigger('trg_owner_4', 'Owner urgent note', {
      isOwner: true,
      threadId: 'oc_thread_trg_4',
    })
    engine.receive(ownerFollowup)

    nowMs += 1000
    await effects.drain()

    expect(host.panes.has(`worker-${ticketIds[3]}`)).toBe(true)
  })

  it('coalesces queued inputs while working, delivers on stop hook, and surfaces blocked alert to Outbox', async () => {
    const { engine, manager } = createHarness()

    const trig1 = makeTrigger('trg_1', 'Initial task')
    engine.receive(trig1)
    const dec = engine.decide(trig1.id, {
      kind: 'accept',
      title: 'Task 1',
      scope: 'Do work',
    })
    const ticketId = dec.ticketId!

    await effects.drain()

    const workerName = `worker-${ticketId}`
    expect(host.submittedPrompts.filter(p => p.agentName === workerName)).toHaveLength(1)
    expect(await host.getAgentState(workerName)).toBe('working')

    // While worker is working, queue another input -> NOT sent via submitPrompt yet
    const trig2 = makeTrigger('trg_2', 'Second instruction', { threadId: 'oc_thread_trg_1' })
    engine.receive(trig2)
    await effects.drain()

    expect(host.submittedPrompts.filter(p => p.agentName === workerName)).toHaveLength(1)

    // Hook event fires: worker stopped (state becomes idle)
    host.setAgentState(workerName, 'idle')
    await manager.onHookEvent({ agentName: workerName, event: 'stop', sessionId: 'claude-sess-tk1' })

    // First turn inputsRead + turnEnded recorded, and pending message delivered!
    const updatedTicket = store.tickets.get(ticketId)!
    expect(updatedTicket.inputs[0].readAt).toBeDefined()
    expect(updatedTicket.assignments[0].sessionId).toBe('claude-sess-tk1')
    expect(host.submittedPrompts.filter(p => p.agentName === workerName)).toHaveLength(2)
    expect(host.submittedPrompts[1].text).toContain('Second instruction')

    // Now simulate worker becoming blocked while another input arrives
    host.setAgentState(workerName, 'blocked')
    const trig3 = makeTrigger('trg_3', 'Third instruction', { threadId: 'oc_thread_trg_1' })
    engine.receive(trig3)
    await effects.drain()

    // submitPrompt withheld, and alert with attachCommand queued to Outbox
    expect(host.submittedPrompts.filter(p => p.agentName === workerName)).toHaveLength(2)
    const claimed = outbox.claim('feishu', 10)
    expect(claimed.some(m => m.kind === 'attention' && m.message.text.includes('herdr --session famlr agent attach'))).toBe(true)
  })

  it('closes idle/ended worker pane while persisting sessionId, and resumes with --resume on owner follow-up', async () => {
    const { engine, manager } = createHarness()

    const trig1 = makeTrigger('trg_1', 'Build feature')
    engine.receive(trig1)
    const dec = engine.decide(trig1.id, {
      kind: 'accept',
      title: 'Feature',
      scope: 'Build feature',
    })
    const ticketId = dec.ticketId!
    const workerName = `worker-${ticketId}`

    await effects.drain()
    const firstPaneId = host.panes.get(workerName)!.paneId

    // Worker reports waiting and finishes turn
    engine.report(ticketId, {
      state: 'waiting',
      summary: 'Waiting for owner confirmation',
      at: new Date(nowMs).toISOString(),
    })
    host.setAgentState(workerName, 'idle')
    await manager.onHookEvent({ agentName: workerName, event: 'stop', sessionId: 'persisted-sess-abc' })

    // Idle worker pane should be closed and sessionId persisted
    expect(host.closedPanes).toContain(firstPaneId)
    expect(host.panes.has(workerName)).toBe(false)
    expect(store.tickets.get(ticketId)!.assignments[0].sessionId).toBe('persisted-sess-abc')

    // Owner sends follow-up -> re-creates pane using --resume persisted-sess-abc
    const followup = makeTrigger('trg_2', 'Looks good, please ship it', { threadId: 'oc_thread_trg_1' })
    engine.receive(followup)
    await effects.drain()

    expect(host.panes.has(workerName)).toBe(true)
    const newSpec = host.specs.get(workerName)!
    expect(newSpec.args).toContain('--resume')
    expect(newSpec.args).toContain('persisted-sess-abc')
  })

  it('reconcileInterruptedAssignments marks missing running assignments as interrupted on startup', async () => {
    const { engine, manager } = createHarness()

    const trig = makeTrigger('trg_1', 'Long task')
    engine.receive(trig)
    const dec = engine.decide(trig.id, {
      kind: 'accept',
      title: 'Long task',
      scope: 'Run long task',
    })
    const ticketId = dec.ticketId!
    await effects.drain()

    // Simulate daemon restart: pane is gone in HerdrHost
    host.panes.clear()

    await manager.reconcileInterruptedAssignments()

    const ticket = store.tickets.get(ticketId)!
    expect(ticket.assignments[0].state).toBe('interrupted')
    expect(ticket.assignments.length).toBeGreaterThanOrEqual(2)
  })

  it('delivers all undelivered inputs when EffectsQueue coalesces rapid deliverInputs calls', async () => {
    const { engine, manager } = createHarness()

    const trig1 = makeTrigger('trg_1', 'Initial task')
    engine.receive(trig1)
    const dec = engine.decide(trig1.id, {
      kind: 'accept',
      title: 'Task',
      scope: 'Scope',
    })
    const ticketId = dec.ticketId!
    await effects.drain()

    // Two rapid follow-ups before effects.drain() runs -> EffectsQueue overwrites payload
    engine.receive(makeTrigger('trg_2', 'Follow-up A', { threadId: 'oc_thread_trg_1' }))
    engine.receive(makeTrigger('trg_3', 'Follow-up B', { threadId: 'oc_thread_trg_1' }))
    await effects.drain()

    // Worker was working, so both should be queued; on stop, both A and B are delivered together
    host.setAgentState(`worker-${ticketId}`, 'idle')
    await manager.onHookEvent({ agentName: `worker-${ticketId}`, event: 'stop' })

    const prompts = host.submittedPrompts.filter(p => p.agentName === `worker-${ticketId}`)
    expect(prompts).toHaveLength(2)
    expect(prompts[1].text).toContain('Follow-up A')
    expect(prompts[1].text).toContain('Follow-up B')
  })

  it('releases WorkerSlots and records deliveryFailed when ensureAgentPane or submitPrompt throws', async () => {
    const { engine, manager } = createHarness()

    const trig1 = makeTrigger('trg_1', 'Failing task')
    engine.receive(trig1)
    const dec = engine.decide(trig1.id, {
      kind: 'accept',
      title: 'Failing task',
      scope: 'Scope',
    })
    const ticketId = dec.ticketId!

    const origEnsure = host.ensureAgentPane.bind(host)
    host.ensureAgentPane = async () => {
      throw new Error('herdr pane split failed')
    }

    await effects.drain()

    expect(manager.slots.has(ticketId)).toBe(false)
    expect(store.tickets.get(ticketId)!.delivery?.error).toContain('herdr pane split failed')

    host.ensureAgentPane = origEnsure
  })

  it('records candidateDelivered once when candidate is actually submitted to famlr-main', async () => {
    const { engine, manager } = createHarness()

    // First candidate starts famlr-main (now working)
    const trig1 = makeTrigger('trg_1', 'First message')
    engine.receive(trig1)
    nowMs += 6000
    engine.evaluateDue()
    await effects.drain()

    expect(host.submittedPrompts.filter(p => p.agentName === 'famlr-main')).toHaveLength(1)

    // Second candidate arrives while famlr-main is working -> queued, not submitted yet
    const trig2 = makeTrigger('trg_2', 'Second message')
    engine.receive(trig2)
    nowMs += 6000
    engine.evaluateDue()
    await effects.drain()

    expect(host.submittedPrompts.filter(p => p.agentName === 'famlr-main')).toHaveLength(1)

    // famlr-main becomes idle -> second candidate is submitted and candidateDelivered recorded
    host.setAgentState('famlr-main', 'idle')
    await manager.onHookEvent({ agentName: 'famlr-main', event: 'stop' })
    expect(host.submittedPrompts.filter(p => p.agentName === 'famlr-main')).toHaveLength(2)
    expect(host.submittedPrompts[1].text).toContain('Second message')
  })

  it('drivers prepend process.execPath when famlrBin points to a .js script', () => {
    const claude = new ClaudeDriver()
    const codex = new CodexDriver()
    const socketPath = path.join(temporaryDirectory, 'famlr.sock')
    const claudeLaunch = claude.prepareLaunch({
      agentName: 'famlr-main',
      role: 'main',
      runtimeDir: path.join(runtimeDirectory, 'js-claude'),
      socketPath,
      famlrBin: '/abs/dist/cli/main.js',
      systemPrompt: 'Prompt',
      cwd: temporaryDirectory,
    })
    const hooksJson = fs.readFileSync(claudeLaunch.hooksPath, 'utf8')
    expect(hooksJson).toContain(process.execPath)
    expect(hooksJson).toContain('/abs/dist/cli/main.js')

    const codexLaunch = codex.prepareLaunch({
      agentName: 'worker-tk3',
      role: 'executor',
      ticketId: 'tk_3',
      runtimeDir: path.join(runtimeDirectory, 'js-codex'),
      socketPath,
      famlrBin: '/abs/dist/cli/main.js',
      systemPrompt: 'Prompt',
      cwd: temporaryDirectory,
    })
    const notifyArgument = codexLaunch.args.find(a => a.startsWith('notify='))
    expect(notifyArgument).toContain(process.execPath)
    expect(notifyArgument).toContain('/abs/dist/cli/main.js')
    expect(codexLaunch.args).toContain(`mcp_servers.famlr.env.FAMLR_SOCKET=${JSON.stringify(socketPath)}`)
    expect(codexLaunch.args).toContain('mcp_servers.famlr.env.FAMLR_ROLE="executor"')
  })

  it('herdrHost auto-starts headless server on server_not_running and accepts Claude trust prompt', async () => {
    let isServerRunning = false
    let isTrustAccepted = false
    const calls: string[][] = []

    const handlers: Record<string, (sub: string[]) => { stdout: string, stderr: string, exitCode: number }> = {
      'workspace list': () => isServerRunning
        ? { stdout: JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'famlr' }] }), stderr: '', exitCode: 0 }
        : { stdout: '', stderr: '{"error":{"code":"server_not_running"}}', exitCode: 1 },
      'pane list': () => ({ stdout: JSON.stringify({ panes: [{ pane_id: 'w1:p1' }] }), stderr: '', exitCode: 0 }),
      'tab create': () => ({ stdout: JSON.stringify({ root_pane: { pane_id: 'w1:p2' } }), stderr: '', exitCode: 0 }),
      'agent get': () => isTrustAccepted
        ? { stdout: JSON.stringify({ agent: { name: 'famlr-main', pane_id: 'w1:p2', state: 'idle' } }), stderr: '', exitCode: 0 }
        : { stdout: '', stderr: 'not found', exitCode: 1 },
      'agent start': () => ({ stdout: '', stderr: '{"error":{"code":"agent_not_ready","message":"blocked during startup"}}', exitCode: 1 }),
      'agent read': () => ({ stdout: JSON.stringify({ text: 'Quick safety check:\nYes, I\ntrust this folder' }), stderr: '', exitCode: 0 }),
      'agent send-keys': (sub) => {
        if (sub.includes('Enter')) {
          isTrustAccepted = true
        }
        return { stdout: '{"type":"ok"}', stderr: '', exitCode: 0 }
      },
    }

    const herdr = new HerdrHost({
      sessionName: 'famlr',
      defaultCwd: temporaryDirectory,
      spawnServer: () => {
        isServerRunning = true
      },
      exec: async (_command, arguments_) => {
        const sub = arguments_.slice(2)
        calls.push(sub)
        const keyName = `${sub[0] ?? ''} ${sub[1] ?? ''}`
        return handlers[keyName]?.(sub) ?? { stdout: '{}', stderr: '', exitCode: 0 }
      },
    })

    const pane = await herdr.ensureAgentPane({
      agentName: 'famlr-main',
      kind: 'claude',
      cwd: temporaryDirectory,
      args: [],
    })
    expect(isServerRunning).toBe(true)
    expect(isTrustAccepted).toBe(true)
    expect(pane.paneId).toBe('w1:p2')
    expect(calls.some(c => c[0] === 'tab' && c[1] === 'create')).toBe(true)
    expect(calls.some(c => c[0] === 'agent' && c[1] === 'send-keys' && c.includes('Down'))).toBe(true)
    expect(calls.some(c => c[0] === 'agent' && c[1] === 'send-keys' && c.includes('Enter'))).toBe(true)
  })

  it('herdrHost accepts both Claude first-run gates (trust dialog then bypass-permissions warning) on a fresh directory', async () => {
    const gates = [
      'Quick safety check: Is this a project you created or one you trust?\n❯ No, exit\n  Yes, I trust this folder',
      'WARNING: Claude Code running in Bypass Permissions mode\n❯ No, exit\n  Yes, I accept',
    ]
    const calls: string[][] = []
    let gateIndex = 0
    let isAgentStarted = false
    let enterPresses = 0
    let downPresses = 0

    const handlers: Record<string, (sub: string[]) => { stdout: string, stderr: string, exitCode: number }> = {
      'workspace list': () => ({ stdout: JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'famlr' }] }), stderr: '', exitCode: 0 }),
      'pane list': () => ({ stdout: JSON.stringify({ panes: [{ pane_id: 'w1:p1' }] }), stderr: '', exitCode: 0 }),
      'tab create': () => ({ stdout: JSON.stringify({ root_pane: { pane_id: 'w1:p2' } }), stderr: '', exitCode: 0 }),
      'agent get': () => isAgentStarted
        ? { stdout: JSON.stringify({ agent: { name: 'famlr-main', pane_id: 'w1:p2', state: gateIndex >= gates.length ? 'idle' : 'blocked' } }), stderr: '', exitCode: 0 }
        : { stdout: '', stderr: 'not found', exitCode: 1 },
      'agent start': () => {
        isAgentStarted = true
        return { stdout: '', stderr: '{"error":{"code":"agent_not_ready","message":"blocked during startup"}}', exitCode: 1 }
      },
      'agent read': () => ({
        stdout: JSON.stringify({ text: gateIndex < gates.length ? gates[gateIndex] : 'Claude Code v2.1.332\n❯' }),
        stderr: '',
        exitCode: 0,
      }),
      'agent send-keys': (sub) => {
        if (sub.includes('Enter')) {
          enterPresses += 1
          gateIndex += 1
        }
        else if (sub.includes('Down')) {
          downPresses += 1
        }
        return { stdout: '{"type":"ok"}', stderr: '', exitCode: 0 }
      },
    }

    const herdr = new HerdrHost({
      sessionName: 'famlr',
      defaultCwd: temporaryDirectory,
      spawnServer: () => {},
      exec: async (_command, arguments_) => {
        const sub = arguments_.slice(2)
        calls.push(sub)
        const keyName = `${sub[0] ?? ''} ${sub[1] ?? ''}`
        return handlers[keyName]?.(sub) ?? { stdout: '{}', stderr: '', exitCode: 0 }
      },
    })

    const pane = await herdr.ensureAgentPane({
      agentName: 'famlr-main',
      kind: 'claude',
      cwd: temporaryDirectory,
      args: [],
    })
    expect(pane.state).toBe('idle')
    expect(gateIndex).toBe(gates.length)
    expect(enterPresses).toBe(gates.length)
    expect(downPresses).toBe(gates.length)
    expect(calls.some(c => c[0] === 'pane' && c[1] === 'close')).toBe(false)
  })

  it('herdrHost accepts the Codex first-run folder trust gate without arrow keys', async () => {
    let isTrustAccepted = false
    let enterPresses = 0
    let downPresses = 0
    const calls: string[][] = []

    const handlers: Record<string, (sub: string[]) => { stdout: string, stderr: string, exitCode: number }> = {
      'workspace list': () => ({ stdout: JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'famlr' }] }), stderr: '', exitCode: 0 }),
      'pane list': () => ({ stdout: JSON.stringify({ panes: [{ pane_id: 'w1:p1' }] }), stderr: '', exitCode: 0 }),
      'tab create': () => ({ stdout: JSON.stringify({ root_pane: { pane_id: 'w1:p2' } }), stderr: '', exitCode: 0 }),
      'agent get': () => isTrustAccepted
        ? { stdout: JSON.stringify({ agent: { name: 'famlr-main', pane_id: 'w1:p2', state: 'idle' } }), stderr: '', exitCode: 0 }
        : { stdout: '', stderr: 'not found', exitCode: 1 },
      'agent start': () => ({ stdout: '', stderr: '{"error":{"code":"agent_not_ready","message":"blocked during startup"}}', exitCode: 1 }),
      'agent read': () => ({
        stdout: JSON.stringify({
          text: 'Folder access\n/home/he/.famlr/wiki\nTrust this folder? Codex can read, edit, and run files here.\n› 1. Trust and continue\n  2. Back to Agent Command Center',
        }),
        stderr: '',
        exitCode: 0,
      }),
      'agent send-keys': (sub) => {
        if (sub.includes('Enter')) {
          enterPresses += 1
          if (enterPresses === 1) {
            isTrustAccepted = true
          }
        }
        else if (sub.includes('Down')) {
          downPresses += 1
        }
        return { stdout: '{"type":"ok"}', stderr: '', exitCode: 0 }
      },
    }

    const herdr = new HerdrHost({
      sessionName: 'famlr',
      defaultCwd: temporaryDirectory,
      spawnServer: () => {},
      exec: async (_command, arguments_) => {
        const sub = arguments_.slice(2)
        calls.push(sub)
        const keyName = `${sub[0] ?? ''} ${sub[1] ?? ''}`
        return handlers[keyName]?.(sub) ?? { stdout: '{}', stderr: '', exitCode: 0 }
      },
    })

    const pane = await herdr.ensureAgentPane({
      agentName: 'famlr-main',
      kind: 'codex',
      cwd: temporaryDirectory,
      args: [],
    })

    expect(pane.state).toBe('idle')
    expect(enterPresses).toBe(1)
    expect(downPresses).toBe(0)
    expect(calls.some(c => c[0] === 'pane' && c[1] === 'close')).toBe(false)
  })

  it('agyDriver prepares args, stages workspace plugin bundle, and updates .gitignore', () => {
    const agy = new AgyDriver()
    const workspaceDirectory = path.join(temporaryDirectory, 'agy-wiki')
    fs.mkdirSync(path.join(workspaceDirectory, '.git'), { recursive: true })
    const socketPath = path.join(temporaryDirectory, 'famlr.sock')

    const fresh = agy.prepareLaunch({
      agentName: 'famlr-main',
      role: 'main',
      runtimeDir: path.join(runtimeDirectory, 'agy-main'),
      socketPath,
      famlrBin: '/abs/dist/cli/main.js',
      mcpCommand: process.execPath,
      mcpArgs: ['/abs/dist/mcp/bin.js'],
      systemPrompt: 'Agy main prompt',
      model: 'auto',
      cwd: workspaceDirectory,
    })

    expect(fresh.herdrKind).toBe('agy')
    expect(fresh.args).toContain('--settings')
    expect(fresh.args).toContain('--dangerously-skip-permissions')
    expect(fresh.args).toContain('--model')
    expect(fresh.args).toContain('auto')

    const pluginDirectory = path.join(workspaceDirectory, '.agents', 'plugins', 'famlr')
    expect(fs.existsSync(path.join(pluginDirectory, 'plugin.json'))).toBe(true)
    expect(fs.existsSync(path.join(pluginDirectory, 'mcp_config.json'))).toBe(true)
    expect(fs.readFileSync(path.join(pluginDirectory, 'rules', 'AGENTS.md'), 'utf8')).toBe('Agy main prompt')
    const hooksText = fs.readFileSync(path.join(pluginDirectory, 'hooks.json'), 'utf8')
    expect(hooksText).toContain('famlr-stop')
    expect(hooksText).toContain('/abs/dist/cli/main.js')
    expect(fs.existsSync(path.join(workspaceDirectory, '.gitignore'))).toBe(false)
    expect(fs.readFileSync(path.join(workspaceDirectory, '.git', 'info', 'exclude'), 'utf8')).toContain('.agents/plugins/famlr/')

    const agySettings = JSON.parse(
      fs.readFileSync(path.join(runtimeDirectory, 'agy-main', 'agy-settings.json'), 'utf8'),
    ) as { trustedWorkspaces?: string[], model?: string, orchestrator?: unknown, mcpServers?: unknown, security?: unknown }
    expect(agySettings.trustedWorkspaces).toContain(workspaceDirectory)
    expect(agySettings.trustedWorkspaces).toContain(fs.realpathSync(workspaceDirectory))
    expect(agySettings.mcpServers).toBeUndefined()
    expect(agySettings.security).toBeUndefined()
    const pluginMcp = JSON.parse(fs.readFileSync(path.join(pluginDirectory, 'mcp_config.json'), 'utf8')) as {
      mcpServers?: { famlr?: { command?: string, env?: Record<string, string> } }
    }
    expect(pluginMcp.mcpServers?.famlr?.command).toBe(process.execPath)
    const expectedReadyFile = path.join(runtimeDirectory, 'agy-main', 'mcp-ready.json')
    expect(fresh.mcpReadyFile).toBe(expectedReadyFile)
    expect(fresh.mcpWarmupPrompt).toBe('/mcp')
    expect(pluginMcp.mcpServers?.famlr?.env?.FAMLR_MCP_READY_FILE).toBe(expectedReadyFile)

    const fastLaunch = agy.prepareLaunch({
      agentName: 'famlr-main',
      role: 'main',
      runtimeDir: path.join(runtimeDirectory, 'agy-fast'),
      socketPath,
      systemPrompt: 'Fast main prompt',
      model: 'gemini-3.8-flash-medium',
      cwd: workspaceDirectory,
    })
    expect(fastLaunch.args).toContain('gemini-3.8-flash-medium')
    const fastSettings = JSON.parse(
      fs.readFileSync(path.join(runtimeDirectory, 'agy-fast', 'agy-settings.json'), 'utf8'),
    ) as { model?: string, orchestrator?: unknown }
    expect(fastSettings.model).toBe('gemini-3.8-flash-medium')
    expect(fastSettings.orchestrator).toBeUndefined()

    const resumed = agy.prepareLaunch({
      agentName: 'worker-tk9',
      role: 'executor',
      ticketId: 'tk_9',
      runtimeDir: path.join(runtimeDirectory, 'agy-worker'),
      socketPath,
      systemPrompt: 'Agy worker prompt',
      resumeSessionId: 'conv-123',
      cwd: workspaceDirectory,
    })
    expect(resumed.args.slice(0, 4)).toEqual(['--settings', path.join(runtimeDirectory, 'agy-worker', 'agy-settings.json'), '--resume', 'conv-123'])
  })

  it('drops stale already-decided evalId from pendingMessages when famlr-main becomes idle', async () => {
    const { engine, manager } = createHarness()
    const tr = makeTrigger('trg_stale_1', 'Hello')
    engine.receive(tr)
    nowMs += 100
    engine.evaluateDue()
    await effects.drain()

    const activeEvalId = engine.candidate(tr.id)!.evalId
    // famlr-main is now working after receiving the candidate; enqueue duplicate evalId -> queued in pendingMessages
    expect(host.panes.get('famlr-main')?.state).toBe('working')
    expect(manager.isBusy()).toBe(true)
    manager.enqueue({
      evalId: activeEvalId,
      threadKey: tr.threads[0].id,
      triggerIds: [tr.id],
      mode: 'auto',
      deadlineAt: new Date(nowMs + 30_000).toISOString(),
    })
    await effects.drain()

    const promptCountBefore = host.submittedPrompts.length

    // Decide the eval while main is still working, then main finishes its turn -> stale pending eval is dropped!
    engine.decide(tr.id, { kind: 'direct_reply', text: 'Done' })
    host.panes.get('famlr-main')!.state = 'idle'
    await manager.onHookEvent({ agentName: 'famlr-main', event: 'stop' })

    expect(host.submittedPrompts).toHaveLength(promptCountBefore)
    expect(manager.isBusy()).toBe(false)
  })

  it('passes trigger context metadata to worker envelope and respects feishu.enabled in executor prompt', async () => {
    const { engine } = createHarness()
    const tr1: Trigger = {
      ...makeTrigger('trg_ctx_1', 'Check quoted message', { threadId: 'oc_grp:om_root' }),
      meta: {
        chatId: 'oc_grp',
        messageId: 'om_msg_1',
        parentId: 'om_parent_0',
        feishuThreadId: 'omt_thread_1',
      },
    }
    engine.receive(tr1)
    nowMs += 100
    engine.evaluateDue()
    await effects.drain()

    const accepted = engine.decide(tr1.id, {
      kind: 'accept',
      title: 'Context check',
      slug: 'context-check',
      scope: 'Inspect context',
    })
    const ticketId = accepted.ticketId!
    await effects.drain()

    const startPrompt = host.submittedPrompts.find(p => p.agentName === `worker-${ticketId}`)
    expect(startPrompt?.text).toContain('[Context Metadata]')
    expect(startPrompt?.text).toContain('chatId: oc_grp')
    expect(startPrompt?.text).toContain('messageId: om_msg_1')
    expect(startPrompt?.text).toContain('parentId: om_parent_0')
    expect(startPrompt?.text).toContain('feishuThreadId: omt_thread_1')

    const executorLaunch = host.specs.get(`worker-${ticketId}`)
    expect(executorLaunch).toBeDefined()
    const promptFlagIndex = executorLaunch!.args.indexOf('--append-system-prompt-file')
    expect(promptFlagIndex).toBeGreaterThanOrEqual(0)
    const executorRulesPath = executorLaunch!.args[promptFlagIndex + 1]
    const executorRulesText = fs.readFileSync(executorRulesPath, 'utf8')
    expect(executorRulesText).toContain('famlr_context')
    expect(executorRulesText).not.toContain('feishuScope:')
    expect(executorRulesText).not.toContain('lark-cli')
    expect(composeMainPrompt(wikiDirectory, policy, { sources: store.sources.list() })).toContain('feishuScope:')

    // Deliver follow-up input with new trigger metadata
    const tr2: Trigger = {
      ...makeTrigger('trg_ctx_2', 'Another reply', { threadId: 'oc_grp:om_root' }),
      meta: {
        chatId: 'oc_grp',
        messageId: 'om_msg_2',
        parentId: 'om_msg_1',
        feishuThreadId: 'omt_thread_1',
      },
    }
    host.panes.get(`worker-${ticketId}`)!.state = 'idle'
    engine.receive(tr2)
    await effects.drain()

    const followupPrompt = host.submittedPrompts.findLast(p => p.agentName === `worker-${ticketId}`)
    expect(followupPrompt?.text).toContain('messageId: om_msg_2')
    expect(followupPrompt?.text).toContain('parentId: om_msg_1')

    // When feishu source is disabled, renderFeishuPromptSummary omits feishuScope from Main prompt as well
    store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      enabled: false,
      config: {},
    })
    expect(composeMainPrompt(wikiDirectory, policy, { sources: store.sources.list() })).not.toContain('feishuScope:')
    const disabledPrompt = composeExecutorPrompt(wikiDirectory, store.tickets.get(ticketId)!, policy, {
      sources: store.sources.list(),
    })
    expect(disabledPrompt).not.toContain('feishuScope:')
  })

  it('renders wiki/projects and wiki/topics index into Main and Worker prompts while ignoring .gitkeep', () => {
    expect(renderWikiIndex(wikiDirectory)).toBe('')

    const projectsDirectory = path.join(wikiDirectory, 'wiki', 'projects')
    const topicsDirectory = path.join(wikiDirectory, 'wiki', 'topics')
    fs.mkdirSync(projectsDirectory, { recursive: true })
    fs.mkdirSync(topicsDirectory, { recursive: true })
    fs.writeFileSync(path.join(projectsDirectory, '.gitkeep'), '', 'utf8')
    fs.writeFileSync(path.join(topicsDirectory, '.gitkeep'), '', 'utf8')
    fs.writeFileSync(path.join(topicsDirectory, 'ignore.txt'), 'not markdown', 'utf8')
    expect(renderWikiIndex(wikiDirectory)).toBe('')

    fs.writeFileSync(path.join(projectsDirectory, 'alpha.md'), '# Alpha', 'utf8')
    fs.writeFileSync(path.join(projectsDirectory, 'beta.md'), '# Beta', 'utf8')
    fs.writeFileSync(path.join(topicsDirectory, 'git-ops.md'), '# Git Ops', 'utf8')

    const indexSection = renderWikiIndex(wikiDirectory)
    expect(indexSection).toContain('## Wiki Index')
    expect(indexSection).toContain('- projects: alpha, beta')
    expect(indexSection).toContain('- topics: git-ops')
    expect(indexSection).not.toContain('.gitkeep')
    expect(indexSection).not.toContain('ignore.txt')

    const mainPrompt = composeMainPrompt(wikiDirectory, policy, {
      sources: store.sources.list(),
    })
    expect(mainPrompt).toContain('## Wiki Index')
    expect(mainPrompt).toContain('- projects: alpha, beta')
    expect(mainPrompt).toContain('- topics: git-ops')

    const { engine } = createHarness()
    const accepted = engine.decide(
      (() => {
        const trigger = makeTrigger('trg_wiki_1', 'Update alpha docs')
        engine.receive(trigger)
        nowMs += 100
        engine.evaluateDue()
        return trigger.id
      })(),
      { kind: 'accept', title: 'Wiki test', slug: 'wiki-test', scope: 'Test wiki index' },
    )
    const ticket = store.tickets.get(accepted.ticketId!)!
    const executorPrompt = composeExecutorPrompt(wikiDirectory, ticket, policy, {
      sources: store.sources.list(),
    })
    expect(executorPrompt).toContain('## Wiki Index')
    expect(executorPrompt).toContain('- projects: alpha, beta')
    expect(executorPrompt).toContain('- topics: git-ops')
    expect(executorPrompt).toContain('## 2. Durable Knowledge & Safety')
    expect(executorPrompt).toContain('famlr_wiki_save')
    expect(executorPrompt).not.toContain('git -C <wikiDir> add')
  })

  it('detects installed drivers, resolves available drivers, and resolves executor models without cross-driver leakage', () => {
    expect(DRIVER_KINDS).toEqual(['claude', 'codex', 'agy', 'traex', 'pi', 'dsh'])
    expect(asDriverKind('codex')).toBe('codex')
    expect(asDriverKind('unknown')).toBeUndefined()

    const customDetected = detectInstalledDrivers(bin => bin === 'claude' || bin === 'codex')
    expect([...customDetected]).toEqual(['claude', 'codex'])

    const binDirectory = createShortTestTemporaryDirectory('famlr-path-')
    const previousPath = process.env.PATH
    try {
      fs.writeFileSync(path.join(binDirectory, 'claude'), '#!/bin/sh\n', { mode: 0o755 })
      fs.mkdirSync(path.join(binDirectory, 'codex'))
      fs.writeFileSync(path.join(binDirectory, 'agy'), '#!/bin/sh\n', { mode: 0o644 })
      process.env.PATH = binDirectory
      const pathDetected = detectInstalledDrivers()
      expect([...pathDetected]).toEqual(['claude'])
    }
    finally {
      process.env.PATH = previousPath
      fs.rmSync(binDirectory, { recursive: true, force: true })
    }

    const configuredPolicy = PolicyConfigSchema.parse({
      defaultExecutorDriver: 'agy',
      defaultExecutorModel: 'agy-default-model',
      executorDrivers: {
        claude: { enabled: true, defaultModel: 'claude-sonnet' },
        codex: { enabled: false, defaultModel: 'o3' },
      },
    })
    expect(resolveAvailableExecutorDrivers(configuredPolicy, new Set(['claude', 'codex', 'agy']))).toEqual(['claude', 'agy'])
    expect(resolveAvailableExecutorDrivers(configuredPolicy, new Set(['codex']))).toEqual([])

    expect(resolveExecutorModel(configuredPolicy, 'claude', 'claude-opus')).toBe('claude-opus')
    expect(resolveExecutorModel(configuredPolicy, 'claude')).toBe('claude-sonnet')
    expect(resolveExecutorModel(configuredPolicy, 'agy')).toBe('agy-default-model')

    const noCodexModelPolicy = PolicyConfigSchema.parse({
      defaultExecutorDriver: 'agy',
      defaultExecutorModel: 'agy-default-model',
    })
    expect(resolveExecutorModel(noCodexModelPolicy, 'codex')).toBeUndefined()
  })

  it('prevents cross-driver model leakage, isolates saved sessionId by driver, persists resolved driver, and reports driver metadata', async () => {
    const recordedLaunches: Array<{ kind: DriverKind, model?: string, resumeSessionId?: string }> = []
    function wrapDriver(inner: AgentDriver): AgentDriver {
      return {
        kind: inner.kind,
        prepareLaunch: (context: DriverLaunchContext): DriverLaunchSpec => {
          recordedLaunches.push({
            kind: inner.kind,
            model: context.model,
            resumeSessionId: context.resumeSessionId,
          })
          return inner.prepareLaunch(context)
        },
      }
    }

    policy = PolicyConfigSchema.parse({
      ...policy,
      defaultExecutorDriver: 'agy',
      defaultExecutorModel: 'gemini-2.5-pro',
      executorDrivers: {
        claude: { enabled: true, defaultModel: 'claude-sonnet-4' },
      },
    })

    const { engine, manager } = createHarness({
      drivers: {
        ...createBuiltinDrivers(),
        claude: wrapDriver(new ClaudeDriver()),
        codex: wrapDriver(new CodexDriver()),
        agy: wrapDriver(new AgyDriver()),
      },
      detectInstalledDrivers: () => new Set<DriverKind>(['claude', 'codex', 'agy']),
    })

    // 1. Cross-driver model non-leakage: assignment.driver='codex' must not inherit agy's defaultExecutorModel
    const trCodex = makeTrigger('trg_drv_1', 'Run codex task')
    engine.receive(trCodex)
    nowMs += 100
    engine.evaluateDue()
    await effects.drain()

    const codexTicketId = engine.decide(trCodex.id, {
      kind: 'accept',
      title: 'Codex task',
      slug: 'codex-task',
      scope: 'Write tests',
      driver: 'codex',
    }).ticketId!
    await effects.drain()

    expect(recordedLaunches.at(-1)).toEqual({
      kind: 'codex',
      model: undefined,
      resumeSessionId: undefined,
    })

    const codexMeta = host.metadataUpdates.findLast(m => m.meta.tokens?.ticket === codexTicketId)
    expect(codexMeta?.meta.displayAgent).toBe('Executor codex-task (codex)')
    expect(codexMeta?.meta.tokens).toEqual({ ticket: codexTicketId, driver: 'codex' })

    // 2. Per-driver defaultModel and explicit model precedence
    const trClaude = makeTrigger('trg_drv_2', 'Run claude task')
    engine.receive(trClaude)
    nowMs += 100
    engine.evaluateDue()
    await effects.drain()

    engine.decide(trClaude.id, {
      kind: 'accept',
      title: 'Claude task',
      slug: 'claude-task',
      scope: 'Implement feature',
      driver: 'claude',
    })
    await effects.drain()
    expect(recordedLaunches.at(-1)?.model).toBe('claude-sonnet-4')

    const trExplicit = makeTrigger('trg_drv_3', 'Run explicit model')
    engine.receive(trExplicit)
    nowMs += 100
    engine.evaluateDue()
    await effects.drain()

    engine.decide(trExplicit.id, {
      kind: 'accept',
      title: 'Explicit model',
      slug: 'explicit-model',
      scope: 'Run with override',
      driver: 'claude',
      model: 'claude-opus-4',
    })
    await effects.drain()
    expect(recordedLaunches.at(-1)?.model).toBe('claude-opus-4')

    // 3. persistAssignmentPane records resolved driverName when assignment.driver was undefined
    const trDefault = makeTrigger('trg_drv_4', 'Run default driver')
    engine.receive(trDefault)
    nowMs += 100
    engine.evaluateDue()
    await effects.drain()

    const defaultTicketId = engine.decide(trDefault.id, {
      kind: 'accept',
      title: 'Default driver',
      slug: 'default-driver',
      scope: 'Use default',
    }).ticketId!
    await effects.drain()

    const savedDefaultTicket = store.tickets.get(defaultTicketId)!
    expect(savedDefaultTicket.assignments[0].driver).toBe('agy')
    expect(recordedLaunches.at(-1)).toEqual({
      kind: 'agy',
      model: 'gemini-2.5-pro',
      resumeSessionId: undefined,
    })

    // 4. findSavedSessionId driver isolation: never reuses claude sessionId for codex
    const storedCodex = store.tickets.get(codexTicketId)!
    const previousCodexSid = storedCodex.assignments[0].sessionId
    expect(previousCodexSid).toBeTruthy()
    storedCodex.assignments.push(
      {
        id: 'asg_claude_prev',
        state: 'interrupted',
        driver: 'claude',
        sessionId: 'claude-foreign-sess',
        createdAt: new Date(nowMs).toISOString(),
      },
      {
        id: 'asg_codex_next',
        state: 'queued',
        driver: 'codex',
        createdAt: new Date(nowMs).toISOString(),
      },
    )
    store.tickets.save(storedCodex)
    await host.closePane(storedCodex.assignments[0].paneId!)
    manager.startTicket(codexTicketId, 'asg_codex_next')
    await effects.drain()

    expect(recordedLaunches.at(-1)).toEqual({
      kind: 'codex',
      model: undefined,
      resumeSessionId: previousCodexSid,
    })
  })

  it('injects available drivers into Main prompt and candidate envelope, annotates disabled/uninstalled defaults, and omits from Executor prompt', async () => {
    policy = PolicyConfigSchema.parse({
      ...policy,
      defaultExecutorDriver: 'codex',
      executorDrivers: {
        claude: { enabled: true, defaultModel: 'claude-sonnet-4', description: 'General coding' },
        codex: { enabled: false, description: 'Unit tests' },
      },
    })

    const mainPrompt = composeMainPrompt(wikiDirectory, policy, {
      installedDrivers: new Set<DriverKind>(['claude', 'codex']),
    })
    expect(mainPrompt).toContain('### Available Executor Drivers')
    expect(mainPrompt).toContain('- claude (defaultModel=claude-sonnet-4): General coding')
    expect(mainPrompt).toContain('defaultExecutorDriver `codex` is (disabled)')
    expect(mainPrompt).not.toContain('agy')

    const uninstalledDefaultPolicy = PolicyConfigSchema.parse({
      ...policy,
      defaultExecutorDriver: 'agy',
      executorDrivers: {
        claude: { enabled: true },
      },
    })
    const uninstalledPrompt = composeMainPrompt(wikiDirectory, uninstalledDefaultPolicy, {
      installedDrivers: new Set<DriverKind>(['claude']),
    })
    expect(uninstalledPrompt).toContain('- claude')
    expect(uninstalledPrompt).toContain('defaultExecutorDriver `agy` is (not installed)')

    const sampleTicket = {
      id: 'tk_env_1',
      slug: 'env-test',
      title: 'Env test',
      scope: 'Check prompt',
      origin: { triggerId: 'trg_1', triggerIds: ['trg_1'] },
      channels: [ownerChannel],
      inputs: [],
      undelivered: [],
      assignments: [{ id: 'asg_1', state: 'queued' as const, createdAt: '2026-11-26T10:00:00.000Z' }],
      createdAt: '2026-11-26T10:00:00.000Z',
      updatedAt: '2026-11-26T10:00:00.000Z',
    }
    const execPrompt = composeExecutorPrompt(wikiDirectory, sampleTicket, policy)
    expect(execPrompt).not.toContain('Available Executor Drivers')

    const envelopeWithDrivers = formatCandidateEnvelope(
      {
        evalId: 'eval_drv_1',
        threadKey: 'feishu:oc_1',
        triggerIds: ['trg_1'],
        mode: 'auto',
        deadlineAt: '2026-11-26T10:01:00.000Z',
      },
      [],
      { availableDrivers: ['claude', 'agy'] },
    )
    expect(envelopeWithDrivers).toContain('availableDrivers: claude, agy')

    // Verify SessionManager delivers live availableDrivers in candidate envelope even on reused main pane
    const { engine } = createHarness({
      detectInstalledDrivers: () => new Set<DriverKind>(['claude', 'agy']),
    })
    const tr = makeTrigger('trg_env_live', 'Hello main')
    engine.receive(tr)
    nowMs += 100
    engine.evaluateDue()
    await effects.drain()

    const mainSubmitted = host.submittedPrompts.find(p => p.agentName === 'famlr-main')
    expect(mainSubmitted?.text).toContain('availableDrivers: claude')
  })

  it('resolveHerdrSessionName and HerdrHost respect FAMLR_HERDR_SESSION and explicit override', () => {
    const previous = process.env.FAMLR_HERDR_SESSION
    try {
      delete process.env.FAMLR_HERDR_SESSION
      expect(resolveHerdrSessionName()).toBe('famlr')
      expect(new HerdrHost({ exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }) }).sessionName).toBe('famlr')

      process.env.FAMLR_HERDR_SESSION = '  famlr-verify-123  '
      expect(resolveHerdrSessionName()).toBe('famlr-verify-123')
      expect(new HerdrHost({ exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }) }).sessionName).toBe('famlr-verify-123')

      expect(resolveHerdrSessionName('explicit-sess')).toBe('explicit-sess')
      expect(new HerdrHost({
        sessionName: 'explicit-sess',
        exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      }).sessionName).toBe('explicit-sess')
    }
    finally {
      if (previous === undefined) {
        delete process.env.FAMLR_HERDR_SESSION
      }
      else {
        process.env.FAMLR_HERDR_SESSION = previous
      }
    }
  })

  it('queues follow-up input when pane state is unknown during an active turn and flushes on stop', async () => {
    const { engine, manager } = createHarness()
    const trig1 = makeTrigger('trg_unknown_active', 'Initial task')
    engine.receive(trig1)
    const dec = engine.decide(trig1.id, {
      kind: 'accept',
      title: 'Unknown state task',
      scope: 'Do work',
    })
    const ticketId = dec.ticketId!
    await effects.drain()

    const workerName = `worker-${ticketId}`
    expect(host.submittedPrompts.filter(p => p.agentName === workerName)).toHaveLength(1)

    host.setAgentState(workerName, 'unknown')

    const followUpTrigger = makeTrigger('trg_unknown_followup', 'Focus on flow.event.gateway', {
      threadId: 'oc_thread_trg_unknown_active',
    })
    engine.receive(followUpTrigger)
    await effects.drain()

    // Should be queued while active turn is in progress, not submitted into the active turn
    expect(host.submittedPrompts.filter(p => p.agentName === workerName)).toHaveLength(1)

    host.setAgentState(workerName, 'idle')
    await manager.onHookEvent({ agentName: workerName, event: 'stop' })

    const workerPrompts = host.submittedPrompts.filter(p => p.agentName === workerName)
    expect(workerPrompts).toHaveLength(2)
    expect(workerPrompts[1]?.text).toContain('Focus on flow.event.gateway')
  })

  it('recycles idle famlr-main pane immediately when defaultMainModel changes', async () => {
    policy = PolicyConfigSchema.parse({
      ...policy,
      defaultMainDriver: 'agy',
      defaultMainModel: 'gemini-3.8-flash-medium',
    })
    const { engine, manager } = createHarness()

    const trg1 = makeTrigger('trg_main_recycle_1', 'First message')
    engine.receive(trg1)
    nowMs += 100
    engine.evaluateDue()
    await effects.drain()

    const firstPaneId = host.panes.get('famlr-main')?.paneId
    expect(firstPaneId).toBeDefined()
    expect(host.specs.get('famlr-main')?.args).toContain('gemini-3.8-flash-medium')

    host.setAgentState('famlr-main', 'idle')
    await manager.onHookEvent({ agentName: 'famlr-main', event: 'stop' })

    policy = PolicyConfigSchema.parse({
      ...policy,
      defaultMainDriver: 'agy',
      defaultMainModel: 'gemini-4-hydrogen-medium',
    })
    await manager.syncMainPolicy()

    expect(host.closedPanes).toContain(firstPaneId)
    expect(host.panes.get('famlr-main')).toBeUndefined()

    const trg2 = makeTrigger('trg_main_recycle_2', 'Second message')
    engine.receive(trg2)
    nowMs += 100
    engine.evaluateDue()
    await effects.drain()

    expect(host.specs.get('famlr-main')?.args).toContain('gemini-4-hydrogen-medium')
    expect(host.panes.get('famlr-main')?.paneId).not.toBe(firstPaneId)
  })

  it('defers recycling working famlr-main pane until turn ends and respawns with new model', async () => {
    policy = PolicyConfigSchema.parse({
      ...policy,
      defaultMainDriver: 'agy',
      defaultMainModel: 'gemini-3.8-flash-medium',
    })
    const { engine, manager } = createHarness()

    const trg1 = makeTrigger('trg_main_defer_1', 'Switch yourself to hydrogen')
    engine.receive(trg1)
    nowMs += 100
    engine.evaluateDue()
    await effects.drain()

    const firstPaneId = host.panes.get('famlr-main')?.paneId
    expect(firstPaneId).toBeDefined()
    expect(host.panes.get('famlr-main')?.state).toBe('working')

    policy = PolicyConfigSchema.parse({
      ...policy,
      defaultMainDriver: 'agy',
      defaultMainModel: 'gemini-4-hydrogen-medium',
    })
    await manager.syncMainPolicy()

    // Must not kill the active turn while working
    expect(host.closedPanes).not.toContain(firstPaneId)

    host.setAgentState('famlr-main', 'idle')
    await manager.onHookEvent({ agentName: 'famlr-main', event: 'stop' })

    expect(host.closedPanes).toContain(firstPaneId)
    expect(host.panes.get('famlr-main')).toBeUndefined()

    const trg2 = makeTrigger('trg_main_defer_2', 'Next message after switch')
    engine.receive(trg2)
    nowMs += 100
    engine.evaluateDue()
    await effects.drain()

    expect(host.specs.get('famlr-main')?.args).toContain('gemini-4-hydrogen-medium')
  })

  it('includes repo alias guidance in Main prompt, worktree/Draft-PR rules in Executor prompt, and ## Repositories in init USER.md', async () => {
    const mainPrompt = composeMainPrompt(wikiDirectory, policy, {
      sources: store.sources.list(),
    })
    expect(mainPrompt).toContain('`USER.md`')
    expect(mainPrompt).toContain('`repo` alias from `USER.md`')
    expect(mainPrompt).toContain('famlr_decide_candidate')
    expect(mainPrompt).toContain('recentTickets')

    const sampleTicket = {
      id: 'tk_wt_1',
      slug: 'worktree-check',
      title: 'Worktree check',
      scope: 'Update repo via worktree',
      repo: 'famlr',
      origin: { triggerId: 'trg_wt_1', triggerIds: ['trg_wt_1'] },
      channels: [ownerChannel],
      inputs: [],
      undelivered: [],
      assignments: [{ id: 'asg_1', state: 'queued' as const, createdAt: '2026-11-26T10:00:00.000Z' }],
      createdAt: '2026-11-26T10:00:00.000Z',
      updatedAt: '2026-11-26T10:00:00.000Z',
    }
    const executorPrompt = composeExecutorPrompt(wikiDirectory, sampleTicket, policy)
    expect(executorPrompt).toContain('## 1. Execution & Turn Completion')
    expect(executorPrompt).toContain('isolated `git worktree`')
    expect(executorPrompt).toContain('- repo: famlr')
    expect(executorPrompt).toContain('Draft PR/MR')
    expect(executorPrompt).not.toContain('gh pr create --draft')
    expect(executorPrompt).toContain('never merge into default branches')

    const initHome = path.join(temporaryDirectory, 'init-home')
    await initFamlrHome(initHome, { probeBins: false })
    const userMd = fs.readFileSync(path.join(initHome, 'wiki', 'USER.md'), 'utf8')
    expect(userMd).toContain('## Repositories')
  })

  it('formatCandidateEnvelope and formatWorkerEnvelope render localPath and generic downloadHint attachments and contextFields', () => {
    const attachments = [
      {
        kind: 'image',
        fileName: 'shot.png',
        sizeBytes: 1024,
        localPath: '/var/lib/famlr/attachments/2026-11-28/om_att_1/shot.png',
        sourceMeta: { messageId: 'om_att_1', fileKey: 'img_1', resourceType: 'image' },
      },
      {
        kind: 'file',
        fileName: 'dump.zip',
        sizeBytes: 25 * 1024 * 1024,
        pendingDownload: true,
        downloadHint: 'curl -sL https://example.com/dump.zip -o dump.zip',
      },
    ]

    const candidateText = formatCandidateEnvelope(
      {
        evalId: 'eval_att_1',
        threadKey: 'github:org/repo#42',
        triggerIds: ['trg_att_1'],
        mode: 'auto',
        deadlineAt: '2026-11-28T10:01:00.000Z',
      },
      [
        {
          id: 'trg_att_1',
          source: 'github',
          threads: [{ source: 'github', id: 'org/repo#42' }],
          actor: { source: 'github', id: 'alice' },
          isOwner: true,
          strength: 'explicit',
          addressed: 'direct',
          at: '2026-11-28T10:00:00.000Z',
          text: '[image]',
          meta: { attachments },
        },
      ],
    )
    expect(candidateText).toContain('localPath=/var/lib/famlr/attachments/2026-11-28/om_att_1/shot.png')
    expect(candidateText).toContain('use read_file')
    expect(candidateText).toContain('pendingDownload=true')
    expect(candidateText).toContain('run: curl -sL https://example.com/dump.zip -o dump.zip')

    const ticket = {
      id: 'tk_att_1',
      slug: 'inspect-media',
      title: 'Inspect media',
      scope: 'Inspect attached screenshot and archive',
      origin: { triggerId: 'trg_att_1', triggerIds: ['trg_att_1'] },
      channels: [],
      inputs: [{ id: 'in_1', kind: 'trigger' as const, text: '[image]', at: '2026-11-28T10:00:00.000Z', isOwner: true }],
      undelivered: ['in_1'],
      assignments: [{ id: 'asg_1', state: 'queued' as const, createdAt: '2026-11-28T10:00:00.000Z' }],
      createdAt: '2026-11-28T10:00:00.000Z',
      updatedAt: '2026-11-28T10:00:00.000Z',
    }
    const workerText = formatWorkerEnvelope(ticket, ticket.assignments[0], ticket.inputs, undefined, {
      repo: 'org/repo',
      prNumber: 42,
      _internalToken: 'secret',
      attachments,
    })
    expect(workerText).toContain('attachments:')
    expect(workerText).toContain('localPath=/var/lib/famlr/attachments/2026-11-28/om_att_1/shot.png')
    expect(workerText).toContain('pendingDownload=true')
    expect(workerText).toContain('repo: org/repo')
    expect(workerText).toContain('prNumber: 42')
    expect(workerText).not.toContain('_internalToken')
  })

  it('surfaces skillsDir without workflowsDir, clarifies USER.md heading, indexes wiki/people, slims executor policy, and documents worker reports/goals/silent upkeep', async () => {
    const peopleDirectory = path.join(wikiDirectory, 'wiki', 'people')
    fs.mkdirSync(peopleDirectory, { recursive: true })
    fs.writeFileSync(path.join(peopleDirectory, 'alice.md'), '# Alice', 'utf8')

    expect(renderWikiIndex(wikiDirectory)).toContain('- people: alice')

    const mainPrompt = composeMainPrompt(wikiDirectory, policy, {
      sources: store.sources.list(),
      installedDrivers: new Set(['claude']),
    })
    expect(mainPrompt).toContain('## Owner (USER.md)')
    expect(mainPrompt).toContain('- skillsDir:')
    expect(mainPrompt).not.toContain('workflowsDir')
    expect(mainPrompt).toContain('[Worker Report]')
    expect(mainPrompt).toContain('famlr_goal')
    expect(mainPrompt).toContain('`goalId`')
    expect(mainPrompt).toContain('famlr_decide_candidate')
    expect(mainPrompt).toContain('famlr_dispatch_ticket')
    expect(mainPrompt).toContain('famlr_followup_ticket')
    expect(mainPrompt).toContain('[Goal Auto-Paused]')
    expect(mainPrompt).toContain('`unavailable`')
    expect(mainPrompt).toContain('`MEMORY.md`')
    expect(mainPrompt).not.toContain('wiki/MEMORY.md')

    const sampleTicket = {
      id: 'tk_slim_1',
      slug: 'slim-policy',
      title: 'Slim policy',
      scope: 'Verify slim executor policy',
      origin: { triggerId: 'trg_slim_1', triggerIds: ['trg_slim_1'] },
      channels: [ownerChannel],
      inputs: [],
      undelivered: [],
      assignments: [{ id: 'asg_1', state: 'queued' as const, createdAt: '2026-11-26T10:00:00.000Z' }],
      createdAt: '2026-11-26T10:00:00.000Z',
      updatedAt: '2026-11-26T10:00:00.000Z',
    }
    const execPrompt = composeExecutorPrompt(wikiDirectory, sampleTicket, policy, {
      sources: store.sources.list(),
    })
    expect(execPrompt).toContain('## Owner (USER.md)')
    expect(execPrompt).toContain('- skillsDir:')
    expect(execPrompt).not.toContain('workflowsDir')
    expect(execPrompt).not.toContain('Policy Constraints')
    expect(execPrompt).not.toContain('Policy & Proactive Rules')
    expect(execPrompt).not.toContain('maxWorkers:')
    expect(execPrompt).not.toContain('quietHours:')
    expect(execPrompt).not.toContain('Auto-handle owner DMs')
    expect(execPrompt).not.toContain('acceptMode:')
    expect(execPrompt).not.toContain('defaultMainDriver:')
    expect(execPrompt).not.toContain('defaultExecutorDriver:')
    expect(execPrompt).not.toContain('sourcePolicies:')
    expect(execPrompt).not.toContain('### Available Executor Drivers')

    expect(execPrompt).toContain('famlr_complete')
    expect(execPrompt).toContain('famlr_progress')
    expect(execPrompt).toContain('famlr_handback')
    expect(execPrompt).toContain('famlr_context')
    expect(execPrompt).toContain('famlr_wiki_save')

    expect(DEFAULT_MEMORY_UPKEEP_PROMPT).toContain('wiki/goals/')
    expect(DEFAULT_MEMORY_UPKEEP_PROMPT).toContain('wiki/people/')
    expect(DEFAULT_MEMORY_UPKEEP_PROMPT).toContain('memory/')
    expect(DEFAULT_MEMORY_UPKEEP_PROMPT).toContain('famlr_wiki_save')
    expect(DEFAULT_MEMORY_UPKEEP_PROMPT).toContain('famlr_complete')
    expect(DEFAULT_MEMORY_UPKEEP_PROMPT).toContain('silentUpkeep: true')
    expect(DEFAULT_MEMORY_UPKEEP_PROMPT).not.toContain('git -C <wikiDir> add --')

    const initHome = path.join(temporaryDirectory, 'init-no-workflows')
    await initFamlrHome(initHome, { probeBins: false })
    expect(fs.existsSync(path.join(initHome, 'workflows'))).toBe(false)
  })

  it('merges attachments and metadata across batched triggers in resolveTriggerMeta while deduplicating attachments', async () => {
    const { engine } = createHarness()
    const sharedPath = path.join(temporaryDirectory, 'shared.png')
    const firstPath = path.join(temporaryDirectory, 'first.png')
    const secondPath = path.join(temporaryDirectory, 'second.pdf')
    const sharedAttachment = {
      kind: 'image',
      fileName: 'shared.png',
      localPath: sharedPath,
    }
    const firstAttachment = {
      kind: 'image',
      fileName: 'first.png',
      localPath: firstPath,
    }
    const secondAttachment = {
      kind: 'file',
      fileName: 'second.pdf',
      localPath: secondPath,
    }

    const trigger1: Trigger = {
      ...makeTrigger('trg_batch_1', 'First message'),
      meta: {
        chatId: 'oc_1',
        firstOnly: 'keep-me',
        contextFields: { messageId: 'om_1', firstCtx: 'a' },
        attachments: [firstAttachment, sharedAttachment],
      },
    }
    const trigger2: Trigger = {
      ...makeTrigger('trg_batch_2', 'Second message'),
      meta: {
        chatId: 'oc_1',
        secondOnly: 'added',
        contextFields: { messageId: 'om_2', secondCtx: 'b' },
        attachments: [sharedAttachment, secondAttachment],
      },
    }

    engine.receive(trigger1)
    nowMs += 100
    engine.evaluateDue()
    const accepted = engine.decide(trigger1.id, {
      kind: 'accept',
      title: 'Batched media',
      scope: 'Inspect all batched attachments',
    })

    engine.receive(trigger2)
    nowMs += 100
    engine.evaluateDue()
    engine.attach(accepted.ticketId!, trigger2.id)

    await effects.drain()

    const workerPrompt = host.submittedPrompts.find(item => item.agentName === `worker-${accepted.ticketId!}`)
    expect(workerPrompt).toBeDefined()
    expect(workerPrompt!.text).toContain(`localPath=${firstPath}`)
    expect(workerPrompt!.text).toContain(`localPath=${sharedPath}`)
    expect(workerPrompt!.text).toContain(`localPath=${secondPath}`)
    expect(workerPrompt!.text.split(`localPath=${sharedPath}`).length - 1).toBe(1)
    expect(workerPrompt!.text).toContain('firstCtx: a')
    expect(workerPrompt!.text).toContain('secondCtx: b')
    expect(workerPrompt!.text).toContain('messageId: om_2')
  })

  it('closes working worker pane and frees slot immediately when ready report ends the ticket', async () => {
    const { engine, manager } = createHarness()

    const trig1 = makeTrigger('trg_ready_stuck_1', 'Investigate issue')
    engine.receive(trig1)
    const dec1 = engine.decide(trig1.id, {
      kind: 'accept',
      title: 'Issue 1',
      scope: 'Investigate issue',
    })
    const ticketId1 = dec1.ticketId!
    const workerName1 = `worker-${ticketId1}`
    await effects.drain()

    const firstPaneId = host.panes.get(workerName1)!.paneId
    const expectedSessionId = host.panes.get(workerName1)!.sessionId
    expect(host.panes.get(workerName1)?.state).toBe('working')
    expect(manager.slots.snapshot().normal).toContain(ticketId1)

    // Worker reports ready while still in working state (e.g. post-report LLM turn stuck retrying)
    engine.report(ticketId1, {
      state: 'ready',
      summary: 'Investigation complete',
      at: new Date(nowMs).toISOString(),
    })
    await effects.drain()

    expect(host.closedPanes).toContain(firstPaneId)
    expect(host.panes.has(workerName1)).toBe(false)
    expect(store.tickets.get(ticketId1)!.assignments[0].sessionId).toBe(expectedSessionId)
    expect(manager.slots.snapshot().normal).not.toContain(ticketId1)
  })

  it('does not fabricate randomUUID for agy when launch sessionId is missing, and persists real Herdr sessionId on close for --resume', async () => {
    policy = PolicyConfigSchema.parse({
      ...policy,
      defaultExecutorDriver: 'agy',
    })
    const { engine } = createHarness()

    const originalEnsure = host.ensureAgentPane.bind(host)
    let shouldClearInitialSession = true
    host.ensureAgentPane = async (spec) => {
      const pane = await originalEnsure(spec)
      if (shouldClearInitialSession && spec.agentName.startsWith('worker-')) {
        shouldClearInitialSession = false
        pane.sessionId = undefined
      }
      return pane
    }

    const trig1 = makeTrigger('trg_agy_sid_1', 'Investigate with agy', { threadId: 'oc_agy_sid_thread' })
    engine.receive(trig1)
    const dec = engine.decide(trig1.id, {
      kind: 'accept',
      driver: 'agy',
      title: 'Agy session test',
      scope: 'Run agy task',
    })
    const ticketId = dec.ticketId!
    const workerName = `worker-${ticketId}`
    await effects.drain()

    // Launch did not fabricate a fake randomUUID when Herdr had no sessionId yet
    expect(store.tickets.get(ticketId)!.assignments[0].sessionId).toBeUndefined()

    // Herdr later discovers the real agy conversation ID before worker closes
    host.panes.get(workerName)!.sessionId = 'agy-real-conv-id'
    engine.report(ticketId, {
      state: 'ready',
      summary: 'Done',
      at: new Date(nowMs).toISOString(),
    })
    await effects.drain()

    expect(store.tickets.get(ticketId)!.assignments[0].sessionId).toBe('agy-real-conv-id')

    // Follow-up resumes with the real agy conversation ID
    const followup = makeTrigger('trg_agy_sid_2', 'Follow up on agy', { threadId: 'oc_agy_sid_thread' })
    engine.receive(followup)
    await effects.drain()

    const resumedSpec = host.specs.get(workerName)!
    expect(resumedSpec.kind).toBe('agy')
    expect(resumedSpec.args).toContain('--resume')
    expect(resumedSpec.args).toContain('agy-real-conv-id')
  })

  it('captures codex real sessionId during polling so crash recovery resumes with codex resume <id>', async () => {
    policy = PolicyConfigSchema.parse({
      ...policy,
      defaultExecutorDriver: 'codex',
    })
    const { engine, manager } = createHarness()

    const originalEnsure = host.ensureAgentPane.bind(host)
    let shouldClearInitialSession = true
    host.ensureAgentPane = async (spec) => {
      const pane = await originalEnsure(spec)
      if (shouldClearInitialSession && spec.agentName.startsWith('worker-')) {
        shouldClearInitialSession = false
        pane.sessionId = undefined
      }
      return pane
    }

    const trig = makeTrigger('trg_codex_sid_1', 'Run codex task', { threadId: 'oc_codex_sid_thread' })
    engine.receive(trig)
    const dec = engine.decide(trig.id, {
      kind: 'accept',
      driver: 'codex',
      title: 'Codex session test',
      scope: 'Run codex task',
    })
    const ticketId = dec.ticketId!
    const workerName = `worker-${ticketId}`
    await effects.drain()

    expect(store.tickets.get(ticketId)!.assignments[0].sessionId).toBeUndefined()

    // While still working, Herdr exposes the real codex thread ID; poll persists it before any crash
    host.panes.get(workerName)!.sessionId = 'codex-real-thread-id'
    await manager.pollAgents()
    expect(store.tickets.get(ticketId)!.assignments[0].sessionId).toBe('codex-real-thread-id')

    // Simulate pane crash before closeWorkerPane or stop hook
    host.panes.delete(workerName)
    await manager.pollAgents()
    await effects.drain()

    const resumedSpec = host.specs.get(workerName)!
    expect(resumedSpec.kind).toBe('codex')
    expect(resumedSpec.args.slice(0, 2)).toEqual(['resume', 'codex-real-thread-id'])
  })

  it('waits for cold-start Agy MCP ready marker on main and worker panes and logs timeout fallback', async () => {
    policy = {
      ...policy,
      defaultMainDriver: 'agy',
      defaultExecutorDriver: 'agy',
    }
    const { engine } = createHarness({
      mcpReadyTimeoutMs: 250,
      mcpReadyPollMs: 25,
    })

    const originalSubmit = host.submitPrompt.bind(host)
    host.submitPrompt = async (agentName, text) => {
      await originalSubmit(agentName, text)
      if (text === '/mcp' && agentName === 'famlr-main') {
        const readyPath = path.join(runtimeDirectory, 'famlr-main', 'mcp-ready.json')
        setTimeout(() => {
          host.panes.get('famlr-main')!.state = 'idle'
          fs.writeFileSync(readyPath, '{"readyAt":"2026-12-02T00:00:00.000Z"}\n', 'utf8')
        }, 30)
      }
      if (text === '/mcp' && agentName.startsWith('worker-')) {
        throw new Error('transient warmup error')
      }
    }

    const sentKeys: Array<{ agentName: string, keys: string[] }> = []
    const originalSendKeys = host.sendKeys.bind(host)
    host.sendKeys = async (agentName, keys) => {
      sentKeys.push({ agentName, keys })
      await originalSendKeys(agentName, keys)
    }

    const trig = makeTrigger('trg_agy_ready_1', 'Check agy cold start', { threadId: 'oc_agy_ready' })
    engine.receive(trig)
    nowMs += 100
    engine.evaluateDue()
    await effects.drain()

    expect(fs.existsSync(path.join(runtimeDirectory, 'famlr-main', 'mcp-ready.json'))).toBe(true)
    expect(sentKeys).toContainEqual({ agentName: 'famlr-main', keys: ['Escape'] })
    const mainPrompts = host.submittedPrompts.filter(p => p.agentName === 'famlr-main').map(p => p.text)
    expect(mainPrompts[0]).toBe('/mcp')
    expect(mainPrompts.some(text => text.includes('[FAMLR CANDIDATE]'))).toBe(true)

    // Worker cold-start with warmup error + missing marker exercises error isolation and timeout fallback cleanly
    const dec = engine.decide(trig.id, {
      kind: 'accept',
      driver: 'agy',
      title: 'Agy worker timeout test',
      scope: 'Check worker cold start timeout',
    })
    await effects.drain()
    expect(host.panes.has(`worker-${dec.ticketId!}`)).toBe(true)
  })
})
