import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ClaudeDriver, CodexDriver } from '../../src/agent/driver.ts'
import {
  composeExecutorPrompt,
  composeMainPrompt,
  formatCandidateEnvelope,
  formatWorkerEnvelope,
} from '../../src/agent/prompt-composer.ts'
import { SessionManager } from '../../src/agent/session-manager.ts'
import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  PaneInfo,
  PaneMetadata,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import { Engine, type ChannelRef, type Trigger } from '../../src/core/index.ts'
import {
  buildPolicyView,
  DurableOutbox,
  EffectsQueue,
  openSqliteStore,
  PolicyConfigSchema,
  type PolicyConfig,
  type SqliteStore,
} from '../../src/store/index.ts'

interface RecordedPrompt {
  agentName: string
  text: string
}

class FakeTerminalHost implements TerminalHost {
  sessionEnsured = false
  panes = new Map<string, PaneInfo>()
  specs = new Map<string, EnsureAgentPaneSpec>()
  submittedPrompts: RecordedPrompt[] = []
  sentKeys: Array<{ agentName: string; keys: string[] }> = []
  closedPanes: string[] = []
  metadataUpdates: Array<{ paneId: string; meta: PaneMetadata }> = []
  private paneSeq = 0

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
    for (const [agentName, pane] of this.panes.entries()) {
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

describe('Agent Plane: Drivers, PromptComposer, and SessionManager', () => {
  let tmpDir: string
  let wikiDir: string
  let runtimeDir: string
  let dbPath: string
  let store: SqliteStore
  let effects: EffectsQueue
  let outbox: DurableOutbox
  let host: FakeTerminalHost
  let policy: PolicyConfig
  let nowMs: number

  const ownerChannel: ChannelRef = {
    source: 'feishu',
    thread: { source: 'feishu', id: 'oc_owner_chat' },
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-agent-test-'))
    wikiDir = path.join(tmpDir, 'wiki')
    runtimeDir = path.join(tmpDir, 'runtime')
    dbPath = path.join(tmpDir, 'famlr.db')
    fs.mkdirSync(wikiDir, { recursive: true })
    fs.mkdirSync(runtimeDir, { recursive: true })

    fs.writeFileSync(path.join(wikiDir, 'IDENTITY.md'), '# Famlr\nPersonal chief-of-staff.', 'utf8')
    fs.writeFileSync(path.join(wikiDir, 'USER.md'), '# Owner\nPrefers concise Chinese updates.', 'utf8')
    fs.writeFileSync(path.join(wikiDir, 'MEMORY.md'), '# Memory\nRepo is /srv/app.', 'utf8')

    nowMs = Date.parse('2026-11-26T10:00:00.000Z')
    store = openSqliteStore(dbPath)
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
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function createHarness() {
    let engine!: Engine
    const lazyAssessor = {
      enqueue: (candidate: Parameters<SessionManager['enqueue']>[0]) => manager.enqueue(candidate),
      cancel: (evalId: string) => manager.cancel(evalId),
    }
    const lazyExecutor = {
      startTicket: (ticketId: string, assignmentId: string) => manager.startTicket(ticketId, assignmentId),
      deliverInputs: (ticketId: string, inputIds: string[]) => manager.deliverInputs(ticketId, inputIds),
      stopTicket: (ticketId: string, reason?: string) => manager.stopTicket(ticketId, reason),
      resumeTicket: (ticketId: string, assignmentId: string) => manager.resumeTicket(ticketId, assignmentId),
    }

    engine = new Engine({
      repo: store,
      policy: buildPolicyView(policy, new Map(store.sources.list().map((s) => [s.id, s]))),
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
      drivers: {
        claude: new ClaudeDriver(),
        codex: new CodexDriver(),
      },
      wikiDir,
      runtimeDir,
      socketPath: path.join(tmpDir, 'famlr.sock'),
      defaultCwd: tmpDir,
      getPolicy: () => policy,
      now: () => new Date(nowMs).toISOString(),
      blockedAlertChannel: () => ownerChannel,
    })

    return { engine, manager }
  }

  function makeTrigger(id: string, text: string, opts?: { isOwner?: boolean; threadId?: string }): Trigger {
    return {
      id,
      source: 'feishu',
      threads: [{ source: 'feishu', id: opts?.threadId ?? `oc_thread_${id}` }],
      actor: { source: 'feishu', id: opts?.isOwner === false ? 'ou_other' : 'ou_owner' },
      isOwner: opts?.isOwner ?? true,
      strength: 'explicit',
      at: new Date(nowMs).toISOString(),
      text,
      channel: {
        source: 'feishu',
        thread: { source: 'feishu', id: opts?.threadId ?? `oc_thread_${id}` },
      },
      meta: {},
    }
  }

  it('ClaudeDriver and CodexDriver generate fresh vs resume args, write mcp.json, and configure stop hooks', () => {
    const claude = new ClaudeDriver()
    const codex = new CodexDriver()

    const claudeFresh = claude.prepareLaunch({
      agentName: 'famlr-main',
      role: 'main',
      runtimeDir: path.join(runtimeDir, 'famlr-main'),
      socketPath: '/tmp/famlr.sock',
      systemPrompt: 'Main system prompt',
      cwd: tmpDir,
    })

    expect(claudeFresh.herdrKind).toBe('claude')
    expect(claudeFresh.args).toContain('--mcp-config')
    expect(claudeFresh.args).toContain('--settings')
    expect(claudeFresh.args).toContain('--append-system-prompt-file')
    expect(claudeFresh.args).not.toContain('--resume')
    expect(claudeFresh.env.FAMLR_SOCKET).toBe('/tmp/famlr.sock')
    expect(claudeFresh.env.FAMLR_ROLE).toBe('main')
    expect(claudeFresh.env.FAMLR_TICKET_ID).toBeUndefined()

    const claudeMcp = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'famlr-main', 'mcp.json'), 'utf8'))
    expect(claudeMcp.mcpServers.famlr.command).toBe('famlr-mcp')
    expect(claudeMcp.mcpServers.famlr.env.FAMLR_SOCKET).toBe('/tmp/famlr.sock')
    expect(claudeMcp.mcpServers.famlr.env.FAMLR_ROLE).toBe('main')

    const claudeHooks = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'famlr-main', 'hooks.json'), 'utf8'))
    expect(claudeHooks.hooks.Stop[0].hooks[0].command).toContain("'hook-event'")
    expect(claudeHooks.hooks.Stop[0].hooks[0].command).toContain("'famlr-main'")
    expect(claudeHooks.hooks.Notification[0].hooks[0].command).toContain("'notification'")

    const claudeResume = claude.prepareLaunch({
      agentName: 'worker-tk1',
      role: 'executor',
      ticketId: 'tk_1',
      runtimeDir: path.join(runtimeDir, 'worker-tk1'),
      socketPath: '/tmp/famlr.sock',
      systemPrompt: 'Executor prompt',
      resumeSessionId: 'sess-prev-123',
      cwd: tmpDir,
    })
    expect(claudeResume.args).toContain('--resume')
    expect(claudeResume.args).toContain('sess-prev-123')
    expect(claudeResume.env.FAMLR_TICKET_ID).toBe('tk_1')

    const codexFresh = codex.prepareLaunch({
      agentName: 'worker-tk2',
      role: 'executor',
      ticketId: 'tk_2',
      runtimeDir: path.join(runtimeDir, 'worker-tk2'),
      socketPath: '/tmp/famlr.sock',
      systemPrompt: 'Codex executor prompt',
      cwd: tmpDir,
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
      runtimeDir: path.join(runtimeDir, 'worker-tk2'),
      socketPath: '/tmp/famlr.sock',
      systemPrompt: 'Codex executor prompt',
      resumeSessionId: 'codex-sess-999',
      cwd: tmpDir,
    })
    expect(codexResume.args.slice(0, 2)).toEqual(['resume', 'codex-sess-999'])
  })

  it('PromptComposer uses wikiDir markdown and SQLite PolicyConfig as single source of truth', () => {
    const mainPrompt = composeMainPrompt(wikiDir, policy)
    expect(mainPrompt).toContain('Personal chief-of-staff.')
    expect(mainPrompt).toContain('Prefers concise Chinese updates.')
    expect(mainPrompt).toContain('23:00')
    expect(mainPrompt).toContain('Asia/Shanghai')
    expect(mainPrompt).toContain('Auto-handle owner DMs')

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
    const execPrompt = composeExecutorPrompt(wikiDir, ticket, policy)
    expect(execPrompt).toContain('tk_1')
    expect(execPrompt).toContain('Fix login crash')
    const workerEnv = formatWorkerEnvelope(ticket, ticket.assignments[0], ticket.inputs, 'Recovered from restart')
    expect(workerEnv).toContain('in_1')
    expect(workerEnv).toContain('Recovered from restart')
  })

  it('WorkerSlots enforces maxWorkers=3 while owner wake on idle 4th ticket uses reserved priority slot', async () => {
    const { engine } = createHarness()

    const ticketIds: string[] = []
    for (let i = 1; i <= 4; i += 1) {
      const trig = makeTrigger(`trg_${i}`, `Task ${i}`, { isOwner: false })
      engine.receive(trig)
      const dec = engine.decide(trig.id, {
        kind: 'accept',
        title: `Task ${i}`,
        scope: `Scope ${i}`,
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
    expect(host.submittedPrompts.filter((p) => p.agentName === workerName)).toHaveLength(1)
    expect(await host.getAgentState(workerName)).toBe('working')

    // While worker is working, queue another input -> NOT sent via submitPrompt yet
    const trig2 = makeTrigger('trg_2', 'Second instruction', { threadId: 'oc_thread_trg_1' })
    engine.receive(trig2)
    await effects.drain()

    expect(host.submittedPrompts.filter((p) => p.agentName === workerName)).toHaveLength(1)

    // Hook event fires: worker stopped (state becomes idle)
    host.setAgentState(workerName, 'idle')
    await manager.onHookEvent({ agentName: workerName, event: 'stop', sessionId: 'claude-sess-tk1' })

    // First turn inputsRead + turnEnded recorded, and pending message delivered!
    const updatedTicket = store.tickets.get(ticketId)!
    expect(updatedTicket.inputs[0].readAt).toBeDefined()
    expect(updatedTicket.assignments[0].sessionId).toBe('claude-sess-tk1')
    expect(host.submittedPrompts.filter((p) => p.agentName === workerName)).toHaveLength(2)
    expect(host.submittedPrompts[1].text).toContain('Second instruction')

    // Now simulate worker becoming blocked while another input arrives
    host.setAgentState(workerName, 'blocked')
    const trig3 = makeTrigger('trg_3', 'Third instruction', { threadId: 'oc_thread_trg_1' })
    engine.receive(trig3)
    await effects.drain()

    // submitPrompt withheld, and alert with attachCommand queued to Outbox
    expect(host.submittedPrompts.filter((p) => p.agentName === workerName)).toHaveLength(2)
    const claimed = outbox.claim('feishu', 10)
    expect(claimed.some((m) => m.kind === 'attention' && m.message.text.includes('herdr --session famlr agent attach'))).toBe(true)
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

    const prompts = host.submittedPrompts.filter((p) => p.agentName === `worker-${ticketId}`)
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

    expect(host.submittedPrompts.filter((p) => p.agentName === 'famlr-main')).toHaveLength(1)

    // Second candidate arrives while famlr-main is working -> queued, not submitted yet
    const trig2 = makeTrigger('trg_2', 'Second message')
    engine.receive(trig2)
    nowMs += 6000
    engine.evaluateDue()
    await effects.drain()

    expect(host.submittedPrompts.filter((p) => p.agentName === 'famlr-main')).toHaveLength(1)

    // famlr-main becomes idle -> second candidate is submitted and candidateDelivered recorded
    host.setAgentState('famlr-main', 'idle')
    await manager.onHookEvent({ agentName: 'famlr-main', event: 'stop' })
    expect(host.submittedPrompts.filter((p) => p.agentName === 'famlr-main')).toHaveLength(2)
    expect(host.submittedPrompts[1].text).toContain('Second message')
  })
})
