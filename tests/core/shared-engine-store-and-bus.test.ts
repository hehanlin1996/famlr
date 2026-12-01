import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  PaneInfo,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import type {
  ActorReference,
  AssessorPort,
  DomainEvent,
  ExecutorPort,
  Mandate,
  OutboundMessage,
  OutboxPort,
  Ticket,
  Trigger,
} from '../../src/core/index.ts'
import type {
  PolicyConfig,
  SourceRecord,
  SqliteStore,
} from '../../src/store/index.ts'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BusClient, BusError } from '../../src/bus/client.ts'
import { BusServer } from '../../src/bus/server.ts'
import {
  loadFamlrConfig,
  resolveFamlrConfigPath,
  seedDefaultFamlrConfig,
} from '../../src/config/loader.ts'
import {
  buildPolicyView,
  canRetry,
  DomainError,
  Engine,
  evaluateGate,
  followupOwners,
  isWaitingForPerson,
  key,
  MemoryRepositories,
  revalidateMandate,
  threadKey,
  ticketStage,
} from '../../src/core/index.ts'
import { loadOrCreateBusAuthTokens } from '../../src/daemon/auth-tokens.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import {
  acquireLockFile,
  ensureGoalWikiFile,
  logDomainEvent,
  releaseLockFile,
  resolveDefaultBlockedAlertChannel,
} from '../../src/daemon/helpers.ts'
import { formatReportNotice, noticeFromDomainEvent } from '../../src/daemon/notices.ts'
import { createBuiltinPlugins, loadPlugins } from '../../src/plugins/index.ts'
import {
  asRecord,
  asString,
  optionalNonEmptyString,
  parseJsonRecord,
} from '../../src/shared/json.ts'
import { formatLogLine, logStderr } from '../../src/shared/log.ts'
import { readLastLogLines, resolveLogPath } from '../../src/shared/logs.ts'
import { isBuiltinTrustedSource, isInQuietHours } from '../../src/shared/policy-utilities.ts'
import {
  isProcessAlive,
  pruneExpiredAttachments,
  resolveExecutable,
  resolveFamlrHome,
  resolveHerdrSessionName,
  resolveSocketPath,
  sleep,
} from '../../src/shared/runtime.ts'
import {
  getSourceAdapter,
  registerSourceAdapter,
  renderSourcePromptSummary,
} from '../../src/shared/source-adapters.ts'
import {
  DurableOutbox,
  EffectsQueue,
  Later,
  mergePolicyConfig,
  migrateGoalsSchema,
  migrateMemoryUpkeepPrompt,
  openSqliteStore,
  PolicyConfigSchema,
  PolicyRuleSchema,
  PREVIOUS_MEMORY_UPKEEP_PROMPTS,
  queryTrace,
  queryTraceOnDatabase,
  updateGoalStatusOffline,
} from '../../src/store/index.ts'
import { nextCronDelayMs } from '../../src/supervisor/schedule.ts'
import { parseIntervalMs, SourceSupervisor } from '../../src/supervisor/supervisor.ts'

class SimpleTerminalHost implements TerminalHost {
  private readonly panes = new Map<string, PaneInfo>()
  private seq = 0

  async ensureSession(): Promise<void> {}

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    const existing = this.panes.get(spec.agentName)
    if (existing) {
      return existing
    }
    this.seq += 1
    const pane: PaneInfo = {
      paneId: `w1:p${this.seq}`,
      agentName: spec.agentName,
      state: 'idle',
      cwd: spec.cwd,
      kind: spec.kind,
      sessionId: `sess-${this.seq}`,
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

  async submitPrompt(): Promise<void> {}
  async sendKeys(): Promise<void> {}
  async readOutput(): Promise<string> {
    return ''
  }

  async reportMetadata(): Promise<void> {}
  async closePane(): Promise<void> {}
  attachCommand(agentName: string): string[] {
    return ['herdr', 'agent', 'attach', agentName]
  }
}

const temporaryDirectories: string[] = []
const openStores: Array<{ close: () => void }> = []
const runningServers: BusServer[] = []
const runningSupervisors: SourceSupervisor[] = []
const runningDaemons: FamlrDaemon[] = []

function makeTemporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

async function waitFor(isReady: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isReady()) {
      return
    }
    await sleep(15)
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

async function makeRawHttpSocketRequest(options: {
  socketPath: string
  method: string
  urlPath: string
  token?: string
  rawBody?: string
}): Promise<{ statusCode: number, body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = {}
    if (options.token !== undefined) {
      headers.authorization = `Bearer ${options.token}`
    }
    if (options.rawBody !== undefined) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = Buffer.byteLength(options.rawBody)
    }
    const request = http.request(
      {
        socketPath: options.socketPath,
        path: options.urlPath,
        method: options.method,
        agent: false,
        headers,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
        })
        response.on('end', () => {
          resolve({
            statusCode: response.statusCode ?? 500,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    request.on('error', reject)
    if (options.rawBody !== undefined) {
      request.write(options.rawBody)
    }
    request.end()
  })
}

function createFakePorts(): {
  assessorCalls: string[]
  executorCalls: Array<{ op: string, ticketId: string, detail?: string }>
  outboxMessages: OutboundMessage[]
  events: DomainEvent[]
  busyState: { value: boolean }
  assessor: AssessorPort
  executor: ExecutorPort
  outbox: OutboxPort
} {
  const assessorCalls: string[] = []
  const executorCalls: Array<{ op: string, ticketId: string, detail?: string }> = []
  const outboxMessages: OutboundMessage[] = []
  const events: DomainEvent[] = []
  const busyState = { value: false }

  return {
    assessorCalls,
    executorCalls,
    outboxMessages,
    events,
    busyState,
    assessor: {
      enqueue: (candidate) => {
        assessorCalls.push(`enqueue:${candidate.evalId}`)
      },
      cancel: (evalId) => {
        assessorCalls.push(`cancel:${evalId}`)
      },
      isBusy: () => busyState.value,
    },
    executor: {
      startTicket: (ticketId, assignmentId) => {
        executorCalls.push({ op: 'start', ticketId, detail: assignmentId })
      },
      resumeTicket: (ticketId, assignmentId) => {
        executorCalls.push({ op: 'resume', ticketId, detail: assignmentId })
      },
      deliverInputs: (ticketId, inputIds) => {
        executorCalls.push({ op: 'deliver', ticketId, detail: inputIds.join(',') })
      },
      stopTicket: (ticketId, reason) => {
        executorCalls.push({ op: 'stop', ticketId, detail: reason })
      },
    },
    outbox: {
      enqueue: (message) => {
        outboxMessages.push(message)
      },
    },
  }
}

function makeTrigger(overrides: Partial<Trigger> = {}): Trigger {
  const id = overrides.id ?? `trig-${Math.random().toString(36).slice(2, 10)}`
  const source = overrides.source ?? 'feishu'
  const threadId = overrides.threads?.[0]?.id ?? 'oc_chat_1'
  return {
    id,
    source,
    threads: [{ source, id: threadId }],
    actor: { source, id: 'ou_owner', name: 'Owner' },
    isOwner: true,
    strength: 'explicit',
    addressed: 'direct',
    human: true,
    at: '2026-11-28T10:00:00.000Z',
    text: 'Please check this task',
    channel: { source, thread: { source, id: threadId }, replyTo: 'om_1' },
    meta: {},
    ...overrides,
  }
}

function makeSourceRecord(overrides: Partial<SourceRecord> = {}): SourceRecord {
  return {
    id: 'feishu',
    title: 'Feishu',
    kind: 'daemon',
    command: '',
    mode: 'auto',
    config: {},
    enabled: true,
    ...overrides,
  }
}

afterEach(async () => {
  for (const daemon of runningDaemons.splice(0)) {
    await daemon.stop()
  }
  for (const supervisor of runningSupervisors.splice(0)) {
    await supervisor.stop()
  }
  for (const server of runningServers.splice(0)) {
    await server.close()
  }
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    }
    catch {
      // already closed
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('e2e shared utilities, config loader, plugins, and source adapters', () => {
  it('exercises runtime, json, log, logs, policy-utilities, and source-adapters', async () => {
    const home = makeTemporaryDirectory('famlr-shared-')
    expect(resolveHerdrSessionName(' custom ')).toBe('custom')
    expect(resolveHerdrSessionName(undefined, { FAMLR_HERDR_SESSION: ' env-sess ' })).toBe('env-sess')
    expect(resolveHerdrSessionName(undefined, {})).toBe('famlr')

    expect(resolveFamlrHome(home)).toBe(path.resolve(home))
    expect(resolveFamlrHome(undefined, { FAMLR_HOME: home })).toBe(path.resolve(home))
    expect(resolveSocketPath(home)).toBe(path.join(home, 'famlr.sock'))
    expect(resolveSocketPath(home, undefined, { FAMLR_SOCKET: path.join(home, 'custom.sock') })).toBe(
      path.join(home, 'custom.sock'),
    )

    expect(resolveExecutable('')).toBeUndefined()
    expect(resolveExecutable('definitely-nonexistent-binary-xyz-999')).toBeUndefined()
    expect(resolveExecutable('sh')).toBeDefined()

    expect(isProcessAlive(0)).toBe(false)
    expect(isProcessAlive(-5)).toBe(false)
    expect(isProcessAlive(process.pid)).toBe(true)
    expect(isProcessAlive(999_999_999)).toBe(false)
    await sleep(5)

    // Attachment pruning
    expect(pruneExpiredAttachments(home)).toEqual([])
    expect(pruneExpiredAttachments(home, { retentionDays: -1 })).toEqual([])
    const attachDirectory = path.join(home, 'attachments')
    fs.mkdirSync(path.join(attachDirectory, '2026-11-01'), { recursive: true })
    fs.mkdirSync(path.join(attachDirectory, '2026-11-28'), { recursive: true })
    fs.mkdirSync(path.join(attachDirectory, '2026-02-30'), { recursive: true })
    fs.mkdirSync(path.join(attachDirectory, 'not-a-date'), { recursive: true })
    fs.writeFileSync(path.join(attachDirectory, '2026-11-02'), 'file-not-dir', 'utf8')
    const pruned = pruneExpiredAttachments(home, {
      retentionDays: 7,
      nowMs: Date.parse('2026-11-29T12:00:00.000Z'),
    })
    expect(pruned).toEqual(['2026-11-01'])
    expect(fs.existsSync(path.join(attachDirectory, '2026-11-28'))).toBe(true)

    // json helpers
    expect(asRecord({ a: 1 })).toEqual({ a: 1 })
    expect(asRecord(null)).toBeUndefined()
    expect(asRecord(['a'])).toBeUndefined()
    expect(asString('hi')).toBe('hi')
    expect(asString('')).toBeUndefined()
    expect(optionalNonEmptyString({ k: 'v', empty: '' }, 'k')).toBe('v')
    expect(optionalNonEmptyString({ empty: '' }, 'empty')).toBeUndefined()
    expect(parseJsonRecord('  {"x":1} ')).toEqual({ x: 1 })
    expect(parseJsonRecord('not-json')).toBeUndefined()
    expect(parseJsonRecord('{invalid')).toBeUndefined()
    expect(parseJsonRecord('[]')).toBeUndefined()

    // log & logs helpers
    const line = formatLogLine('test', 'evt', {
      err: new Error('boom'),
      msg: 'hello world',
      obj: { ok: true },
      num: 42,
      skip: undefined,
    })
    expect(line).toContain('[test] evt err="boom" msg="hello world" obj={"ok":true} num=42')
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    logStderr('test', 'ping')
    expect(stderrSpy).toHaveBeenCalled()
    stderrSpy.mockRestore()

    const daemonLog = resolveLogPath(home, 'daemon')
    const sourceLog = resolveLogPath(home, 'cron')
    expect(daemonLog).toBe(path.join(home, 'logs', 'daemon.log'))
    expect(sourceLog).toBe(path.join(home, 'logs', 'sources', 'cron.log'))
    expect(readLastLogLines(daemonLog)).toBe('')
    fs.mkdirSync(path.dirname(daemonLog), { recursive: true })
    fs.writeFileSync(daemonLog, '', 'utf8')
    expect(readLastLogLines(daemonLog)).toBe('')
    fs.writeFileSync(daemonLog, 'line1\nline2\nline3\n', 'utf8')
    expect(readLastLogLines(daemonLog, 2)).toBe('line2\nline3')
    fs.writeFileSync(daemonLog, 'single-line', 'utf8')
    expect(readLastLogLines(daemonLog, 5)).toBe('single-line')

    // policy-utilities
    expect(isBuiltinTrustedSource('local')).toBe(true)
    expect(isBuiltinTrustedSource('cron')).toBe(true)
    expect(isBuiltinTrustedSource('feishu')).toBe(false)
    expect(isInQuietHours('2026-11-28T10:00:00.000Z', { start: '09:00', end: '09:00' })).toBe(false)
    expect(isInQuietHours('2026-11-28T10:00:00.000Z', { start: '09:00', end: '12:00' })).toBe(true)
    expect(isInQuietHours('2026-11-28T13:00:00.000Z', { start: '09:00', end: '12:00' })).toBe(false)
    expect(isInQuietHours('2026-11-28T23:30:00.000Z', { start: '22:00', end: '07:00' })).toBe(true)
    expect(isInQuietHours('2026-11-28T12:00:00.000Z', { start: '22:00', end: '07:00', timezone: 'Asia/Shanghai' })).toBe(false)

    // source-adapters
    registerSourceAdapter({
      sourceId: 'custom-e2e-adapter',
      renderPromptSummary: source => [`custom:${source.id}`],
    })
    expect(getSourceAdapter('custom-e2e-adapter')).toBeDefined()
    expect(renderSourcePromptSummary({ id: 'custom-e2e-adapter', enabled: true, config: {} })).toEqual([
      'custom:custom-e2e-adapter',
    ])
    expect(renderSourcePromptSummary({ id: 'custom-e2e-adapter', enabled: false, config: {} })).toEqual([])
    expect(renderSourcePromptSummary({ id: 'unregistered-adapter', enabled: true, config: {} })).toEqual([])
  })

  it('loads config with env overrides and discovers/loads builtin and external plugins', async () => {
    const home = makeTemporaryDirectory('famlr-cfg-plug-')
    const configPath = resolveFamlrConfigPath(home)
    expect(loadFamlrConfig(home)).toBeDefined()

    seedDefaultFamlrConfig(home)
    expect(fs.existsSync(configPath)).toBe(true)
    // Calling again is a no-op
    seedDefaultFamlrConfig(home)

    fs.writeFileSync(configPath, '', 'utf8')
    expect(loadFamlrConfig(home).terminalHost).toBe('herdr')

    // Write external plugin in <famlrHome>/plugins/ext-a/index.mjs
    const pluginADirectory = path.join(home, 'plugins', 'ext-a')
    fs.mkdirSync(pluginADirectory, { recursive: true })
    fs.writeFileSync(
      path.join(pluginADirectory, 'index.mjs'),
      `export default {
        id: 'ext-a',
        version: '1.0.0',
        prompts: [
          { id: 'p-main', role: 'main', render: () => 'main-p' },
          { id: 'p-exec', role: 'executor', render: () => 'exec-p' },
          { id: 'p-both', role: 'both', render: () => 'both-p' },
        ],
        sources: [{
          adapter: { sourceId: 'ext-source' },
          defaultRecord: () => ({ id: 'ext-source', title: 'Ext', kind: 'interval', command: 'echo ok', mode: 'auto', config: {}, enabled: true }),
        }],
        terminalHosts: {
          customHost: () => ({}),
        },
        webPanels: [{
          id: 'ext-panel',
          title: 'Ext Panel',
          section: 'control',
          fetchData: async () => ({ kind: 'cards', items: [] }),
        }],
      }\n`,
      'utf8',
    )

    // Write explicit plugin in relative path
    const explicitPluginPath = path.join(home, 'custom-plugin.js')
    fs.writeFileSync(
      explicitPluginPath,
      `export const plugin = { id: 'ext-explicit', version: '1.0.0' }\n`,
      'utf8',
    )

    fs.writeFileSync(
      configPath,
      JSON.stringify({
        terminalHost: 'tmux',
        plugins: [
          { id: 'builtin:telemetry', enabled: false },
          { id: 'ext-explicit', enabled: true, path: './custom-plugin.js', config: { flag: true } },
          { id: 'disabled-explicit', enabled: false, path: './missing.js' },
        ],
      }),
      'utf8',
    )

    const config = loadFamlrConfig(home, {
      FAMLR_TERMINAL_HOST: 'herdr',
      FAMLR_DEFAULT_DRIVER: 'codex',
      FAMLR_ALLOW_TERMINAL_INPUT: 'true',
    })
    expect(config.terminalHost).toBe('herdr')
    expect(config.defaultDriver).toBe('codex')
    expect(config.web.allowTerminalInput).toBe(true)

    expect(
      loadFamlrConfig(home, { FAMLR_ALLOW_TERMINAL_INPUT: '0' }).web.allowTerminalInput,
    ).toBe(false)
    expect(
      loadFamlrConfig(home, { FAMLR_ALLOW_TERMINAL_INPUT: 'invalid' }).web.allowTerminalInput,
    ).toBe(true)

    const registry = await loadPlugins({
      famlrHome: home,
      config,
      builtinPlugins: createBuiltinPlugins(),
    })

    expect(registry.getPlugin('builtin:feishu')).toBeDefined()
    expect(registry.getPlugin('builtin:telemetry')).toBeUndefined()
    expect(registry.getPlugin('ext-a')).toBeDefined()
    expect(registry.getPlugin('ext-explicit')).toBeDefined()
    expect(registry.listPlugins().length).toBeGreaterThanOrEqual(4)
    expect(registry.getDriver('nonexistent')).toBeUndefined()
    expect(registry.listDrivers()).toEqual([])
    expect(registry.getTerminalHostFactory('customHost')).toBeDefined()
    expect(registry.getSourceAdapter('ext-source')).toBeDefined()
    expect(registry.listDefaultSources().some(s => s.id === 'ext-source')).toBe(true)
    expect(registry.listPrompts().map(p => p.id)).toEqual(['p-main', 'p-exec', 'p-both'])
    expect(registry.listPrompts('main').map(p => p.id)).toEqual(['p-main', 'p-both'])
    expect(registry.listPrompts('executor').map(p => p.id)).toEqual(['p-exec', 'p-both'])

    const panels = await registry.collectWebPanels()
    expect(panels.some(p => p.id === 'platform-runtime')).toBe(true)
    expect(panels.some(p => p.id === 'ext-panel')).toBe(true)

    // Invalid plugin throws
    const badPluginPath = path.join(home, 'bad-plugin.mjs')
    fs.writeFileSync(badPluginPath, 'export default { notAnId: true }\n', 'utf8')
    await expect(
      loadPlugins({
        famlrHome: home,
        config: {
          ...config,
          plugins: [{ id: 'bad', enabled: true, path: badPluginPath, config: {} }],
        },
      }),
    ).rejects.toThrow('Invalid famlr plugin module')
  })
})

describe('e2e core domain, policy, and engine state machine', () => {
  it('covers MemoryRepositories rollback, DomainError, ticketStage, and canRetry', () => {
    const errorA = new DomainError('unknownTrigger')
    expect(errorA.message).toBe('unknownTrigger')
    expect(errorA.code).toBe('unknownTrigger')

    const repo = new MemoryRepositories()
    repo.goals.create({
      id: 'g1',
      slug: 'goal-1',
      title: 'Goal 1',
      status: 'active',
      wikiPath: 'wiki/goals/goal-1.md',
      channel: { source: 'local', thread: { source: 'local', id: 'goal:goal-1' } },
      consecutiveFailures: 0,
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
    })
    expect(repo.goals.getBySlug('goal-1')?.id).toBe('g1')
    expect(repo.goals.list({ status: 'active' })).toHaveLength(1)
    expect(repo.goals.list({ status: 'paused' })).toHaveLength(0)

    expect(() => {
      repo.atomic(() => {
        repo.goals.update({
          ...repo.goals.get('g1')!,
          status: 'paused',
        })
        throw new Error('rollback')
      })
    }).toThrow('rollback')
    expect(repo.goals.get('g1')?.status).toBe('active')

    const baseTicket: Ticket = {
      id: 't1',
      slug: 't1',
      title: 'T1',
      scope: 'default',
      origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
      channels: [],
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
    }
    expect(canRetry(baseTicket)).toBe(false)
    expect(ticketStage(baseTicket)).toEqual({ stage: 'working' })

    expect(ticketStage({ ...baseTicket, ended: { reason: 'ready', at: '2026-11-28T00:00:00.000Z' } })).toEqual({
      stage: 'ended',
      reason: 'ready',
    })
    expect(canRetry({ ...baseTicket, ended: { reason: 'ready', at: '2026-11-28T00:00:00.000Z' } })).toBe(false)

    const deliveryTicket: Ticket = { ...baseTicket, delivery: { error: 'err', at: '2026-11-28T00:00:00.000Z' } }
    expect(ticketStage(deliveryTicket)).toEqual({ stage: 'person', action: 'delivery' })
    expect(canRetry(deliveryTicket)).toBe(true)

    const attentionTicket: Ticket = {
      ...baseTicket,
      attention: { id: 'att1', question: 'Q?', at: '2026-11-28T00:00:00.000Z' },
    }
    expect(ticketStage(attentionTicket)).toEqual({ stage: 'person', action: 'answer' })

    const readyTicket: Ticket = {
      ...baseTicket,
      assignments: [{
        id: 'a1',
        state: 'completed',
        createdAt: '2026-11-28T00:00:00.000Z',
        report: { state: 'ready', summary: 'done', at: '2026-11-28T00:01:00.000Z' },
      }],
    }
    expect(ticketStage(readyTicket)).toEqual({ stage: 'person', action: 'review' })

    const blockedTicket: Ticket = {
      ...baseTicket,
      assignments: [{
        id: 'a1',
        state: 'completed',
        createdAt: '2026-11-28T00:00:00.000Z',
        report: { state: 'blocked', summary: 'blocked', at: '2026-11-28T00:01:00.000Z' },
      }],
    }
    expect(ticketStage(blockedTicket)).toEqual({ stage: 'person', action: 'blocked' })
    expect(canRetry(blockedTicket)).toBe(true)

    const interruptedTicket: Ticket = {
      ...baseTicket,
      assignments: [{ id: 'a1', state: 'interrupted', createdAt: '2026-11-28T00:00:00.000Z' }],
    }
    expect(ticketStage(interruptedTicket)).toEqual({ stage: 'person', action: 'failed' })
    expect(canRetry(interruptedTicket)).toBe(true)

    const queuedTicket: Ticket = {
      ...baseTicket,
      assignments: [{ id: 'a1', state: 'queued', createdAt: '2026-11-28T00:00:00.000Z' }],
    }
    expect(ticketStage(queuedTicket)).toEqual({ stage: 'working', action: 'queued' })

    const waitingTicket: Ticket = {
      ...baseTicket,
      assignments: [{
        id: 'a1',
        state: 'completed',
        createdAt: '2026-11-28T00:00:00.000Z',
        report: { state: 'waiting', summary: 'wait', at: '2026-11-28T00:01:00.000Z' },
      }],
    }
    expect(ticketStage(waitingTicket)).toEqual({ stage: 'idle' })
  })

  it('covers policy gate, rules, quiet hours, admission cells, and mandate revalidation', () => {
    const policy: PolicyConfig = PolicyConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      acceptMode: 'auto',
      quietHours: { start: '22:00', end: '07:00' },
      sourcePolicies: {
        feishu: {
          allowedActors: ['ou_friend'],
          allowedBots: ['bot_helper'],
          admission: {
            default: {
              listedUnaddressed: 'inferred',
              unlistedAddressed: 'explicit',
              unlistedUnaddressed: 'ignore',
            },
          },
        },
      },
      rules: [
        {
          id: 'rule-deny-spam',
          name: 'Deny spam',
          enabled: true,
          sources: ['feishu'],
          pattern: 'spam',
          action: 'deny',
          reason: 'spam blocked',
        },
        {
          id: 'rule-auto-allow',
          name: 'Allow urgent',
          enabled: true,
          sources: ['feishu', 'custom-src'],
          ownerOnly: false,
          strength: 'inferred',
          pattern: 'urgent',
          action: 'auto',
        },
      ],
    })

    const sources = new Map<string, SourceRecord>([
      ['local', makeSourceRecord({ id: 'local', kind: 'local', mode: 'auto' })],
      ['feishu', makeSourceRecord({ id: 'feishu', mode: 'auto' })],
      ['custom-src', makeSourceRecord({ id: 'custom-src', mode: 'auto' })],
    ])
    const view = buildPolicyView(policy, sources, 3)
    expect(view.policyRevision()).toBe(3)
    expect(view.maxConcurrentExecutors()).toBe(3)
    expect(view.sourceMode('missing')).toBe('off')
    expect(view.sourceMode('feishu')).toBe('auto')

    // Paused gate
    const pausedView = buildPolicyView({ ...policy, paused: true }, sources, 1)
    expect(pausedView.gate(makeTrigger())).toEqual({
      allow: false,
      reasons: [{ code: 'paused', detail: 'System is paused' }],
    })

    // Disabled source
    expect(view.gate(makeTrigger({ source: 'unknown-src' })).allow).toBe(false)

    // Quiet hours: non-owner denied, owner allowed
    const quietTrigger = makeTrigger({
      actor: { source: 'feishu', id: 'ou_friend' },
      isOwner: false,
      at: '2026-11-28T23:30:00.000Z',
    })
    expect(view.gate(quietTrigger)).toEqual({
      allow: false,
      reasons: [{ code: 'filtered_quiet_hours', detail: 'Quiet hours active' }],
    })

    // Builtin trusted source
    const localGate = view.gate(makeTrigger({ source: 'local', actor: { source: 'local', id: 'cli' } }))
    expect(localGate.allow).toBe(true)

    // Non-human bot gating
    expect(view.gate(makeTrigger({ human: false, isOwner: false, actor: { source: 'feishu', id: 'bot_unknown' } })).allow).toBe(false)
    const botGate = view.gate(makeTrigger({ human: false, isOwner: false, actor: { source: 'feishu', id: 'bot_helper' }, addressed: 'mention' }))
    expect(botGate).toMatchObject({ allow: true, basis: 'bot', strength: 'inferred' })

    // Rule deny
    const spamGate = view.gate(makeTrigger({ text: 'this is spam' }))
    expect(spamGate).toEqual({
      allow: false,
      reasons: [{ code: 'filtered_policy', ruleId: 'rule-deny-spam', detail: 'spam blocked' }],
    })

    // Admission cells & followup fallback
    const unlistedAddressed = view.gate(makeTrigger({
      actor: { source: 'feishu', id: 'ou_stranger' },
      isOwner: false,
      addressed: 'mention',
    }))
    expect(unlistedAddressed).toMatchObject({ allow: true, basis: 'admission_cell', strength: 'explicit' })

    const unlistedUnaddressedWithFollowup = view.gate(
      makeTrigger({
        actor: { source: 'feishu', id: 'ou_stranger' },
        isOwner: false,
        addressed: undefined,
      }),
      { hasOwnTickets: true },
    )
    expect(unlistedUnaddressedWithFollowup).toMatchObject({ allow: true, basis: 'followup', strength: 'inferred' })

    const unlistedDenied = view.gate(makeTrigger({
      actor: { source: 'feishu', id: 'ou_stranger' },
      isOwner: false,
      addressed: undefined,
    }))
    expect(unlistedDenied.allow).toBe(false)

    // Revalidate mandates
    const isOwner = (actor: ActorReference): boolean => view.isOwner(actor)
    const hasInferredRules = (rules: string[]): boolean => view.admitsInferred(rules)
    expect(revalidateMandate({ policy, sources, isOwner, hasInferredRules, mandate: undefined })).toEqual({
      ok: false,
      reason: 'legacy_owner_only',
    })
    expect(revalidateMandate({
      policy,
      sources,
      isOwner,
      hasInferredRules,
      mandate: undefined,
      fallbackActor: { source: 'feishu', id: 'ou_owner' },
    })).toEqual({ ok: true })

    const botMandate: Mandate = {
      policyRevision: 1,
      source: 'feishu',
      scope: 'default',
      strength: 'inferred',
      basis: 'bot',
      actorId: 'bot_helper',
      matchedRules: ['rule-auto-allow'],
      at: '2026-11-28T10:00:00.000Z',
    }
    expect(revalidateMandate({ policy, sources, isOwner, hasInferredRules, mandate: botMandate })).toEqual({ ok: true })
    expect(revalidateMandate({
      policy,
      sources,
      isOwner,
      hasInferredRules,
      mandate: { ...botMandate, actorId: 'bot_removed' },
    })).toEqual({ ok: false, reason: 'bot_revoked' })

    const listedMandate: Mandate = { ...botMandate, basis: 'listed', actorId: 'ou_friend' }
    expect(revalidateMandate({ policy, sources, isOwner, hasInferredRules, mandate: listedMandate })).toEqual({ ok: true })
    expect(revalidateMandate({
      policy,
      sources,
      isOwner,
      hasInferredRules,
      mandate: { ...listedMandate, actorId: 'ou_removed' },
    })).toEqual({ ok: false, reason: 'actor_unlisted' })

    const cellMandate: Mandate = {
      ...botMandate,
      basis: 'admission_cell',
      cell: 'unlistedAddressed',
      strength: 'explicit',
      actorId: 'ou_stranger',
    }
    expect(revalidateMandate({ policy, sources, isOwner, hasInferredRules, mandate: cellMandate })).toEqual({ ok: true })
    expect(revalidateMandate({
      policy,
      sources,
      isOwner,
      hasInferredRules,
      mandate: { ...cellMandate, cell: 'unlistedUnaddressed' },
    })).toEqual({ ok: false, reason: 'admission_downgraded' })

    expect(evaluateGate({
      policy,
      sources,
      isOwner,
      trigger: makeTrigger({
        source: 'custom-src',
        actor: { source: 'custom-src', id: 'ou_owner' },
        isOwner: true,
        addressed: undefined,
        strength: 'inferred',
        text: 'urgent check',
      }),
    })).toMatchObject({ allow: true, mode: 'auto', strength: 'inferred' })
  })

  it('exercises full Engine lifecycle: intake, evals, decisions, attach, tickets, assignments, handback, interrupts, and goals', () => {
    let clockMs = Date.parse('2026-11-28T10:00:00.000Z')
    let isPaused = false
    let revision = 1
    const repo = new MemoryRepositories()
    const ports = createFakePorts()

    repo.goals.create({
      id: 'goal_1',
      slug: 'goal-1',
      title: 'Goal 1',
      status: 'active',
      wikiPath: 'wiki/goals/goal-1.md',
      channel: { source: 'local', thread: { source: 'local', id: 'goal:goal-1' } },
      consecutiveFailures: 0,
      createdAt: new Date(clockMs).toISOString(),
      updatedAt: new Date(clockMs).toISOString(),
    })

    const policy: PolicyConfig = PolicyConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      acceptMode: 'auto',
      rules: [{ id: 'r1', enabled: true, action: 'auto' }],
    })
    const sources = new Map<string, SourceRecord>([
      ['feishu', makeSourceRecord({ id: 'feishu', mode: 'auto' })],
      ['cron', makeSourceRecord({ id: 'cron', kind: 'cron', mode: 'auto' })],
      ['obs', makeSourceRecord({ id: 'obs', kind: 'daemon', mode: 'observe' })],
    ])
    const baseView = buildPolicyView(policy, sources, revision)

    const engine = new Engine({
      repo,
      policy: {
        ...baseView,
        isPaused: () => isPaused,
        policyRevision: () => revision,
      },
      assessor: ports.assessor,
      executor: ports.executor,
      outbox: ports.outbox,
      events: (event) => {
        ports.events.push(event)
      },
      now: () => new Date(clockMs).toISOString(),
      config: { evalWindowMs: 50, evalTimeoutMs: 1000 },
    })

    // 1. Intake: duplicate, filtered scope, goal proactive suppression
    expect(engine.receive(makeTrigger({ id: 'tr-disabled', source: 'missing-src' }))).toBe('filtered')
    repo.goals.update({ ...repo.goals.get('goal_1')!, cooldownUntil: '2026-11-28T11:00:00.000Z' })
    expect(engine.receive(makeTrigger({ id: 'tr-cooldown', source: 'cron', meta: { goalId: 'goal_1' } }))).toBe('filtered')
    repo.goals.update({ ...repo.goals.get('goal_1')!, cooldownUntil: undefined })

    // 2. Normal trigger -> eval -> paused shift -> busy extend -> enqueue -> timeout -> reevaluate
    expect(engine.receive(makeTrigger({ id: 'tr-1' }))).toBe('stored')
    expect(engine.receive(makeTrigger({ id: 'tr-1' }))).toBe('duplicate')
    expect(engine.candidate('tr-1')).toBeDefined()

    // Pending buffer while eval active
    expect(engine.receive(makeTrigger({ id: 'tr-1b' }))).toBe('stored')

    isPaused = true
    clockMs += 100
    engine.evaluateDue()
    isPaused = false

    clockMs += 2000
    engine.evaluateDue() // attempt 1 enqueued
    expect(ports.assessorCalls.some(c => c.startsWith('enqueue:'))).toBe(true)

    ports.busyState.value = true
    clockMs += 2000
    engine.evaluateDue() // extended because assessor busy
    ports.busyState.value = false

    clockMs += 2000
    engine.evaluateDue() // attempt 2
    clockMs += 2000
    engine.evaluateDue() // timed out -> unavailable, promotes tr-1b
    expect(engine.candidate('tr-1b')).toBeDefined()

    // 3. Decide direct_reply on tr-1b, then reevaluate tr-1
    const decReply = engine.decide('tr-1b', { kind: 'direct_reply', text: 'Quick answer' })
    expect(decReply.kind).toBe('direct_reply')
    expect(ports.outboxMessages.some(m => m.kind === 'direct_reply')).toBe(true)

    expect(engine.reevaluate('tr-1')).toBe(true)
    expect(engine.reevaluate('tr-1')).toBe(false) // already active
    expect(() => engine.reevaluate('missing-tr')).toThrow(DomainError)

    // 4. Policy change reassessment
    revision = 2
    engine.policyChanged()
    expect(engine.candidate('tr-1')).toBeDefined()

    // 5. Accept decision -> ticket created -> assignment lifecycle
    const decAccept = engine.decide('tr-1', {
      kind: 'accept',
      title: 'Fix bug',
      scope: 'repo',
      acknowledgement: 'On it!',
      driver: 'claude',
    })
    expect(decAccept.kind).toBe('accept')
    const ticketId = decAccept.ticketId!
    const ticket = repo.tickets.get(ticketId)!
    const assignmentId = ticket.assignments[0].id

    engine.assignmentStarted(ticketId, assignmentId)
    expect(() => engine.assignmentStarted(ticketId, 'bad-asg')).toThrow(DomainError)
    engine.inputsDelivered(ticketId, assignmentId, ticket.inputs.map(input => input.id))
    engine.inputsRead(ticketId, ticket.inputs.map(input => input.id))

    // Note, requestStatus, followForContext, ack, handback
    engine.note(ticketId, 'Extra context')
    expect(engine.requestStatus(ticketId)).toBe(true)
    expect(engine.followForContext(ticketId, { source: 'feishu', id: 'oc_ctx' })).toBe(true)
    expect(engine.ack(ticketId, 'tr-1', 'duplicate ack')).toBe(false)

    // Follow-up trigger on owned thread delivers directly to running ticket
    expect(engine.receive(makeTrigger({ id: 'tr-followup', text: 'Follow up info' }))).toBe('stored')
    expect(engine.handback(ticketId, 'tr-followup', 'Not mine')).toBe(true)
    expect(engine.candidate('tr-followup')).toBeDefined()

    // Attach another trigger while eval is active
    expect(engine.receive(makeTrigger({
      id: 'tr-attach',
      threads: [{ source: 'feishu', id: 'oc_other' }],
    }))).toBe('stored')
    engine.attach(ticketId, 'tr-attach', 'attached note')
    engine.markUnrelated(ticketId, threadKey({ source: 'feishu', id: 'oc_ctx' }), 'done reading')

    // Worker report: attention -> note answers -> failed -> retry -> 3 interruptions -> retry -> ready
    engine.report(ticketId, { state: 'attention', summary: 'Need info', question: 'Which env?', at: new Date(clockMs).toISOString() })
    engine.note(ticketId, 'Use staging')
    engine.report(ticketId, { state: 'failed', summary: 'Crashed', at: new Date(clockMs).toISOString() })
    expect(() => engine.retryTicket(ticketId)).not.toThrow()

    const latestAfterRetry = repo.tickets.get(ticketId)!.assignments.at(-1)!.id
    engine.assignmentStarted(ticketId, latestAfterRetry)
    engine.assignmentInterrupted(ticketId, latestAfterRetry)
    const asg2 = repo.tickets.get(ticketId)!.assignments.at(-1)!.id
    engine.assignmentInterrupted(ticketId, asg2)
    const asg3 = repo.tickets.get(ticketId)!.assignments.at(-1)!.id
    engine.assignmentInterrupted(ticketId, asg3)
    expect(repo.tickets.get(ticketId)!.delivery?.error).toContain('3 consecutive')

    const retried = engine.retryTicket(ticketId)
    const asg4 = retried.assignments.at(-1)!.id
    engine.assignmentStarted(ticketId, asg4)
    engine.turnEnded(ticketId, asg4)
    engine.deliveryFailed(ticketId, asg4, 'pane lost')
    engine.retryTicket(ticketId)

    const finalTicket = engine.report(ticketId, { state: 'ready', summary: 'All done', at: new Date(clockMs).toISOString() })
    expect(finalTicket.ended?.reason).toBe('ready')
    expect(() => engine.note(ticketId, 'too late')).toThrow(DomainError)
    expect(engine.requestStatus(ticketId)).toBe(false)

    // Followup on ended (ready) ticket resumes it
    expect(engine.receive(makeTrigger({ id: 'tr-resume', text: 'Reopen please' }))).toBe('stored')
    expect(repo.tickets.get(ticketId)!.ended).toBeUndefined()

    // Stop ticket & unsubscribe
    engine.stopTicket(ticketId, 'Owner cancelled')
    expect(repo.tickets.get(ticketId)!.ended?.reason).toBe('stopped')
    expect(engine.unsubscribe(threadKey({ source: 'feishu', id: 'oc_chat_1' }))).toBe(true)
    expect(engine.unsubscribe(threadKey({ source: 'feishu', id: 'oc_chat_1' }))).toBe(false)

    // Observe mode proactive reply
    const obsResult = engine.reply({
      channel: { source: 'obs', thread: { source: 'obs', id: 't1' } },
      purpose: 'proactive',
      text: 'observe check',
    })
    expect(obsResult.status).toBe('would_reply')

    // Goal failure auto-pause at 3 consecutive failures
    expect(engine.receive(makeTrigger({ id: 'tr-goal-fail', meta: { goalId: 'goal_1' } }))).toBe('stored')
    const decGoal = engine.decide('tr-goal-fail', { kind: 'accept', title: 'Goal job', scope: 'default' })
    const gTicketId = decGoal.ticketId!
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) {
        engine.retryTicket(gTicketId)
      }
      engine.report(gTicketId, { state: 'failed', summary: `fail ${attempt}`, at: new Date(clockMs).toISOString() })
    }
    expect(repo.goals.get('goal_1')?.status).toBe('paused')
    expect(ports.events.some(event_ => event_.type === 'goal.auto_paused')).toBe(true)
  })
})

describe('e2e store: migrations, versions, goals cascade, effects, outbox, and trace', () => {
  it('runs migrations, nested atomic savepoints, versions rollback, and goal cascade', () => {
    const directory = makeTemporaryDirectory('famlr-store-')
    const databasePath = path.join(directory, 'state.db')

    // Create legacy DB without goals table
    const rawDatabase = new DatabaseSync(databasePath)
    rawDatabase.exec('CREATE TABLE legacy (id TEXT PRIMARY KEY);')
    expect(migrateGoalsSchema(rawDatabase).migrated).toBe(true)
    expect(migrateGoalsSchema(rawDatabase).migrated).toBe(false)
    rawDatabase.close()

    const store = openSqliteStore(databasePath)
    openStores.push(store)

    // Memory upkeep prompt migration
    store.sources.save(makeSourceRecord({
      id: 'cron',
      kind: 'cron',
      config: {
        jobs: [
          { id: 'memory-upkeep', prompt: PREVIOUS_MEMORY_UPKEEP_PROMPTS[0], enabled: true },
          { id: 'custom-job', prompt: 'custom', enabled: true },
        ],
      },
    }))
    expect(migrateMemoryUpkeepPrompt(store.sources).migrated).toBe(true)
    expect(migrateMemoryUpkeepPrompt(store.sources).migrated).toBe(false)

    // Versions save & rollback
    const v1 = store.policyVersions.save(PolicyConfigSchema.parse({ ownerOpenId: 'ou_1' }), 'test')
    store.policyVersions.save(PolicyConfigSchema.parse({ ownerOpenId: 'ou_2' }), 'test')
    expect(store.policyVersions.history(10)).toHaveLength(2)
    const v3 = store.policyVersions.rollback(v1.revision, 'rollback')
    expect(v3.value.ownerOpenId).toBe('ou_1')
    expect(() => store.policyVersions.rollback(999, 'bad')).toThrow('Unknown policy revision')

    // Nested atomic savepoints + afterCommit
    const hookOrder: string[] = []
    store.afterCommit(() => {
      hookOrder.push('immediate')
    })
    store.atomic(() => {
      store.afterCommit(() => {
        hookOrder.push('outer')
      })
      expect(() => {
        store.atomic(() => {
          store.afterCommit(() => {
            hookOrder.push('inner-rolled-back')
          })
          throw new Error('inner fail')
        })
      }).toThrow('inner fail')
    })
    expect(hookOrder).toEqual(['immediate', 'outer'])

    // Goal cascade offline
    const nowIso = '2026-11-28T12:00:00.000Z'
    store.goals.create({
      id: 'goal_c',
      slug: 'goal-c',
      title: 'Goal C',
      status: 'active',
      wikiPath: 'wiki/goals/goal-c.md',
      channel: { source: 'local', thread: { source: 'local', id: 'goal:goal-c' } },
      consecutiveFailures: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    store.sources.save(makeSourceRecord({
      id: 'cron',
      kind: 'cron',
      config: { jobs: [{ id: 'j-goal', goalId: 'goal_c', enabled: true }] },
    }))
    store.sources.save(makeSourceRecord({
      id: 'custom-goal-src',
      kind: 'interval',
      config: { meta: { goalId: 'goal_c' } },
    }))
    store.tickets.save({
      id: 'tkt_goal',
      slug: 'tkt-goal',
      title: 'Child',
      scope: 'default',
      goalId: 'goal_c',
      origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
      channels: [],
      inputs: [],
      undelivered: [],
      assignments: [{ id: 'asg1', state: 'running', createdAt: nowIso }],
      createdAt: nowIso,
      updatedAt: nowIso,
    })

    const cascade = updateGoalStatusOffline({
      store,
      idOrSlug: 'goal-c',
      status: 'cancelled',
      reason: 'Done',
    })
    expect(cascade.disabledCronJobs).toEqual(['j-goal'])
    expect(cascade.disabledSources).toEqual(['custom-goal-src'])
    expect(cascade.stoppedTicketIds).toEqual(['tkt_goal'])
    expect(store.tickets.get('tkt_goal')?.ended?.reason).toBe('stopped')
  })

  it('exercises EffectsQueue (coalescing, Later, retry/dead), DurableOutbox FIFO, and Trace queries', async () => {
    const directory = makeTemporaryDirectory('famlr-eff-out-')
    const databasePath = path.join(directory, 'state.db')
    const store = openSqliteStore(databasePath)
    openStores.push(store)

    let nowMs = 1_700_000_000_000
    const deadEvents: string[] = []
    const effects = new EffectsQueue(store, {
      now: () => nowMs,
      onDead: (event) => {
        deadEvents.push(`${event.kind}:${event.key}`)
      },
    })

    // Coalescing waiting key
    const id1 = effects.enqueue('job', 'k1', { step: 1 })
    const id2 = effects.enqueue('job', 'k1', { step: 2 })
    expect(id1).toBe(id2)

    let calls = 0
    effects.handle('job', (payload) => {
      calls += 1
      if (calls === 1) {
        return new Later(50)
      }
      if (calls === 2) {
        throw new Error('transient fail')
      }
      return payload
    }, { baseDelayMs: 10, maxAttempts: 2 })

    await effects.tick()
    await effects.waitForInflight()
    nowMs += 60
    await effects.tick()
    await effects.waitForInflight()
    nowMs += 60
    await effects.tick()
    await effects.waitForInflight()
    expect(calls).toBe(3)

    // Dead effect at maxAttempts
    effects.enqueue('fail-kind', 'k-dead', {})
    effects.handle('fail-kind', () => {
      throw new Error('permanent')
    }, { baseDelayMs: 1, maxAttempts: 1 })
    await effects.tick()
    await effects.waitForInflight()
    expect(deadEvents).toEqual(['fail-kind:k-dead'])

    // Outbox FIFO, retry -> failed unblocking, gone, and recoverInflight
    const outbox = new DurableOutbox(store, { now: () => nowMs })
    const baseMessage = (id: string, text: string): OutboundMessage => ({
      idempotencyKey: id,
      ticketId: 't_out',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1' } },
      kind: 'result',
      text,
      at: new Date(nowMs).toISOString(),
    })
    outbox.send(baseMessage('out-1', 'first'))
    outbox.send(baseMessage('out-1', 'duplicate'))
    outbox.send(baseMessage('out-2', 'second'))
    expect(outbox.hasTicketReplySince('t_out', '2020-01-01T00:00:00.000Z')).toBe(true)

    const claimed1 = outbox.claim('feishu', 10, 'oc_1')
    expect(claimed1.map(r => r.id)).toEqual(['out-1']) // out-2 blocked by FIFO

    // 3 retries mark out-1 as 'failed' and unblock out-2
    for (let index = 0; index < 3; index += 1) {
      outbox.settle('out-1', { status: 'retry', error: `err-${index}` })
      nowMs += 400_000
      if (index < 2) {
        outbox.claim('feishu', 10)
      }
    }
    expect(outbox.status('out-1')?.status).toBe('failed')
    const claimed2 = outbox.claim('feishu', 10)
    expect(claimed2.map(r => r.id)).toEqual(['out-2'])
    outbox.settle('out-2', { status: 'gone', reason: 'chat deleted' })
    expect(outbox.status('out-2')?.status).toBe('gone')
    expect(() => outbox.settle('missing-out', { status: 'sent' })).toThrow('Unknown outbox message')
    expect(outbox.list({ source: 'feishu' }).total).toBe(2)

    // Trace queries
    const trAt = new Date(nowMs).toISOString()
    store.triggers.save(makeTrigger({ id: 'tr-trace', externalId: 'ext-msg-1', at: trAt }))
    store.triggers.saveDisposition('tr-trace', {
      evalId: 'eval-trace',
      decisionId: 'dec-trace',
      at: trAt,
    })
    store.decisions.save({
      id: 'dec-trace',
      evalId: 'eval-trace',
      threadKey: threadKey({ source: 'feishu', id: 'oc_chat_1' }),
      kind: 'direct_reply',
      matchedRules: [],
      reasons: [],
      replyText: 'hi',
      at: trAt,
    })

    expect(queryTraceOnDatabase(store.db, { id: 'tr-trace' })).toHaveLength(1)
    expect(queryTraceOnDatabase(store.db, { id: 'eval-trace' })).toHaveLength(1)
    expect(queryTraceOnDatabase(store.db, { id: 'ext-msg-1' })).toHaveLength(1)
    expect(queryTraceOnDatabase(store.db, { limit: 5 })).toHaveLength(1)

    const report = queryTrace({ famlrHome: directory, id: 'tr-trace' })
    expect(report.exists).toBe(true)
    expect(report.traces[0]?.decision?.kind).toBe('direct_reply')
    const missingDirectory = makeTemporaryDirectory('famlr-missing-db-')
    expect(queryTrace({ famlrHome: missingDirectory }).exists).toBe(false)
  })
})

describe('e2e BusServer, rpc-handlers, and BusClient', () => {
  it('enforces 401/403 auth, covers all RPC methods, and tests source CRUD approval modes', async () => {
    const directory = makeTemporaryDirectory('famlr-bus-')
    const socketPath = path.join(directory, 'famlr.sock')
    const store = openSqliteStore(path.join(directory, 'state.db'))
    openStores.push(store)
    const outbox = new DurableOutbox(store)
    const ports = createFakePorts()

    store.sources.save(makeSourceRecord({ id: 'feishu', mode: 'auto' }))
    store.sources.save(makeSourceRecord({ id: 'local', kind: 'local', mode: 'auto' }))
    store.policyVersions.save(
      PolicyConfigSchema.parse({
        ownerOpenId: 'ou_owner',
        acceptMode: 'auto',
        sourceCrudApproval: 'require_approval',
        rules: [{ id: 'r1', enabled: true, action: 'auto' }],
      }),
      'init',
    )

    const sourceMap = new Map(store.sources.list().map(s => [s.id, s]))
    const currentPolicy = store.policyVersions.current()!.value
    const engine = new Engine({
      repo: store,
      policy: buildPolicyView(currentPolicy, sourceMap, 1),
      assessor: ports.assessor,
      executor: ports.executor,
      outbox,
      config: { evalWindowMs: 5, evalTimeoutMs: 5000 },
    })

    const authTokens = {
      admin: 'admin-token-0123456789abcdef',
      executor: 'exec-token-0123456789abcdef',
    }
    const server = new BusServer({
      store,
      outbox,
      engine,
      authTokens,
      unlinkStaleSocket: true,
      validateRouteDriver: (driver) => {
        return driver === 'bad-driver' ? 'Driver bad-driver not installed' : undefined
      },
      onPluginPanels: async () => [{ id: 'p1', pluginId: 'b1', title: 'P1', payload: { kind: 'cards', items: [] } }],
      onHookEvent: async event => ({ ok: true, event }),
      onDaemonStatus: async () => ({ status: 'healthy' }),
    })
    runningServers.push(server)
    await server.listen(socketPath)

    const adminClient = new BusClient(socketPath, { token: authTokens.admin })
    const execClient = new BusClient(socketPath, authTokens.executor)
    const unauthClient = new BusClient(socketPath)

    // 401 unauthorized
    await expect(unauthClient.rpc({ method: 'daemonStatus' })).rejects.toMatchObject({ statusCode: 401 })
    const badTokenResponse = await makeRawHttpSocketRequest({
      socketPath,
      method: 'POST',
      urlPath: '/v1/rpc',
      token: 'wrong-token',
      rawBody: JSON.stringify({ method: 'daemonStatus' }),
    })
    expect(badTokenResponse.statusCode).toBe(401)

    // Invalid JSON -> 400
    const badJsonResponse = await makeRawHttpSocketRequest({
      socketPath,
      method: 'POST',
      urlPath: '/v1/rpc',
      token: authTokens.admin,
      rawBody: '{bad-json',
    })
    expect(badJsonResponse.statusCode).toBe(400)

    // 403 executor forbidden routes and RPCs
    await expect(execClient.getCursor('feishu')).rejects.toMatchObject({ statusCode: 403 })
    await expect(execClient.rpc({ method: 'daemonStatus' })).rejects.toMatchObject({ statusCode: 403 })
    await expect(execClient.rpc({ method: 'subscription', action: 'unsubscribe', threadKey: 'x' })).rejects.toMatchObject({
      statusCode: 403,
    })

    // Cursors
    expect(await adminClient.getCursor('feishu')).toBeNull()
    await adminClient.setCursor('feishu', { seq: 10 })
    expect(await adminClient.getCursor('feishu')).toEqual({ seq: 10 })
    await expect(adminClient.getCursor('missing-source')).rejects.toMatchObject({ statusCode: 404 })

    // Submit trigger + route + query + reply + report + ack + subscription + policyAction
    const submitted = await adminClient.submitTrigger({
      id: 'bus-tr-1',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'oc_bus_1' }],
      actor: { source: 'feishu', id: 'ou_owner' },
      strength: 'explicit',
      addressed: 'direct',
      text: 'Do work',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_bus_1' }, replyTo: 'om_1' },
    })
    expect(submitted.status).toBe('stored')
    expect(submitted.shouldReact).toBe(true)

    // Invalid driver -> 400
    await expect(adminClient.rpc({
      method: 'route',
      triggerId: 'bus-tr-1',
      outcome: { kind: 'accept', title: 'T', scope: 'default', driver: 'bad-driver' },
    })).rejects.toMatchObject({ statusCode: 400 })

    const decision = await adminClient.rpc<{ ticketId: string }>({
      method: 'route',
      triggerId: 'bus-tr-1',
      outcome: { kind: 'accept', title: 'Bus Task', scope: 'default', driver: 'claude', acknowledgement: 'Acked' },
    })
    const ticketId = decision.ticketId

    // Outbox claim & settle
    const claimed = await adminClient.claimOutbox('feishu', 10, 'oc_bus_1')
    expect(claimed).toHaveLength(1)
    await adminClient.settleOutbox(claimed[0].id, { status: 'sent' })
    await expect(adminClient.settleOutbox('unknown-out-id', { status: 'sent' })).rejects.toMatchObject({ statusCode: 404 })

    // Executor-allowed RPCs
    expect(await execClient.rpc({ method: 'hookEvent', event: { kind: 'stop' } })).toEqual({
      ok: true,
      event: { kind: 'stop' },
    })
    await execClient.rpc({
      method: 'subscription',
      action: 'followForContext',
      ticketId,
      thread: { source: 'feishu', id: 'oc_ctx_bus' },
    })
    await execClient.rpc({
      method: 'subscription',
      action: 'markUnrelated',
      ticketId,
      threadKey: threadKey({ source: 'feishu', id: 'oc_ctx_bus' }),
      reason: 'irrelevant',
    })

    // PolicyAction authorization
    await expect(adminClient.rpc({
      method: 'policyAction',
      action: 'stopTicket',
      ticketId,
      actor: { source: 'feishu', id: 'ou_stranger' },
    })).rejects.toMatchObject({ statusCode: 403 })

    await adminClient.rpc({ method: 'policyAction', action: 'note', ticketId, text: 'Noted' })
    await adminClient.rpc({ method: 'policyAction', action: 'requestStatus', ticketId })
    await execClient.rpc({
      method: 'report',
      ticketId,
      report: { state: 'blocked', summary: 'Blocked', at: new Date().toISOString() },
    })
    await adminClient.rpc({
      method: 'policyAction',
      action: 'retryTicket',
      ticketId,
      actor: { source: 'feishu', id: 'ou_owner' },
    })

    // Query targets
    expect(await adminClient.rpc({ method: 'query', target: 'tickets' })).toBeDefined()
    expect(await adminClient.rpc({ method: 'query', target: 'triggers' })).toBeDefined()
    expect(await adminClient.rpc({ method: 'query', target: 'decisions' })).toBeDefined()
    expect(await adminClient.rpc({ method: 'query', target: 'threads' })).toBeDefined()
    expect(await adminClient.rpc({ method: 'query', target: 'ticket', id: ticketId })).toBeDefined()
    await expect(adminClient.rpc({ method: 'query', target: 'ticket', id: 'missing' })).rejects.toMatchObject({
      statusCode: 404,
    })
    expect(await adminClient.rpc({ method: 'query', target: 'sources' })).toBeDefined()
    expect(await adminClient.rpc({ method: 'query', target: 'policy' })).toBeDefined()
    expect(await adminClient.rpc({ method: 'query', target: 'outbox' })).toBeDefined()
    expect(await adminClient.rpc({ method: 'query', target: 'versions' })).toBeDefined()
    expect(await adminClient.rpc({ method: 'query', target: 'trace', id: 'bus-tr-1' })).toBeDefined()
    expect(await adminClient.rpc({ method: 'query', target: 'pluginPanels' })).toEqual({
      panels: [{ id: 'p1', pluginId: 'b1', title: 'P1', payload: { kind: 'cards', items: [] } }],
    })
    expect(await adminClient.rpc({ method: 'daemonStatus' })).toEqual({ status: 'healthy' })

    // Source CRUD approval: require_approval vs approved vs trusted actor vs auto
    const deniedCreate = await adminClient.rpc<{ approvalRequired?: boolean }>({
      method: 'configure',
      target: 'source',
      actor: 'mcp:agent',
      source: makeSourceRecord({ id: 'ext-1', kind: 'interval', command: 'echo 1' }),
    })
    expect(deniedCreate.approvalRequired).toBe(true)

    const trustedCreate = await adminClient.rpc<{ ok: boolean }>({
      method: 'configure',
      target: 'source',
      actor: 'cli:owner',
      source: makeSourceRecord({ id: 'ext-1', kind: 'interval', command: 'echo 1' }),
    })
    expect(trustedCreate.ok).toBe(true)

    const deniedDelete = await adminClient.rpc<{ approvalRequired?: boolean }>({
      method: 'configure',
      target: 'deleteSource',
      actor: 'mcp:agent',
      id: 'ext-1',
    })
    expect(deniedDelete.approvalRequired).toBe(true)

    const approvedDelete = await adminClient.rpc<{ deleted: boolean }>({
      method: 'configure',
      target: 'deleteSource',
      actor: 'mcp:agent',
      approved: true,
      id: 'ext-1',
    })
    expect(approvedDelete.deleted).toBe(true)

    // Switch sourceCrudApproval to auto
    await adminClient.rpc({
      method: 'configure',
      target: 'policy',
      policy: { sourceCrudApproval: 'auto' },
    })
    const autoCreate = await adminClient.rpc<{ ok: boolean }>({
      method: 'configure',
      target: 'source',
      actor: 'mcp:agent',
      source: makeSourceRecord({ id: 'ext-2', kind: 'interval', command: 'echo 2' }),
    })
    expect(autoCreate.ok).toBe(true)

    // Goals RPCs
    const goal = await adminClient.createGoal({ title: 'Bus Goal' })
    await expect(adminClient.createGoal({ slug: goal.slug, title: 'Dup' })).rejects.toMatchObject({ statusCode: 409 })
    const goalList = await adminClient.listGoals('active')
    expect(goalList.items).toHaveLength(1)
    const fetchedGoal = await adminClient.getGoal(goal.slug)
    expect(fetchedGoal.id).toBe(goal.id)
    const updatedGoal = await adminClient.updateGoalStatus(goal.id, 'achieved', 'Completed')
    expect(updatedGoal.goal.status).toBe('achieved')

    // BusError properties
    try {
      await adminClient.getGoal('unknown-goal-slug')
    }
    catch (error) {
      expect(error).toBeInstanceOf(BusError)
    }
  })
})

function areSupervisorSourcesSettled(store: SqliteStore): boolean {
  const statuses = [
    store.sources.get('int-ok')?.health?.status === 'ok',
    store.sources.get('int-timeout')?.health?.status === 'failing',
    store.sources.get('daemon-fail')?.health?.status === 'failing',
    store.sources.get('bad-cron')?.health?.status === 'failing',
  ]
  return statuses.every(Boolean)
}

describe('e2e supervisor, daemon helpers, notices, auth-tokens, and FamlrDaemon', () => {
  it('covers auth-tokens, notices, daemon helpers, and supervisor schedule/lifecycle', async () => {
    const directory = makeTemporaryDirectory('famlr-sup-')
    const authPath = path.join(directory, 'runtime', 'bus-auth.json')
    const tokens1 = loadOrCreateBusAuthTokens(authPath)
    const tokens2 = loadOrCreateBusAuthTokens(authPath)
    expect(tokens1).toEqual(tokens2)
    fs.writeFileSync(authPath, '{"admin":"short","executor":"short"}', 'utf8')
    const tokens3 = loadOrCreateBusAuthTokens(authPath)
    expect(tokens3.admin).not.toBe('short')

    const store = openSqliteStore(path.join(directory, 'state.db'))
    openStores.push(store)

    // Lockfile acquire/release
    const lockPath = path.join(directory, 'famlr.lock')
    acquireLockFile(lockPath)
    expect(() => acquireLockFile(lockPath)).toThrow('already running')
    releaseLockFile(lockPath)
    fs.writeFileSync(lockPath, '999999999\n', 'utf8')
    acquireLockFile(lockPath) // stale lock removed
    releaseLockFile(lockPath)

    // Goal wiki file
    const wikiDirectory = path.join(directory, 'wiki')
    ensureGoalWikiFile(undefined, {
      id: 'g1',
      slug: 'g1',
      title: 'G1',
      status: 'active',
      wikiPath: 'wiki/goals/g1.md',
      channel: { source: 'local', thread: { source: 'local', id: 'goal:g1' } },
      consecutiveFailures: 0,
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
    })
    ensureGoalWikiFile(wikiDirectory, {
      id: 'g1',
      slug: 'g1',
      title: 'G1',
      status: 'active',
      wikiPath: 'wiki/goals/g1.md',
      channel: { source: 'local', thread: { source: 'local', id: 'goal:g1' } },
      consecutiveFailures: 0,
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
    })
    expect(fs.existsSync(path.join(wikiDirectory, 'wiki/goals/g1.md'))).toBe(true)

    // Blocked alert channel resolution
    const policy = PolicyConfigSchema.parse({ ownerOpenId: 'ou_global' })
    expect(resolveDefaultBlockedAlertChannel(store, () => policy)).toBeUndefined()
    store.sources.save(makeSourceRecord({ id: 'feishu', enabled: true }))
    expect(resolveDefaultBlockedAlertChannel(store, () => policy)?.thread.id).toBe('ou_global')
    expect(resolveDefaultBlockedAlertChannel(store, () => policy, {
      terminalHost: 'herdr',
      defaultDriver: 'claude',
      limits: { maxWorkers: 4, workerTimeoutMs: 1_800_000, pollIntervalMs: 5000, logRetentionDays: 7 },
      heartbeat: { enabled: true, intervalMs: 60_000, quietHours: { start: '23:00', end: '07:00' } },
      drivers: { dshProfile: 'default' },
      web: { allowTerminalInput: false, host: '127.0.0.1', port: 0 },
      plugins: [],
      alertChannel: { source: 'local', threadId: 'ops' },
    })?.thread.id).toBe('ops')

    // Notices & logDomainEvent
    const noticeTicket: Ticket = {
      id: 't-notice',
      slug: 't-notice',
      title: 'T',
      scope: 'default',
      origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
      channels: [{ source: 'feishu', thread: { source: 'feishu', id: 'oc_1' } }],
      inputs: [],
      undelivered: [],
      assignments: [{
        id: 'asg-1',
        state: 'completed',
        createdAt: '2026-11-28T00:00:00.000Z',
        report: { state: 'ready', summary: 'Finished', at: '2026-11-28T00:01:00.000Z' },
      }],
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:01:00.000Z',
    }
    store.tickets.save(noticeTicket)
    expect(formatReportNotice(noticeTicket, { state: 'progress', summary: 'x', at: '2026-11-28T00:00:00.000Z' })).toBeUndefined()
    expect(noticeFromDomainEvent({
      type: 'assignment.reported',
      ticketId: 't-notice',
      assignmentId: 'asg-1',
      state: 'ready',
      at: '2026-11-28T00:01:00.000Z',
    }, store)?.fallback?.purpose).toBe('result')
    expect(noticeFromDomainEvent({
      type: 'goal.auto_paused',
      goalId: 'g1',
      slug: 'g1',
      consecutiveFailures: 3,
      ticketId: 't-notice',
      at: '2026-11-28T00:01:00.000Z',
    }, store)?.text).toContain('Goal Auto-Paused')

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    logDomainEvent({ type: 'eval.started', evalId: 'e1', threadKey: 'tk', triggerIds: ['t1'], at: '2026-11-28T00:00:00.000Z' }, () => policy)
    logDomainEvent({ type: 'eval.decided', evalId: 'e1', decisionId: 'd1', kind: 'accept', ticketId: 't1', at: '2026-11-28T00:00:00.000Z' }, () => policy)
    logDomainEvent({ type: 'ticket.created', ticketId: 't1', slug: 's1', driver: 'claude', at: '2026-11-28T00:00:00.000Z' }, () => policy)
    logDomainEvent({ type: 'ticket.ended', ticketId: 't1', reason: 'ready', at: '2026-11-28T00:00:00.000Z' }, () => policy)
    logDomainEvent({ type: 'goal.auto_paused', goalId: 'g1', slug: 'g1', consecutiveFailures: 3, ticketId: 't1', at: '2026-11-28T00:00:00.000Z' }, () => policy)
    stderrSpy.mockRestore()

    // Schedule helpers
    expect(parseIntervalMs(undefined, { intervalMs: 250 })).toBe(250)
    expect(parseIntervalMs('2s', {})).toBe(2000)
    expect(parseIntervalMs('invalid', {})).toBe(60_000)
    expect(nextCronDelayMs('* * * * *')).toBeGreaterThanOrEqual(10)

    // SourceSupervisor: interval success, interval failure/timeout, daemon backoff, invalid cron
    store.sources.save(makeSourceRecord({
      id: 'int-ok',
      kind: 'interval',
      command: 'echo hello',
      schedule: '50ms',
      enabled: true,
    }))
    store.sources.save(makeSourceRecord({
      id: 'int-timeout',
      kind: 'interval',
      command: 'sleep 5',
      schedule: '5s',
      config: { timeoutMs: 60 },
      enabled: true,
    }))
    store.sources.save(makeSourceRecord({
      id: 'daemon-fail',
      kind: 'daemon',
      command: 'exit 1',
      enabled: true,
    }))
    store.sources.save(makeSourceRecord({
      id: 'bad-cron',
      kind: 'cron',
      command: 'echo never',
      schedule: 'not a cron',
      enabled: true,
    }))

    const supervisor = new SourceSupervisor({
      store,
      famlrHome: directory,
      socketPath: path.join(directory, 'famlr.sock'),
      busToken: tokens1.admin,
      baseBackoffMs: 20,
      maxBackoffMs: 100,
      stopTimeoutMs: 100,
    })
    runningSupervisors.push(supervisor)
    supervisor.start()

    await waitFor(() => areSupervisorSourcesSettled(store))

    // Sync disables removed source
    store.sources.delete('int-timeout')
    supervisor.sync()
    await supervisor.stop()
  })

  it('starts and stops FamlrDaemon end-to-end with attachment pruning and BusClient RPCs', async () => {
    const home = makeTemporaryDirectory('famlr-daemon-e2e-')
    fs.mkdirSync(path.join(home, 'attachments', '2020-01-01'), { recursive: true })

    const daemon = new FamlrDaemon({
      famlrHome: home,
      host: new SimpleTerminalHost(),
      detectInstalledDrivers: () => new Set(['claude']),
      evalWindowMs: 20,
      passIntervalMs: 150,
    })
    runningDaemons.push(daemon)

    expect(() => daemon.store).toThrow('not started')
    expect(() => daemon.engine).toThrow('not started')
    expect(() => daemon.sessionManager).toThrow('not started')

    await daemon.start()
    await daemon.start() // idempotent

    expect(fs.existsSync(path.join(home, 'attachments', '2020-01-01'))).toBe(false)
    expect(fs.existsSync(daemon.lockPath)).toBe(true)
    expect(fs.existsSync(daemon.busTokenPath)).toBe(true)

    // BusClient reads token from runtime/bus.token automatically
    const client = new BusClient(daemon.socketPath)
    const status = await client.rpc<{ status: string }>({ method: 'daemonStatus' })
    expect(status).toBeDefined()

    await client.submitTrigger({
      id: key('local', 'daemon-e2e-1'),
      source: 'local',
      threads: [{ source: 'local', id: 'cli:e2e' }],
      actor: { source: 'local', id: 'cli', name: 'CLI' },
      isOwner: true,
      strength: 'explicit',
      addressed: 'direct',
      text: 'Hello daemon',
    })
    await daemon.runPass()

    await daemon.stop()
    expect(fs.existsSync(daemon.lockPath)).toBe(false)
    expect(fs.existsSync(daemon.busTokenPath)).toBe(false)
  })

  it('covers remaining core, policy, store, bus, daemon, and supervisor edge cases', async () => {
    // 1. model.ts: isWaitingForPerson & followupOwners
    const repo = new MemoryRepositories()
    const ports = createFakePorts()
    const baseTicket: Ticket = {
      id: 't_wait',
      slug: 't-wait',
      title: 'Wait',
      scope: 'default',
      origin: { triggerId: 'tr_w', triggerIds: ['tr_w'] },
      channels: [],
      inputs: [],
      undelivered: [],
      assignments: [{
        id: 'a1',
        state: 'completed',
        createdAt: '2026-11-28T00:00:00.000Z',
        report: { state: 'ready', summary: 'done', at: '2026-11-28T00:01:00.000Z' },
      }],
      follows: [{ id: 'f1', ref: { source: 'feishu', id: 'oc_f' }, createdAt: '2026-11-28T00:00:00.000Z' }],
      createdAt: '2026-11-28T00:00:00.000Z',
      updatedAt: '2026-11-28T00:00:00.000Z',
    }
    expect(isWaitingForPerson(baseTicket)).toBe(true)
    expect(isWaitingForPerson({ ...baseTicket, ended: { reason: 'ready', at: '2026-11-28T00:02:00.000Z' } })).toBe(false)
    expect(isWaitingForPerson({ ...baseTicket, delivery: { error: 'err', at: '2026-11-28T00:02:00.000Z' } })).toBe(true)

    repo.tickets.save(baseTicket)
    repo.threads.save({
      key: threadKey({ source: 'feishu', id: 'oc_own' }),
      ref: { source: 'feishu', id: 'oc_own' },
      createdAt: '2026-11-28T00:00:00.000Z',
      subscriptions: ['t_wait'],
      pending: [],
      meta: {},
    })
    expect(followupOwners({ id: 'tr_bot', human: false, threads: [{ source: 'feishu', id: 'oc_own' }] }, repo)).toEqual([])
    expect(followupOwners({ id: 'tr_hum', human: true, threads: [{ source: 'feishu', id: 'oc_own' }] }, repo)).toEqual(['t_wait'])

    // 2. Engine edge cases: inferred guards, observe would_accept, stop/ignore/unavailable, attach errors, dropped/waiting/progress
    const policy = PolicyConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      acceptMode: 'auto',
      sourcePolicies: {
        ext: {
          allowedActors: ['ou_friend'],
          admission: {
            default: { listedUnaddressed: 'inferred', unlistedAddressed: 'inferred', unlistedUnaddressed: 'ignore' },
          },
        },
      },
      rules: [],
    })
    const sources = new Map<string, SourceRecord>([
      ['ext', makeSourceRecord({ id: 'ext', mode: 'auto' })],
      ['obs', makeSourceRecord({ id: 'obs', mode: 'observe' })],
    ])
    const engine = new Engine({
      repo,
      policy: buildPolicyView(policy, sources, 1),
      assessor: ports.assessor,
      executor: ports.executor,
      outbox: ports.outbox,
      config: { evalWindowMs: 10, evalTimeoutMs: 500 },
    })

    // Inferred trigger cannot direct_reply, stop, or accept without rules
    expect(engine.receive(makeTrigger({
      id: 'tr-inf-1',
      source: 'ext',
      actor: { source: 'ext', id: 'ou_friend' },
      isOwner: false,
      strength: 'inferred',
      addressed: undefined,
    }))).toBe('stored')
    expect(engine.decide('tr-inf-1', { kind: 'direct_reply', text: 'no' }).kind).toBe('ignore')

    expect(engine.receive(makeTrigger({
      id: 'tr-inf-2',
      source: 'ext',
      actor: { source: 'ext', id: 'ou_friend' },
      isOwner: false,
      strength: 'inferred',
      addressed: undefined,
    }))).toBe('stored')
    expect(engine.decide('tr-inf-2', { kind: 'stop' }).kind).toBe('ignore')

    expect(engine.receive(makeTrigger({
      id: 'tr-inf-3',
      source: 'ext',
      actor: { source: 'ext', id: 'ou_friend' },
      isOwner: false,
      strength: 'inferred',
      addressed: undefined,
    }))).toBe('stored')
    expect(engine.decide('tr-inf-3', { kind: 'accept', title: 'No rules', scope: 'default' }).kind).toBe('ignore')

    // Observe mode -> would_accept
    expect(engine.receive(makeTrigger({ id: 'tr-obs-1', source: 'obs' }))).toBe('stored')
    expect(engine.decide('tr-obs-1', { kind: 'accept', title: 'Obs', scope: 'default' }).kind).toBe('would_accept')

    // Unavailable decision + unknownTrigger/evalFinished/attach errors
    expect(engine.receive(makeTrigger({ id: 'tr-unavail', source: 'ext' }))).toBe('stored')
    expect(engine.decide('tr-unavail', { kind: 'unavailable' }).kind).toBe('unavailable')
    expect(() => engine.decide('missing-tr', { kind: 'ignore' })).toThrow(DomainError)
    expect(() => engine.decide('tr-unavail', { kind: 'ignore' })).toThrow(DomainError)
    expect(() => engine.attach('t_wait', 'missing-tr')).toThrow(DomainError)
    expect(() => engine.attach('missing-t', 'tr-unavail')).toThrow(DomainError)

    // Accept -> report progress/waiting/dropped + idle followup resume
    expect(engine.receive(makeTrigger({ id: 'tr-drop', source: 'ext' }))).toBe('stored')
    const decDrop = engine.decide('tr-drop', { kind: 'accept', title: 'Drop', scope: 'default' })
    const dropId = decDrop.ticketId!
    engine.candidateDelivered(decDrop.evalId)
    engine.report(dropId, { state: 'progress', summary: 'working', at: '2026-11-28T10:00:00.000Z' })
    engine.report(dropId, { state: 'waiting', summary: 'idle', at: '2026-11-28T10:01:00.000Z' })
    // Followup on idle (waiting) ticket creates queued assignment & resumes
    expect(engine.receive(makeTrigger({
      id: 'tr-drop-fu',
      source: 'ext',
      threads: [{ source: 'ext', id: 'oc_chat_1' }],
      text: 'wake up',
    }))).toBe('stored')
    engine.report(dropId, { state: 'dropped', summary: 'not needed', at: '2026-11-28T10:02:00.000Z' })
    expect(repo.tickets.get(dropId)?.ended?.reason).toBe('dropped')
    expect(() => engine.attach(dropId, 'tr-unavail')).toThrow(DomainError)
    expect(() => engine.retryTicket(dropId)).toThrow(DomainError)
    expect(engine.stopTicket(dropId).ended?.reason).toBe('dropped')

    // 3. Policy & mandate edge cases
    expect(PolicyRuleSchema.safeParse({ id: 'bad', pattern: '[unclosed', action: 'deny' }).success).toBe(false)
    const mergedPolicy = mergePolicyConfig(policy, {
      sourcePolicies: { ext: { allowedBots: ['bot1'] } },
      executorDrivers: { claude: { enabled: true, defaultModel: 'sonnet' } },
    })
    expect(mergedPolicy.sourcePolicies.ext?.allowedBots).toEqual(['bot1'])
    expect(mergedPolicy.executorDrivers?.claude?.defaultModel).toBe('sonnet')

    const view = buildPolicyView(mergedPolicy, sources, 1)
    expect(view.canControlTicket({ source: 'ext', id: 'ou_explicit' }, {
      ...baseTicket,
      mandate: {
        policyRevision: 1,
        source: 'ext',
        scope: 'default',
        strength: 'explicit',
        basis: 'admission_cell',
        actorId: 'ou_explicit',
        matchedRules: [],
        at: '2026-11-28T00:00:00.000Z',
      },
    })).toBe(true)

    expect(revalidateMandate({
      policy: mergedPolicy,
      sources,
      isOwner: actor => view.isOwner(actor),
      hasInferredRules: rules => view.admitsInferred(rules),
      mandate: {
        policyRevision: 1,
        source: 'ext',
        scope: 'default',
        strength: 'inferred',
        basis: 'followup',
        actorId: 'ou_friend',
        matchedRules: [],
        at: '2026-11-28T00:00:00.000Z',
      },
    })).toEqual({ ok: false, reason: 'inferred_revoked' })

    // 4. Store edge cases: trace by ticketId/decisionId + outbox/effects/notices, EffectsQueue throw Later & drain
    const storeDirectory = makeTemporaryDirectory('famlr-edge-store-')
    const store = openSqliteStore(path.join(storeDirectory, 'state.db'))
    openStores.push(store)
    expect(() => store.sources.updateCursor('missing', {})).toThrow('Unknown source')
    expect(() => store.sources.updateHealth('missing', { ok: true })).toThrow('Unknown source')

    const effects = new EffectsQueue(store)
    let laterCalls = 0
    effects.handle('later-throw', () => {
      laterCalls += 1
      if (laterCalls === 1) {
        throw new Later(5)
      }
    }, { baseDelayMs: 5 })
    effects.enqueue('later-throw', 'k1', {})
    await effects.drain()
    expect(laterCalls).toBe(1)

    // Notices edge cases
    expect(noticeFromDomainEvent({
      type: 'assignment.reported',
      ticketId: 'missing-ticket',
      assignmentId: 'a1',
      state: 'failed',
      at: '2026-11-28T00:00:00.000Z',
    }, store)?.text).toContain('missing-ticket')
    expect(noticeFromDomainEvent({
      type: 'ticket.created',
      ticketId: 't1',
      slug: 's1',
      at: '2026-11-28T00:00:00.000Z',
    }, store)).toBeUndefined()

    // Trace by ticketId and decisionId with outbox + effects
    store.triggers.save(makeTrigger({ id: 'tr-edge', at: '2026-11-28T10:00:00.000Z' }))
    store.triggers.saveDisposition('tr-edge', {
      evalId: 'ev-edge',
      decisionId: 'dec-edge',
      at: '2026-11-28T10:00:01.000Z',
    })
    store.decisions.save({
      id: 'dec-edge',
      evalId: 'ev-edge',
      threadKey: threadKey({ source: 'feishu', id: 'oc_chat_1' }),
      kind: 'accept',
      matchedRules: [],
      reasons: [],
      ticketId: 'tkt-edge',
      at: '2026-11-28T10:00:02.000Z',
    })
    store.tickets.save({
      ...baseTicket,
      id: 'tkt-edge',
      origin: { triggerId: 'tr-edge', triggerIds: ['tr-edge'] },
    })
    expect(queryTraceOnDatabase(store.db, { id: 'tkt-edge' })).toHaveLength(1)
    expect(queryTraceOnDatabase(store.db, { id: 'dec-edge' })).toHaveLength(1)
    expect(store.query.tickets({ ended: false }).total).toBe(1)
    expect(store.query.triggers({ source: 'feishu' }).total).toBe(1)
    expect(store.query.decisions({ threadKey: threadKey({ source: 'feishu', id: 'oc_chat_1' }) }).total).toBe(1)
    expect(store.query.threads().total).toBe(0)

    // 5. Daemon & Supervisor edge cases: configure policy, hookEvent, pluginPanels, concurrent runPass, failed start cleanup
    const daemonHome = makeTemporaryDirectory('famlr-daemon-edge-')
    const daemon = new FamlrDaemon({
      famlrHome: daemonHome,
      host: new SimpleTerminalHost(),
      detectInstalledDrivers: () => new Set(['claude']),
      evalWindowMs: 15,
      passIntervalMs: 100,
    })
    runningDaemons.push(daemon)
    await daemon.start()

    const client = new BusClient(daemon.socketPath)
    await client.rpc({ method: 'configure', target: 'policy', policy: { acceptMode: 'auto' } })
    expect(await client.rpc({ method: 'hookEvent', event: { type: 'Stop', agentName: 'famlr-main' } })).toEqual({ ok: true, handled: true })
    const panelsResult = await client.rpc<{ panels: unknown[] }>({ method: 'query', target: 'pluginPanels' })
    expect(panelsResult.panels.length).toBeGreaterThan(0)
    await Promise.all([daemon.runPass(), daemon.runPass()])
    await daemon.stop()

    // Failed start cleanup when dbPath points to a directory
    const badDaemonHome = makeTemporaryDirectory('famlr-daemon-bad-')
    fs.mkdirSync(path.join(badDaemonHome, 'state.db'), { recursive: true })
    const badDaemon = new FamlrDaemon({
      famlrHome: badDaemonHome,
      host: new SimpleTerminalHost(),
    })
    await expect(badDaemon.start()).rejects.toThrow()
    expect(fs.existsSync(badDaemon.lockPath)).toBe(false)
  })
})
