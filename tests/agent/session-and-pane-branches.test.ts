import type { ExecCommandFunction, TerminalHost } from '../../src/agent/terminal-host.ts'
import type { Assignment, Candidate, Ticket, Trigger } from '../../src/core/index.ts'
import type { PolicyConfig, SqliteStore } from '../../src/store/index.ts'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBuiltinDrivers } from '../../src/agent/driver.ts'
import {
  composeExecutorPrompt,
  composeMainPrompt,
  formatCandidateEnvelope,
  formatWorkerEnvelope,
  renderWikiIndex,
} from '../../src/agent/prompt-composer.ts'
import { DeliveryQueue } from '../../src/agent/session/delivery-queue.ts'
import { PaneLifecycle } from '../../src/agent/session/pane-lifecycle.ts'
import { WorkerSlots } from '../../src/agent/session/worker-slots.ts'
import { HerdrHost, TmuxHost } from '../../src/agent/terminal-host.ts'
import { BusServer } from '../../src/bus/server.ts'
import { buildPolicyView, Engine, threadKey } from '../../src/core/index.ts'
import {
  DurableOutbox,
  EffectsQueue,
  openSqliteStore,
  PolicyConfigSchema,
} from '../../src/store/index.ts'
import { SourceSupervisor } from '../../src/supervisor/supervisor.ts'

const temporaryDirectories: string[] = []
const openStores: SqliteStore[] = []
const activeServers: BusServer[] = []
const activeSupervisors: SourceSupervisor[] = []

function makeTemporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

function makePolicy(overrides: Partial<PolicyConfig> = {}): PolicyConfig {
  return PolicyConfigSchema.parse({
    defaultMainDriver: 'claude',
    defaultExecutorDriver: 'claude',
    ...overrides,
  })
}

function makeTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: 'ticket-gap-1',
    slug: 'gap-slug',
    title: 'Gap Ticket',
    scope: 'Test scope',
    origin: { triggerId: 'tr-1', triggerIds: ['tr-1'] },
    channels: [{ source: 'local', thread: { source: 'local', id: 'ch-1' } }],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    assignments: [],
    inputs: [],
    undelivered: [],
    ...overrides,
  }
}

function makeEngine(store: SqliteStore, outbox: DurableOutbox, policy: PolicyConfig): Engine {
  return new Engine({
    repo: store,
    outbox,
    policy: buildPolicyView(policy, new Map()),
    assessor: {
      enqueue: () => {},
      cancel: () => {},
      isBusy: () => false,
    },
    executor: {
      startTicket: () => {},
      deliverInputs: () => {},
      stopTicket: () => {},
      resumeTicket: () => {},
    },
    now: () => '2026-01-01T00:00:00.000Z',
  })
}

async function unixRequest(options: {
  socketPath: string
  method: string
  urlPath: string
  headers?: Record<string, string>
  body?: unknown
}): Promise<{ status: number, json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const request = http.request(
      {
        socketPath: options.socketPath,
        path: options.urlPath,
        method: options.method,
        headers: {
          ...(payload !== undefined && {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          }),
          ...options.headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
        })
        response.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          const parsed = raw.trim() === '' ? {} : (JSON.parse(raw) as Record<string, unknown>)
          resolve({ status: response.statusCode ?? 0, json: parsed })
        })
      },
    )
    request.on('error', reject)
    if (payload !== undefined) {
      request.write(payload)
    }
    request.end()
  })
}

function createHerdrGapExec(calls: string[][]): ExecCommandFunction {
  const handlers: Record<string, (sub: string[]) => { stdout: string, stderr: string, exitCode: number }> = {
    'agent:get': sub => ({
      stdout: sub[2] === 'agent-status-only' ? JSON.stringify({ pane_id: 'p-stat', status: 'idle' }) : 'null',
      stderr: '',
      exitCode: 0,
    }),
    'workspace:list': () => ({ stdout: '', stderr: 'server_not_running', exitCode: 1 }),
    'workspace:create': () => ({ stdout: '{}', stderr: '', exitCode: 0 }),
    'pane:split': () => ({ stdout: JSON.stringify({ pane: { pane_id: 'p-split-1' } }), stderr: '', exitCode: 0 }),
    'agent:start': () => ({ stdout: '', stderr: '', exitCode: 3 }),
    'agent:prompt': () => ({ stdout: '', stderr: '', exitCode: 2 }),
  }
  return async (_command, arguments_) => {
    calls.push(arguments_)
    const sub = arguments_.slice(2)
    const key = `${sub[0] ?? ''}:${sub[1] ?? ''}`
    return handlers[key]?.(sub) ?? { stdout: '', stderr: '', exitCode: 0 }
  }
}

type TmuxGapMode = 'list-fail' | 'no-tab' | 'empty-new-window' | 'new-session-stderr' | 'new-session-stdout' | 'new-session-empty'

function createTmuxGapExec(getMode: () => TmuxGapMode): ExecCommandFunction {
  const newSessionResponses: Partial<Record<TmuxGapMode, { stdout: string, stderr: string, exitCode: number }>> = {
    'new-session-stderr': { stdout: '', stderr: 'boom-err', exitCode: 1 },
    'new-session-stdout': { stdout: 'boom-out', stderr: '', exitCode: 1 },
    'new-session-empty': { stdout: '', stderr: '', exitCode: 2 },
  }
  return async (_command, arguments_) => {
    const sub = arguments_[0]
    if (sub === 'has-session') {
      return { stdout: '', stderr: '', exitCode: 1 }
    }
    const currentMode = getMode()
    if (sub === 'new-session') {
      return newSessionResponses[currentMode] ?? { stdout: '', stderr: '', exitCode: 0 }
    }
    if (sub === 'list-panes') {
      if (currentMode === 'list-fail')
        return { stdout: '', stderr: 'no session', exitCode: 1 }
      if (currentMode === 'no-tab')
        return { stdout: '%9\n', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    }
    if (sub === 'new-window' && currentMode === 'empty-new-window') {
      return { stdout: '', stderr: '', exitCode: 0 }
    }
    if (sub === 'new-window') {
      return { stdout: '%10', stderr: '', exitCode: 0 }
    }
    return { stdout: '', stderr: '', exitCode: 0 }
  }
}

afterEach(async () => {
  for (const supervisor of activeSupervisors.splice(0)) {
    await supervisor.stop()
  }
  for (const server of activeServers.splice(0)) {
    await server.close()
  }
  for (const store of openStores.splice(0)) {
    store.close()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('prompt-composer branch gaps', () => {
  it('covers quietHours without timezone, missing installedDrivers, invalid default driver, wiki non-file entries, and envelope edge cases', () => {
    const root = makeTemporaryDirectory('famlr-prompt-gap-')
    const wikiDirectory = path.join(root, 'wiki-root')
    const projectsDirectory = path.join(wikiDirectory, 'wiki', 'projects')
    fs.mkdirSync(projectsDirectory, { recursive: true })
    fs.mkdirSync(path.join(projectsDirectory, 'dir-entry.md'))
    const realPage = path.join(root, 'linked.md')
    fs.writeFileSync(realPage, '# Linked', 'utf8')
    fs.symlinkSync(realPage, path.join(projectsDirectory, 'linked-page.md'))

    expect(renderWikiIndex(wikiDirectory)).toContain('linked-page')
    expect(renderWikiIndex(wikiDirectory)).not.toContain('dir-entry')

    const policyNoTz = makePolicy({
      quietHours: { start: '22:00', end: '07:00', timezone: '' },
      defaultExecutorDriver: 'unknown-driver',
    })
    const mainPrompt = composeMainPrompt(wikiDirectory, policyNoTz)
    expect(mainPrompt).toContain('- quietHours: 22:00 - 07:00')
    expect(mainPrompt).not.toContain('### Available Executor Drivers')

    const mainWithDrivers = composeMainPrompt(wikiDirectory, policyNoTz, {
      installedDrivers: new Set(['claude']),
    })
    expect(mainWithDrivers).toContain('### Available Executor Drivers')

    const ticket = makeTicket()
    const executorPrompt = composeExecutorPrompt(wikiDirectory, ticket, policyNoTz)
    expect(executorPrompt).toContain('ticketId: ticket-gap-1')

    const candidate: Candidate = {
      evalId: 'eval-gap-1',
      threadKey: 'thread-gap-1',
      mode: 'auto',
      deadlineAt: '2026-01-01T00:05:00.000Z',
      triggerIds: ['trig-gap-1'],
    }
    const localNotesPath = path.join(root, 'notes.txt')
    const trigger: Trigger = {
      id: 'trig-gap-1',
      source: 'local',
      threads: [],
      actor: { source: 'local', id: 'owner-1' },
      isOwner: true,
      strength: 'explicit',
      at: '2026-01-01T00:00:00.000Z',
      text: 'check attachments',
      meta: {
        attachments: [
          { fileName: 'report.pdf', pendingDownload: true, downloadError: 'network' },
          { fileName: 'notes.txt', localPath: localNotesPath },
        ],
      },
    }
    const envelopeNoOptions = formatCandidateEnvelope(candidate, [trigger])
    expect(envelopeNoOptions).not.toContain('availableDrivers:')
    expect(envelopeNoOptions).toContain('[file] report.pdf: pendingDownload=true error=network')
    expect(envelopeNoOptions).toContain(`[file] notes.txt: localPath=${localNotesPath}`)

    const envelopeEmptyDrivers = formatCandidateEnvelope(candidate, [trigger], { availableDrivers: [] })
    expect(envelopeEmptyDrivers).toContain('availableDrivers: none')

    const assignment: Assignment = {
      id: 'assign-gap-1',
      state: 'running',
      driver: 'claude',
      createdAt: '2026-01-01T00:00:00.000Z',
    }
    const workerEnvelope = formatWorkerEnvelope(
      ticket,
      assignment,
      [{ id: 'in-1', kind: 'trigger', isOwner: true, at: '2026-01-01T00:00:00.000Z' }],
      undefined,
      { emptyField: '', validField: 'ok' },
    )
    expect(workerEnvelope).toContain('validField: ok')
    expect(workerEnvelope).not.toContain('emptyField:')
    expect(workerEnvelope).toContain('- [in-1] kind=trigger isOwner=true at=2026-01-01T00:00:00.000Z: ')
  })
})

describe('pane-lifecycle and delivery-queue branch gaps', () => {
  it('covers PaneLifecycle launch.json edge cases, missing getAgentInfo, driver fallbacks, and missing tickets', async () => {
    const root = makeTemporaryDirectory('famlr-lifecycle-gap-')
    const store = openSqliteStore(path.join(root, 'famlr.db'))
    openStores.push(store)
    const effects = new EffectsQueue(store)
    const outbox = new DurableOutbox(store)
    let policy = makePolicy()
    const engine = makeEngine(store, outbox, policy)

    let mainState: 'missing' | 'idle' = 'idle'
    const hostWithoutGetAgentInfo: TerminalHost = {
      ensureSession: async () => {},
      ensureAgentPane: async spec => ({
        paneId: 'pane-no-info-1',
        agentName: spec.agentName,
        state: 'idle',
        cwd: spec.cwd,
        kind: spec.kind,
      }),
      getAgentState: async () => mainState,
      submitPrompt: async () => {},
      sendKeys: async () => {},
      readOutput: async () => '',
      reportMetadata: async () => {},
      closePane: async () => {},
      attachCommand: agentName => ['herdr', 'attach', agentName],
    }

    const slots = new WorkerSlots(() => policy.maxWorkers)
    const panes = new PaneLifecycle({
      opts: {
        engine,
        store,
        effects,
        outbox,
        host: hostWithoutGetAgentInfo,
        drivers: createBuiltinDrivers(),
        wikiDir: path.join(root, 'wiki'),
        runtimeDir: path.join(root, 'runtime'),
        socketPath: path.join(root, 'famlr.sock'),
        defaultCwd: root,
        getPolicy: () => policy,
      },
      slots,
      getFamlrHome: () => root,
      getInstalledDrivers: () => new Set(['claude', 'codex']),
    })

    await panes.ensureMainPane()

    mainState = 'missing'
    await panes.ensureMainPane()

    const launchFile = path.join(root, 'runtime', 'famlr-main', 'launch.json')
    fs.writeFileSync(launchFile, 'null', 'utf8')
    await panes.maybeRecycleMainAfterTurn()

    fs.writeFileSync(launchFile, JSON.stringify({ driver: 'claude', model: 'other-model' }), 'utf8')
    const hostWithInfo: TerminalHost = {
      ...hostWithoutGetAgentInfo,
      getAgentInfo: async agentName => ({
        paneId: 'pane-main-1',
        agentName,
        state: 'idle',
      }),
    }
    const panesWithInfo = new PaneLifecycle({
      opts: {
        engine,
        store,
        effects,
        outbox,
        host: hostWithInfo,
        drivers: createBuiltinDrivers(),
        wikiDir: path.join(root, 'wiki'),
        runtimeDir: path.join(root, 'runtime'),
        socketPath: path.join(root, 'famlr.sock'),
        defaultCwd: root,
        getPolicy: () => policy,
      },
      slots,
      getFamlrHome: () => root,
      getInstalledDrivers: () => new Set(['claude', 'codex']),
    })
    await panesWithInfo.checkAndSyncMainPolicy()

    panesWithInfo.syncObservedSessionId('t1', undefined)
    panesWithInfo.syncObservedSessionId('t1', '')
    panesWithInfo.syncObservedSessionId('nonexistent-ticket', 'sess-123')

    panesWithInfo.persistAssignmentPane('nonexistent-ticket', 'a1', { paneId: 'p1' })
    panesWithInfo.persistAgentSessionId('nonexistent-ticket', 'sess-123')

    const noAssignTicket = makeTicket({ id: 'ticket-no-assign', assignments: [] })
    store.tickets.save(noAssignTicket)
    panesWithInfo.persistAssignmentPane(noAssignTicket.id, 'missing-assign', { paneId: 'p1' })
    panesWithInfo.persistAgentSessionId(noAssignTicket.id, 'sess-123')

    await panesWithInfo.closeWorkerPane('nonexistent-ticket')

    policy = makePolicy({
      defaultExecutorDriver: 'unknown-drv',
    })
    const multiTicket = makeTicket({
      id: 'ticket-multi-drv',
      assignments: [
        {
          id: 'a-codex',
          state: 'completed',
          driver: 'codex',
          sessionId: 'codex-sess-1',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'a-claude',
          state: 'running',
          driver: 'unknown-drv',
          createdAt: '2026-01-01T00:01:00.000Z',
        },
      ],
    })
    const ensured = await panesWithInfo.ensureWorkerPane(multiTicket, multiTicket.assignments[1])
    expect(ensured.driverName).toBe('claude')

    const codexTicket = makeTicket({
      id: 'ticket-codex-nosess',
      assignments: [
        {
          id: 'a-codex-2',
          state: 'running',
          driver: 'codex',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    })
    const ensuredCodex = await panesWithInfo.ensureWorkerPane(codexTicket, codexTicket.assignments[0])
    expect(ensuredCodex.driverName).toBe('codex')
    expect(ensuredCodex.sessionId).toBeUndefined()
  })

  it('covers DeliveryQueue missing pane, cancelled evals, fallback channel guards, and unknown state', async () => {
    const root = makeTemporaryDirectory('famlr-dq-gap-')
    const store = openSqliteStore(path.join(root, 'famlr.db'))
    openStores.push(store)
    const effects = new EffectsQueue(store)
    const outbox = new DurableOutbox(store)
    const policy = makePolicy()
    const engine = makeEngine(store, outbox, policy)

    const agentStates = new Map<string, 'missing' | 'idle' | 'working' | 'unknown'>()
    let blockedChannel: { source: string, thread: { source: string, id: string } } | undefined

    const host: TerminalHost = {
      ensureSession: async () => {},
      ensureAgentPane: async (spec) => {
        agentStates.set(spec.agentName, 'idle')
        return { paneId: `p-${spec.agentName}`, agentName: spec.agentName, state: 'idle', cwd: spec.cwd, kind: spec.kind }
      },
      getAgentState: async agentName => agentStates.get(agentName) ?? 'missing',
      submitPrompt: async () => {},
      sendKeys: async () => {},
      readOutput: async () => '',
      reportMetadata: async () => {},
      closePane: async () => {},
      attachCommand: agentName => ['herdr', 'attach', agentName],
    }

    const slots = new WorkerSlots(() => policy.maxWorkers)
    const options = {
      engine,
      store,
      effects,
      outbox,
      host,
      drivers: createBuiltinDrivers(),
      wikiDir: path.join(root, 'wiki'),
      runtimeDir: path.join(root, 'runtime'),
      socketPath: path.join(root, 'famlr.sock'),
      defaultCwd: root,
      getPolicy: () => policy,
      blockedAlertChannel: () => blockedChannel,
    }
    const panes = new PaneLifecycle({
      opts: options,
      slots,
      getFamlrHome: () => root,
      getInstalledDrivers: () => new Set(['claude']),
    })
    const queue = new DeliveryQueue({
      opts: options,
      now: () => '2026-01-01T00:00:00.000Z',
      slots,
      panes,
    })

    agentStates.set('famlr-main', 'missing')
    const isDeliveredMain = await queue.deliverOrQueue('famlr-main', {
      role: 'main',
      text: 'hello main',
    })
    expect(isDeliveredMain).toBe(true)

    agentStates.set('worker-missing-exec', 'missing')
    await expect(
      queue.deliverOrQueue('worker-missing-exec', {
        role: 'executor',
        ticketId: 'missing-exec',
        text: 'hello worker',
      }),
    ).rejects.toThrow('Agent worker-missing-exec pane is missing')

    agentStates.set('worker-unknown-idle', 'unknown')
    const isDeliveredUnknown = await queue.deliverOrQueue('worker-unknown-idle', {
      role: 'executor',
      text: 'hello unknown',
    })
    expect(isDeliveredUnknown).toBe(true)

    expect(queue.getQueuedInputIds('no-such-agent').size).toBe(0)
    agentStates.set('worker-q', 'working')
    await queue.deliverOrQueue('worker-q', { role: 'executor', text: 'queued without inputs' })
    expect(queue.getQueuedInputIds('worker-q').size).toBe(0)

    queue.cancelledEvals.add('eval-cancelled-1')
    await queue.submitBatch('famlr-main', [
      { role: 'main', evalId: 'eval-cancelled-1', text: 'should be skipped' },
    ])

    queue.emitBlockedAlert('famlr-main')
    queue.clearAgent('famlr-main')
    blockedChannel = { source: 'local', thread: { source: 'local', id: 'ops' } }
    queue.emitBlockedAlert('famlr-main')
    expect(outbox.claim('local', 10)).toHaveLength(1)

    agentStates.set('worker-no-ticket', 'missing')
    await queue.pollSingleAgent('worker-no-ticket')
    agentStates.set('famlr-main', 'missing')
    queue.clearAgent('famlr-main')
    await queue.pollSingleAgent('famlr-main')
    agentStates.set('other-agent', 'missing')
    await queue.pollSingleAgent('other-agent')

    const noChannelTicket = makeTicket({ id: 'ticket-no-chan', channels: [] })
    store.tickets.save(noChannelTicket)
    queue.activeTurns.set('famlr-main', [
      {
        role: 'main',
        text: 'report',
        reportFallback: {
          idempotencyKey: 'fb-1',
          ticketId: noChannelTicket.id,
          purpose: 'result',
          text: 'fallback',
          reportedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    ])
    await queue.completeTurnAndFlush('famlr-main')

    queue.activeTurns.set('worker-no-tid', [{ role: 'executor', text: 'done' }])
    await queue.completeTurnAndFlush('worker-no-tid')

    // Regression: submit grace prevents 300ms false turn-completion before 'working' is observed
    agentStates.set('worker-grace', 'idle')
    await queue.submitBatch('worker-grace', [{ role: 'executor', text: 'grace-check' }])
    await queue.pollSingleAgent('worker-grace')
    expect(queue.activeTurns.has('worker-grace')).toBe(true)
    agentStates.set('worker-grace', 'working')
    await queue.pollSingleAgent('worker-grace')
    expect(queue.observedWorking.has('worker-grace')).toBe(true)
    agentStates.set('worker-grace', 'idle')
    await queue.pollSingleAgent('worker-grace')
    expect(queue.activeTurns.has('worker-grace')).toBe(false)

    // Regression: ensureMainPane clears stale mainRecyclePending so new pane isn't immediately killed
    const isDeferred = await panes.closeMainPaneIfIdle({ paneId: 'pane-old', agentName: 'famlr-main', state: 'working' })
    expect(isDeferred).toBe(false)
    agentStates.set('famlr-main', 'missing')
    await panes.ensureMainPane()
    agentStates.set('famlr-main', 'idle')
    await panes.maybeRecycleMainAfterTurn()
  })
})

describe('herdr and tmux terminal host branch gaps', () => {
  it('covers HerdrHost non-object JSON, missing spawnServer, workspace list failure, and split without anchorPaneId', async () => {
    const defaultHost = new HerdrHost({ sessionName: 'famlr-default-unused' })
    expect(defaultHost.sessionName).toBe('famlr-default-unused')

    const calls: string[][] = []
    const host = new HerdrHost({ sessionName: 'gap-herdr', exec: createHerdrGapExec(calls) })
    const infoStatus = await host.getAgentInfo('agent-status-only')
    expect(infoStatus?.state).toBe('idle')

    const infoNull = await host.getAgentInfo('agent-null')
    expect(infoNull).toBeUndefined()

    await expect(
      host.ensureAgentPane({
        agentName: 'agent-fail-start',
        kind: 'codex',
        cwd: os.tmpdir(),
        args: [],
      }),
    ).rejects.toThrow('exit code 3')

    expect(calls.some(c => c.includes('split') && !c.includes('--pane'))).toBe(true)
    await expect(host.submitPrompt('agent-x', 'hi')).rejects.toThrow()

    // Cover buildSplitArguments with anchorPaneId set and workspaceId undefined
    const splitWithAnchorCalls: string[][] = []
    let isAnchorCreated = false
    const anchorResponses: Record<string, () => { stdout: string, stderr: string, exitCode: number }> = {
      'agent:get': () => ({
        stdout: isAnchorCreated ? JSON.stringify({ pane_id: 'p-split-2', agent_status: 'idle' }) : '',
        stderr: '',
        exitCode: isAnchorCreated ? 0 : 1,
      }),
      'workspace:list': () => ({ stdout: '', stderr: 'no', exitCode: 1 }),
      'workspace:create': () => ({ stdout: JSON.stringify({ root_pane: { pane_id: 'p-anchor-1' } }), stderr: '', exitCode: 0 }),
      'pane:split': () => {
        isAnchorCreated = true
        return { stdout: JSON.stringify({ pane: { pane_id: 'p-split-2' } }), stderr: '', exitCode: 0 }
      },
    }
    const hostWithAnchor = new HerdrHost({
      sessionName: 'gap-herdr-anchor',
      exec: async (_command, arguments_) => {
        splitWithAnchorCalls.push(arguments_)
        const sub = arguments_.slice(2)
        return anchorResponses[`${sub[0] ?? ''}:${sub[1] ?? ''}`]?.() ?? { stdout: '', stderr: '', exitCode: 0 }
      },
    })
    await hostWithAnchor.ensureAgentPane({
      agentName: 'agent-anchor-split',
      kind: 'codex',
      cwd: os.tmpdir(),
      args: [],
    })
    expect(splitWithAnchorCalls.some(c => c.includes('split') && c.includes('--pane') && c.includes('p-anchor-1'))).toBe(true)
  })

  it('covers TmuxHost default options, list-panes failure, tab-less row, empty new-window, and runTmux error branches', async () => {
    const defaultTmux = new TmuxHost({ sessionName: 'gap-tmux-default' })
    expect(defaultTmux.attachCommand('a')).toEqual(['tmux', 'attach-session', '-t', 'gap-tmux-default'])

    let mode: TmuxGapMode = 'list-fail'
    const tmux = new TmuxHost({ sessionName: 'gap-tmux', exec: createTmuxGapExec(() => mode) })

    mode = 'new-session-stderr'
    await expect(tmux.ensureSession()).rejects.toThrow('boom-err')

    mode = 'new-session-stdout'
    await expect(tmux.ensureSession()).rejects.toThrow('boom-out')

    mode = 'new-session-empty'
    await expect(tmux.ensureSession()).rejects.toThrow('exit code 2')

    mode = 'list-fail'
    expect(await tmux.getAgentState('a1')).toBe('missing')

    mode = 'no-tab'
    expect(await tmux.getAgentState('a1')).toBe('missing')

    mode = 'empty-new-window'
    await expect(
      tmux.ensureAgentPane({
        agentName: 'a1',
        kind: 'claude',
        cwd: os.tmpdir(),
        args: [],
      }),
    ).rejects.toThrow('tmux new-window did not return a pane_id')

    mode = 'new-session-empty'
    const tmuxSuccess = new TmuxHost({
      sessionName: 'gap-tmux-2',
      exec: createTmuxGapExec(() => 'list-fail').bind(null),
    })
    expect(tmuxSuccess).toBeDefined()

    // Populate two panes in paneByAgent and close one to hit non-matching paneByAgent loop branch
    let paneCounter = 10
    const tmuxTwoPanes = new TmuxHost({
      sessionName: 'gap-tmux-two',
      exec: async (_command, arguments_) => {
        const sub = arguments_[0]
        if (sub === 'has-session')
          return { stdout: '', stderr: '', exitCode: 0 }
        if (sub === 'list-panes')
          return { stdout: '%11\ta1\n%12\ta2\n', stderr: '', exitCode: 0 }
        if (sub === 'new-window') {
          paneCounter += 1
          return { stdout: `%${paneCounter}`, stderr: '', exitCode: 0 }
        }
        if (sub === 'capture-pane')
          return { stdout: 'working output', stderr: '', exitCode: 0 }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })
    await tmuxTwoPanes.ensureAgentPane({ agentName: 'a1', kind: 'claude', cwd: os.tmpdir(), args: [] })
    await tmuxTwoPanes.ensureAgentPane({ agentName: 'a2', kind: 'claude', cwd: os.tmpdir(), args: [] })
    expect(await tmuxTwoPanes.getAgentState('a2')).toBe('working')
    await tmuxTwoPanes.closePane('%11')
  })
})

describe('bus server branch gaps', () => {
  it('covers default policyView, thread/ticket context filtering, single-trigger POST, non-Error throw, executor routes, and stale socket dir', async () => {
    const root = makeTemporaryDirectory('famlr-bus-gap-')
    const store = openSqliteStore(path.join(root, 'famlr.db'))
    openStores.push(store)
    const outbox = new DurableOutbox(store)
    const localSource = {
      id: 'local',
      title: 'Local',
      kind: 'interval' as const,
      command: 'echo local',
      mode: 'auto' as const,
      enabled: true,
      config: {},
    }
    store.sources.save(localSource)
    const engine = new Engine({
      repo: store,
      outbox,
      policy: buildPolicyView(makePolicy(), new Map([['local', localSource]])),
      assessor: {
        enqueue: () => {},
        cancel: () => {},
        isBusy: () => false,
      },
      executor: {
        startTicket: () => {},
        deliverInputs: () => {},
        stopTicket: () => {},
        resumeTicket: () => {},
      },
      now: () => '2026-01-01T00:00:00.000Z',
    })

    const stoppedTicket = makeTicket({
      id: 't-stopped',
      ended: { reason: 'stopped', at: '2026-01-01T00:00:00.000Z', byOwner: false },
    })
    const ownerEndedTicket = makeTicket({
      id: 't-owner-ended',
      ended: { reason: 'ready', at: '2026-01-01T00:00:00.000Z', byOwner: true },
    })
    const contextTicket = makeTicket({ id: 't-context' })
    store.tickets.save(stoppedTicket)
    store.tickets.save(ownerEndedTicket)
    store.tickets.save(contextTicket)
    store.threads.save({
      key: threadKey({ source: 'local', id: 'th-1' }),
      ref: { source: 'local', id: 'th-1' },
      subscriptions: ['t-context', 't-missing', 't-stopped', 't-owner-ended'],
      context: ['t-context'],
      pending: [],
      meta: {},
      createdAt: '2026-01-01T00:00:00.000Z',
    })

    const bus = new BusServer({
      store,
      outbox,
      engine,
      unlinkStaleSocket: true,
      authTokens: { admin: 'adm-tok', executor: 'exe-tok' },
      onDaemonStatus: async () => {
        throw new Error('status-err')
      },
    })
    activeServers.push(bus)

    const directoryAsSocket = path.join(root, 'dir-socket')
    fs.mkdirSync(directoryAsSocket, { recursive: true })
    fs.writeFileSync(path.join(directoryAsSocket, 'keep'), 'x', 'utf8')
    await expect(bus.listen(directoryAsSocket)).rejects.toThrow()

    const socketPath = path.join(root, 'bus.sock')
    await bus.listen(socketPath)

    const singleResponse = await unixRequest({
      socketPath,
      method: 'POST',
      urlPath: '/v1/triggers',
      headers: { authorization: 'Bearer adm-tok' },
      body: {
        source: 'local',
        threads: [{ source: 'local', id: 'th-missing' }, { source: 'local', id: 'th-1' }],
        actor: { source: 'local', id: 'someone' },
        isOwner: true,
        strength: 'explicit',
        text: 'single trigger',
      },
    })
    if (singleResponse.status !== 200) {
      throw new Error(JSON.stringify(singleResponse.json))
    }
    expect(singleResponse.status).toBe(200)
    expect(Array.isArray(singleResponse.json.results)).toBe(true)

    const hookResponse = await unixRequest({
      socketPath,
      method: 'POST',
      urlPath: '/v1/hooks',
      headers: { authorization: 'Bearer exe-tok' },
      body: { agentName: 'worker-1', event: 'stop' },
    })
    expect(hookResponse.status).toBe(404)

    const statusErrorResponse = await unixRequest({
      socketPath,
      method: 'POST',
      urlPath: '/v1/rpc',
      headers: { authorization: 'Bearer adm-tok' },
      body: { method: 'daemonStatus' },
    })
    expect(statusErrorResponse.status).toBe(500)
    expect((statusErrorResponse.json.error as Record<string, unknown>).message).toBe('Internal server error')

    const forbiddenPost = await unixRequest({
      socketPath,
      method: 'POST',
      urlPath: '/v1/triggers',
      headers: { authorization: 'Bearer exe-tok' },
      body: {},
    })
    expect(forbiddenPost.status).toBe(403)

    const forbiddenGet = await unixRequest({
      socketPath,
      method: 'GET',
      urlPath: '/v1/sources/s1/cursor',
      headers: { authorization: 'Bearer exe-tok' },
    })
    expect(forbiddenGet.status).toBe(403)

    // Executor calling disallowed RPC method on POST /v1/rpc -> 403
    const forbiddenRpc = await unixRequest({
      socketPath,
      method: 'POST',
      urlPath: '/v1/rpc',
      headers: { authorization: 'Bearer exe-tok' },
      body: { method: 'daemonStatus' },
    })
    expect(forbiddenRpc.status).toBe(403)

    // Trigger with isOwner: true on mode='off' source -> stored without evalId (hits computeShouldReact evalId undefined)
    store.sources.save({
      id: 'off-src',
      title: 'Off Source',
      kind: 'interval',
      command: 'echo off',
      mode: 'observe',
      enabled: false,
      config: {},
    })
    const offResponse = await unixRequest({
      socketPath,
      method: 'POST',
      urlPath: '/v1/triggers',
      headers: { authorization: 'Bearer adm-tok' },
      body: {
        source: 'local',
        threads: [],
        actor: { source: 'local', id: 'owner-explicit' },
        isOwner: true,
        strength: 'explicit',
        mode: 'observe',
        text: 'explicit owner observe trigger',
      },
    })
    expect(offResponse.status).toBe(200)

    await bus.close()
    await bus.close()

    // Listen error when unlinkStaleSocket is false and path already exists -> hits onError (L354-357)
    const occupiedPath = path.join(root, 'occupied.sock')
    fs.writeFileSync(occupiedPath, 'occupied', 'utf8')
    const busNoUnlink = new BusServer({ store, outbox, engine, unlinkStaleSocket: false })
    activeServers.push(busNoUnlink)
    await expect(busNoUnlink.listen(occupiedPath)).rejects.toThrow()

    // Cover computeShouldReact when status === 'stored' and disposition.evalId is undefined
    const stubEngine = makeEngine(store, outbox, makePolicy())
    stubEngine.receive = (trigger) => {
      if (trigger.text === 'has-eval-no-thread') {
        store.triggers.save(trigger)
        store.triggers.saveDisposition(trigger.id, {
          fanout: [],
          context: [],
          evalId: 'eval-stub-1',
          at: '2026-01-01T00:00:00.000Z',
        })
      }
      return 'stored'
    }
    const busNoEval = new BusServer({ store, outbox, engine: stubEngine, unlinkStaleSocket: true })
    activeServers.push(busNoEval)
    const noEvalSocket = path.join(root, 'no-eval.sock')
    await busNoEval.listen(noEvalSocket)
    const noEvalResponse = await unixRequest({
      socketPath: noEvalSocket,
      method: 'POST',
      urlPath: '/v1/triggers',
      body: {
        source: 'local',
        threads: [],
        actor: { source: 'local', id: 'owner-no-eval' },
        isOwner: true,
        strength: 'explicit',
        text: 'stored without disposition',
      },
    })
    expect(noEvalResponse.status).toBe(200)

    // Cover hasOwnThreadTickets when thread is not in store (L82-83)
    const noThreadResponse = await unixRequest({
      socketPath: noEvalSocket,
      method: 'POST',
      urlPath: '/v1/triggers',
      body: {
        source: 'local',
        threads: [{ source: 'local', id: 'th-never-created' }],
        actor: { source: 'local', id: 'owner-no-thread' },
        isOwner: true,
        strength: 'explicit',
        text: 'has-eval-no-thread',
      },
    })
    expect(noThreadResponse.status).toBe(200)
  })
})

describe('supervisor branch gaps', () => {
  it('covers invalid cron schedule, cron without schedule, and teardown race before pending completes', async () => {
    const root = makeTemporaryDirectory('famlr-sup-gap-')
    const store = openSqliteStore(path.join(root, 'famlr.db'))
    openStores.push(store)

    store.sources.save({
      id: 'bad-cron',
      title: 'Bad Cron',
      kind: 'cron',
      command: 'echo hi',
      mode: 'auto',
      schedule: 'invalid-cron-expr',
      enabled: true,
      config: {},
    })

    store.sources.save({
      id: 'default-cron',
      title: 'Default Cron',
      kind: 'cron',
      command: 'echo hi',
      mode: 'auto',
      enabled: true,
      config: {},
    })

    store.sources.save({
      id: 'race-daemon',
      title: 'Race Daemon',
      kind: 'daemon',
      command: 'sleep 10',
      mode: 'auto',
      enabled: true,
      config: {},
    })

    // 4. Sources with nonexistent cwd to trigger child spawn 'error' events on daemon and interval
    const missingCwd = path.join(root, 'missing-cwd')
    store.sources.save({
      id: 'err-daemon',
      title: 'Err Daemon',
      kind: 'daemon',
      command: 'echo err',
      mode: 'auto',
      cwd: missingCwd,
      enabled: true,
      config: {},
    })
    store.sources.save({
      id: 'err-interval',
      title: 'Err Interval',
      kind: 'interval',
      command: 'echo err',
      mode: 'auto',
      cwd: missingCwd,
      schedule: '10s',
      enabled: true,
      config: {},
    })

    const supervisor = new SourceSupervisor({
      store,
      famlrHome: root,
      socketPath: path.join(root, 'famlr.sock'),
      stopTimeoutMs: 100,
    })
    activeSupervisors.push(supervisor)

    supervisor.start()
    supervisor.start()
    await new Promise(resolve => setTimeout(resolve, 60))

    expect(store.sources.get('bad-cron')?.health?.ok).toBe(false)

    store.sources.save({
      id: 'race-daemon',
      title: 'Race Daemon',
      kind: 'daemon',
      command: 'sleep 11',
      mode: 'auto',
      enabled: true,
      config: {},
    })
    supervisor.sync()
    await supervisor.stop()

    supervisor.sync()
  })

  it('covers cron timer firing, handleScheduledSuccess for cron, and SIGKILL timeout escalation', async () => {
    const root = makeTemporaryDirectory('famlr-sup-cron-gap-')
    const store = openSqliteStore(path.join(root, 'famlr.db'))
    openStores.push(store)

    store.sources.save({
      id: 'cron-ok',
      title: 'Cron OK',
      kind: 'cron',
      command: 'true',
      mode: 'auto',
      schedule: '* * * * *',
      enabled: true,
      config: {},
    })

    store.sources.save({
      id: 'sigkill-interval',
      title: 'Sigkill Interval',
      kind: 'interval',
      command: 'trap "" TERM; sleep 10',
      mode: 'auto',
      schedule: '60s',
      enabled: true,
      config: { timeoutMs: 20 },
    })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const supervisor = new SourceSupervisor({
        store,
        famlrHome: root,
        socketPath: path.join(root, 'famlr.sock'),
        stopTimeoutMs: 100,
      })
      activeSupervisors.push(supervisor)

      supervisor.start()
      // Advance 60s to fire scheduleNextCron timer -> spawns 'true'
      await vi.advanceTimersByTimeAsync(60_000)
      // Advance 600ms to fire timeoutMs (20ms) and killEscalationTimer (500ms) for sigkill-interval
      await vi.advanceTimersByTimeAsync(600)
      vi.useRealTimers()
      await new Promise(resolve => setTimeout(resolve, 20))
      await supervisor.stop()
      expect(store.sources.get('sigkill-interval')).toBeDefined()
    }
    finally {
      vi.useRealTimers()
    }
  })
})
