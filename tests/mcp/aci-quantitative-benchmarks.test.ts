import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  PaneInfo,
  PaneMetadata,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import type { Ticket } from '../../src/core/index.ts'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  composeExecutorPrompt,
  composeMainPrompt,
  formatWorkerEnvelope,
} from '../../src/agent/prompt-composer.ts'
import { BusClient } from '../../src/bus/client.ts'
import { initFamlrHome } from '../../src/cli/init.ts'
import { latestAssignment } from '../../src/core/index.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import { resolveMcpConnectionOptions } from '../../src/mcp/config.ts'
import { McpServer } from '../../src/mcp/server.ts'
import { createMcpTools, toMcpInputSchema } from '../../src/mcp/tools.ts'
import { BuiltinSourceId, DriverKindValue, SourceMode } from '../../src/shared/constants.ts'
import { registerFeishuSourceAdapter } from '../../src/sources/feishu-policy.ts'
import { openSqliteStore, PolicyConfigSchema } from '../../src/store/index.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

interface RecordedSubmission {
  agentName: string
  text: string
}

class BenchmarkTerminalHost implements TerminalHost {
  private sequence = 0
  readonly panes = new Map<string, PaneInfo>()
  readonly submissions: RecordedSubmission[] = []

  async ensureSession(): Promise<void> {}

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    const existing = this.panes.get(spec.agentName)
    if (existing && existing.state !== 'missing') {
      return existing
    }
    this.sequence += 1
    const pane: PaneInfo = {
      paneId: `w1:p${this.sequence}`,
      agentName: spec.agentName,
      state: 'idle',
      cwd: spec.cwd,
      kind: spec.kind,
      sessionId: `sess-${spec.agentName}-${this.sequence}`,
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
    const pane = this.panes.get(agentName)
    if (!pane) {
      throw new Error(`Missing pane for ${agentName}`)
    }
    this.submissions.push({ agentName, text })
    pane.state = 'working'
  }

  async sendKeys(): Promise<void> {}
  async readOutput(): Promise<string> {
    return ''
  }

  async reportMetadata(_paneId: string, _meta: PaneMetadata): Promise<void> {}

  async closePane(paneId: string): Promise<void> {
    for (const [name, pane] of this.panes) {
      if (pane.paneId === paneId) {
        this.panes.delete(name)
      }
    }
  }

  attachCommand(agentName: string): string[] {
    return ['herdr', 'pane', 'attach', agentName]
  }
}

const temporaryDirectories: string[] = []
const activeDaemons: FamlrDaemon[] = []

function makeTemporaryHome(prefix: string): string {
  const directory = createShortTestTemporaryDirectory(prefix)
  temporaryDirectories.push(directory)
  return directory
}

async function waitForCondition(isReady: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isReady()) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for benchmark condition`)
}

async function startBenchmarkDaemon(prefix: string): Promise<{
  famlrHome: string
  host: BenchmarkTerminalHost
  daemon: FamlrDaemon
  client: BusClient
}> {
  const famlrHome = makeTemporaryHome(prefix)
  const host = new BenchmarkTerminalHost()
  const daemon = new FamlrDaemon({
    famlrHome,
    host,
    evalWindowMs: 10,
    passIntervalMs: 5000,
  })
  await daemon.start()
  activeDaemons.push(daemon)

  daemon.store.policyVersions.save(
    PolicyConfigSchema.parse({ ownerOpenId: 'ou_bench_owner', sourceCrudApproval: 'auto' }),
    'benchmark-seed',
  )
  daemon.store.sources.save({
    id: BuiltinSourceId.Feishu,
    title: 'Feishu',
    kind: 'daemon',
    command: '',
    schedule: '',
    mode: SourceMode.Auto,
    config: { ownerOpenId: 'ou_bench_owner', directMessages: true },
    enabled: true,
  })
  const client = new BusClient(daemon.socketPath, { famlrHome, clientOrigin: 'mcp' })
  return { famlrHome, host, daemon, client }
}

function isDiscriminatedBranchObject(branch: unknown): boolean {
  if (typeof branch !== 'object' || branch === null || Array.isArray(branch)) {
    return false
  }
  const record = branch as Record<string, unknown>
  if (record.type !== 'object') {
    return false
  }
  const properties = (record.properties ?? {}) as Record<string, Record<string, unknown>>
  const required = new Set(Array.isArray(record.required) ? (record.required as string[]) : [])
  return Object.entries(properties).some(
    ([key, property]) => required.has(key) && Array.isArray(property.enum) && property.enum.length === 1,
  )
}

const TOP_LEVEL_SELECTOR_KEYS = new Set(['action', 'outcome', 'mode', 'target'])

function isValidTopLevelOneOf(schema: Record<string, unknown>): boolean {
  if (!Array.isArray(schema.oneOf) || schema.oneOf.length < 2) {
    return false
  }
  if (schema.type !== 'object' || schema.properties !== undefined) {
    return false
  }
  return schema.oneOf.every(item => isDiscriminatedBranchObject(item))
}

function isValidNestedDecisionProperty(decisionProperty: Record<string, unknown> | undefined): boolean {
  if (!decisionProperty) {
    return true
  }
  if (decisionProperty.type !== 'object' || !Array.isArray(decisionProperty.oneOf)) {
    return false
  }
  return decisionProperty.oneOf.every(item => isDiscriminatedBranchObject(item))
}

function hasMultiplexedTopLevelOptionalParameters(schema: Record<string, unknown>): boolean {
  if (Array.isArray(schema.oneOf)) {
    return !isValidTopLevelOneOf(schema)
  }
  if (schema.type !== 'object') {
    return true
  }
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : [])
  const keys = Object.keys(properties)
  const hasOptional = keys.some(key => !required.has(key))
  const hasFlatSelector = keys.some(key => TOP_LEVEL_SELECTOR_KEYS.has(key))
  if (hasFlatSelector && hasOptional) {
    return true
  }
  return !isValidNestedDecisionProperty(properties.decision)
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const daemon = activeDaemons.pop()
    await daemon?.stop()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('blueprint §4.3 quantitative ACI & state-machine benchmarks', () => {
  it('§4.3.1 single-step engine_auto ticket closes in strictly 2 wake effects with 1 result outbox row', async () => {
    const { host, daemon, client } = await startBenchmarkDaemon('famlr-bench-turns-')
    const mainTools = new Map(createMcpTools({ client, role: 'main' }).map(tool => [tool.name, tool]))

    await client.submitTrigger({
      id: 'trig-bench-1',
      source: BuiltinSourceId.Feishu,
      threads: [{ source: BuiltinSourceId.Feishu, id: 'oc_bench:om_1' }],
      channel: {
        source: BuiltinSourceId.Feishu,
        thread: { source: BuiltinSourceId.Feishu, id: 'oc_bench:om_1' },
        replyTo: 'om_1',
      },
      actor: { source: BuiltinSourceId.Feishu, id: 'ou_bench_owner', name: 'Owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      human: true,
      text: 'Summarize repository test status',
      meta: { messageId: 'om_1' },
    })

    await waitForCondition(() => host.submissions.some(item => item.agentName === 'famlr-main'))
    const activeCandidate = daemon.engine.candidate('trig-bench-1')!
    expect(activeCandidate).toBeDefined()

    const decision = await mainTools.get('famlr_decide_candidate')!.handler({
      evalId: activeCandidate.evalId,
      triggerId: 'trig-bench-1',
      decision: {
        kind: 'accept',
        title: 'Summarize test status',
        scope: 'Check test status and report summary',
      },
    }) as { ticketId: string }
    const ticketId = decision.ticketId

    await waitForCondition(() => host.submissions.some(item => item.agentName === `worker-${ticketId}`))

    const executorTools = new Map(
      createMcpTools({ client, role: 'executor', ticketId }).map(tool => [tool.name, tool]),
    )
    await executorTools.get('famlr_complete')!.handler({
      outcome: 'ready',
      summary: 'All suites green with zero regressions.',
    })

    // Allow any asynchronous effects pass to settle
    await daemon.runPass()
    await new Promise(resolve => setTimeout(resolve, 50))

    const effectCounts = daemon.store.db
      .prepare('SELECT kind, COUNT(*) AS count FROM effects GROUP BY kind')
      .all() as Array<{ kind: string, count: number }>
    const byKind = new Map(effectCounts.map(row => [row.kind, Number(row.count)]))

    const assessorDeliverCount = byKind.get('assessor.deliver') ?? 0
    const executorStartCount = byKind.get('executor.start') ?? 0
    const mainNoticeCount = byKind.get('main.notice') ?? 0

    expect(assessorDeliverCount).toBe(1)
    expect(executorStartCount).toBe(1)
    expect(mainNoticeCount).toBe(0)
    expect(assessorDeliverCount + executorStartCount + mainNoticeCount).toBe(2)

    const resultRows = daemon.store.db
      .prepare('SELECT id, kind, assignment_id FROM outbox WHERE kind = \'result\'')
      .all() as Array<{ id: string, kind: string, assignment_id: string | null }>
    expect(resultRows).toHaveLength(1)
    expect(resultRows[0]?.assignment_id).toBeTruthy()
  })

  it('§4.3.2 enforces 0% duplicate result rate across progress(notifyUser:true) + complete(ready) + main reply(result)', async () => {
    const { host, daemon, client } = await startBenchmarkDaemon('famlr-bench-dedup-')
    const mainTools = new Map(createMcpTools({ client, role: 'main' }).map(tool => [tool.name, tool]))

    await client.submitTrigger({
      id: 'trig-bench-2',
      source: BuiltinSourceId.Feishu,
      threads: [{ source: BuiltinSourceId.Feishu, id: 'oc_bench:om_2' }],
      channel: {
        source: BuiltinSourceId.Feishu,
        thread: { source: BuiltinSourceId.Feishu, id: 'oc_bench:om_2' },
        replyTo: 'om_2',
      },
      actor: { source: BuiltinSourceId.Feishu, id: 'ou_bench_owner', name: 'Owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      human: true,
      text: 'Run multi-step build',
      meta: { messageId: 'om_2' },
    })

    await waitForCondition(() => host.submissions.some(item => item.agentName === 'famlr-main'))
    const candidate = daemon.engine.candidate('trig-bench-2')!
    const decision = await mainTools.get('famlr_decide_candidate')!.handler({
      evalId: candidate.evalId,
      triggerId: 'trig-bench-2',
      decision: { kind: 'accept', title: 'Multi-step build', scope: 'Run build and report' },
    }) as { ticketId: string }
    const ticketId = decision.ticketId

    await waitForCondition(() => host.submissions.some(item => item.agentName === `worker-${ticketId}`))
    const executorTools = new Map(
      createMcpTools({ client, role: 'executor', ticketId }).map(tool => [tool.name, tool]),
    )

    await executorTools.get('famlr_progress')!.handler({
      mode: 'milestone',
      notifyUser: true,
      summary: 'step 1',
    })
    await executorTools.get('famlr_complete')!.handler({
      outcome: 'ready',
      summary: 'final',
    })

    const duplicateReply = await mainTools.get('famlr_reply')!.handler({
      ticketId,
      purpose: 'result',
      text: 'dup',
    }) as { status: string }
    expect(duplicateReply.status).toBe('already_delivered')

    const resultRows = daemon.store.db
      .prepare('SELECT id, payload FROM outbox WHERE ticket_id = ? AND kind = \'result\'')
      .all(ticketId) as Array<{ id: string, payload: string }>
    expect(resultRows).toHaveLength(1)
    expect(JSON.parse(resultRows[0].payload)).toMatchObject({ text: 'final' })
  })

  it('§4.3.3 achieves 0% 404 rate when extracting [inp_...] from formatWorkerEnvelope into famlr_handback', async () => {
    const { host, daemon, client } = await startBenchmarkDaemon('famlr-bench-handback-')
    const mainTools = new Map(createMcpTools({ client, role: 'main' }).map(tool => [tool.name, tool]))

    await client.submitTrigger({
      id: 'trig-bench-3a',
      source: BuiltinSourceId.Feishu,
      threads: [{ source: BuiltinSourceId.Feishu, id: 'oc_bench:om_3' }],
      channel: {
        source: BuiltinSourceId.Feishu,
        thread: { source: BuiltinSourceId.Feishu, id: 'oc_bench:om_3' },
        replyTo: 'om_3',
      },
      actor: { source: BuiltinSourceId.Feishu, id: 'ou_bench_owner', name: 'Owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      human: true,
      text: 'Fix parser bug',
      meta: { messageId: 'om_3' },
    })

    await waitForCondition(() => host.submissions.some(item => item.agentName === 'famlr-main'))
    const candidate = daemon.engine.candidate('trig-bench-3a')!
    const decision = await mainTools.get('famlr_decide_candidate')!.handler({
      evalId: candidate.evalId,
      triggerId: 'trig-bench-3a',
      decision: { kind: 'accept', title: 'Fix parser bug', scope: 'Parser module only' },
    }) as { ticketId: string }
    const ticketId = decision.ticketId

    await waitForCondition(() => host.submissions.some(item => item.agentName === `worker-${ticketId}`))

    // Inject an unrelated follow-up message in the same thread
    await client.submitTrigger({
      id: 'trig-bench-3b',
      source: BuiltinSourceId.Feishu,
      threads: [{ source: BuiltinSourceId.Feishu, id: 'oc_bench:om_3' }],
      channel: {
        source: BuiltinSourceId.Feishu,
        thread: { source: BuiltinSourceId.Feishu, id: 'oc_bench:om_3' },
        replyTo: 'om_4',
      },
      actor: { source: BuiltinSourceId.Feishu, id: 'ou_bench_owner', name: 'Owner' },
      isOwner: true,
      strength: 'explicit',
      human: true,
      text: 'Book flight to Tokyo next week',
      meta: { messageId: 'om_4' },
    })

    const ticket = daemon.store.tickets.get(ticketId)!
    const assignment = latestAssignment(ticket)!
    const followupInputs = ticket.inputs.filter(item => item.triggerId === 'trig-bench-3b')
    const envelope = formatWorkerEnvelope(ticket, assignment, followupInputs)
    const inputLine = envelope.split('\n').map(line => line.trim()).find(line => line.startsWith('- ['))
    const match = /^- \[(?<inputId>(?:input|inp)_[\w-]+)\] kind=/.exec(inputLine ?? '')
    expect(match?.groups?.inputId).toBeTruthy()

    const executorTools = new Map(
      createMcpTools({ client, role: 'executor', ticketId }).map(tool => [tool.name, tool]),
    )
    const handbackOutcome = await executorTools.get('famlr_handback')!.handler({
      inputId: match!.groups!.inputId,
      reason: 'Travel request is unrelated to parser bug scope',
    }) as { handedBack: boolean, triggerId: string }

    expect(handbackOutcome).toEqual({
      handedBack: true,
      triggerId: 'trig-bench-3b',
    })
    expect(daemon.engine.candidate('trig-bench-3b')).toBeDefined()
  })

  it('§4.3.4 keeps assembled base prompts strictly below byte budgets (< 5200 B main, < 3200 B executor)', async () => {
    registerFeishuSourceAdapter()
    const famlrHome = makeTemporaryHome('famlr-bench-prompt-')
    const initResult = await initFamlrHome(famlrHome, {
      ownerOpenId: 'ou_prompt_owner',
      enableFeishu: true,
      probeBins: false,
    })

    const store = openSqliteStore(initResult.dbPath)
    let mainBytes = 0
    let executorBytes = 0
    try {
      const policy = PolicyConfigSchema.parse({
        ownerOpenId: 'ou_prompt_owner',
        rules: [
          {
            id: 'urgent-prod-alert',
            name: 'Urgent Production Alert',
            enabled: true,
            action: 'auto',
            match: { textRegex: 'URGENT|SEV1' },
          },
        ],
      })
      const feishuSource = store.sources.get(BuiltinSourceId.Feishu)!
      store.sources.save({
        ...feishuSource,
        enabled: true,
        config: {
          ...feishuSource.config,
          ownerOpenId: 'ou_prompt_owner',
          directMessages: true,
          chats: {
            oc_eng_team: { name: 'Engineering Core', mode: 'mention_only' },
          },
        },
      })
      const sources = store.sources.list()
      const installedDrivers = new Set([
        DriverKindValue.Claude,
        DriverKindValue.Codex,
        DriverKindValue.Agy,
      ])

      const mainPrompt = composeMainPrompt(initResult.wikiDir, policy, {
        famlrHome,
        sources,
        installedDrivers,
      })
      const sampleTicket: Ticket = {
        id: 'ticket_bench_prompt',
        slug: 'fix-aci-schema',
        title: 'Fix ACI schema serialization',
        scope: 'Ensure Draft-07 JSON Schema preserves empty default literals',
        repo: 'famlr',
        origin: { triggerId: 'trg_1', triggerIds: ['trg_1'] },
        channels: [],
        inputs: [],
        undelivered: [],
        assignments: [],
        createdAt: '2026-12-03T00:00:00.000Z',
        updatedAt: '2026-12-03T00:00:00.000Z',
      }
      const executorPrompt = composeExecutorPrompt(initResult.wikiDir, sampleTicket, policy, {
        famlrHome,
        sources,
      })

      mainBytes = Buffer.byteLength(mainPrompt, 'utf8')
      executorBytes = Buffer.byteLength(executorPrompt, 'utf8')
    }
    finally {
      store.close()
    }

    expect(mainBytes).toBeGreaterThan(500)
    expect(mainBytes).toBeLessThan(5200)
    expect(executorBytes).toBeGreaterThan(400)
    expect(executorBytes).toBeLessThan(3200)
  })

  it('§4.3.5 guarantees zero corrupted Arbitrary JSON defaults and zero top-level multiplexed optional parameter bags', () => {
    const dummyClient = {
      rpc: async <T>(_request: unknown): Promise<T> => ({}) as T,
    }
    for (const role of ['main', 'executor', 'cli'] as const) {
      const tools = createMcpTools({ client: dummyClient, role })
      for (const tool of tools) {
        const serialized = JSON.stringify(tool.inputSchema)
        expect(serialized).not.toContain('"default":{"description":"Arbitrary JSON value"}')
      }
      const multiplexedCount = tools.filter(tool => hasMultiplexedTopLevelOptionalParameters(tool.inputSchema)).length
      expect(multiplexedCount).toBe(0)
    }

    // Direct schema-utilities edge branches: exclusiveMinimum, empty default {}, typed additionalProperties, unknown, and xor union
    const emptyDefaultField = z.record(z.string(), z.unknown()).default({})
    const numericMapField = z.record(z.string(), z.number())
    const looseRecordField = z.looseObject({ tag: z.string() })
    const positiveCountField = z.number().gt(0)
    const sampleZodObject = z.object({
      positiveCount: positiveCountField,
      arbitraryPayload: z.unknown(),
      emptyDefaultMap: emptyDefaultField,
      numericMap: numericMapField,
      looseRecord: looseRecordField,
    })
    const utilitySchema = toMcpInputSchema(sampleZodObject)
    const properties = utilitySchema.properties as Record<string, Record<string, unknown>>
    expect(properties.positiveCount.minimum).toBe(1)
    expect(properties.arbitraryPayload).toEqual({ description: 'Arbitrary JSON value' })
    expect(properties.emptyDefaultMap.default).toEqual({})
    expect(properties.numericMap.additionalProperties).toEqual({ type: 'number' })
    expect(properties.looseRecord.additionalProperties).toBe(true)

    const xorUnion = z.xor([z.string(), z.number()])
    const scalarXorSchema = toMcpInputSchema(xorUnion)
    expect(scalarXorSchema.type).toBe('object')
    expect(Array.isArray(scalarXorSchema.oneOf)).toBe(true)
  })

  it('covers remaining MCP tool handler variants, config flags, server non-Error formatting, and bin bootstrap', async () => {
    // 1. config.ts --role, --ticket-id=, and flag followed immediately by another --flag
    const parsedConfig = resolveMcpConnectionOptions(
      ['--role', 'executor', '--ticket-id=tkt_cfg_1', '--ready-file', '--next-flag'],
      {},
    )
    expect(parsedConfig.role).toBe('executor')
    expect(parsedConfig.ticketId).toBe('tkt_cfg_1')
    expect(parsedConfig.mcpReadyFile).toBeUndefined()

    // 2. tools.ts remaining branches (attention with/without summary + richMedia, blocked/failed/dropped, requestTicket, scopeRelation, reply attachments/card/idempotencyKey, blank role/ticketId)
    const recordedCalls: unknown[] = []
    const recordingClient = {
      rpc: async <T>(request: unknown): Promise<T> => {
        recordedCalls.push(request)
        return {
          id: 'tkt_mock_1',
          channels: [{ source: 'local', thread: { source: 'local', id: 'th_1' } }],
          ended: { reason: 'dropped', at: '2026-12-03T00:00:00.000Z' },
        } as T
      },
    }
    const cliTools = new Map(
      createMcpTools({ client: recordingClient, role: '', ticketId: '' }).map(tool => [tool.name, tool]),
    )
    expect(cliTools.size).toBe(12)

    await cliTools.get('famlr_reply')!.handler({
      purpose: 'result',
      text: 'With media',
      channel: { source: 'local', thread: { source: 'local', id: 'th_1' } },
      attachments: [{ path: 'workspace/a.png', kind: 'image', name: 'a.png' }],
      card: { title: 'Card' },
      idempotencyKey: 'idem_1',
    })

    await cliTools.get('famlr_complete')!.handler({
      outcome: 'attention',
      question: 'Approve deploy?',
      ticketId: 'tkt_mock_1',
      attachments: [{ path: 'workspace/plan.md', kind: 'file' }],
      card: { step: 1 },
      requestTicket: { title: 'Audit', scope: 'Run audit' },
    })
    await cliTools.get('famlr_complete')!.handler({
      outcome: 'attention',
      question: 'Approve with summary?',
      summary: 'Context summary',
      ticketId: 'tkt_mock_1',
    })
    for (const outcome of ['blocked', 'failed', 'dropped'] as const) {
      await cliTools.get('famlr_complete')!.handler({
        outcome,
        summary: `Outcome ${outcome}`,
        ticketId: 'tkt_mock_1',
      })
    }

    await cliTools.get('famlr_progress')!.handler({
      mode: 'milestone',
      summary: 'Requesting helper ticket',
      ticketId: 'tkt_mock_1',
      requestTicket: { title: 'Helper', scope: 'Assist' },
    })
    await cliTools.get('famlr_handback')!.handler({
      inputId: 'inp_9',
      reason: 'Unrelated noise',
      scopeRelation: 'ignore_unrelated',
      ticketId: 'tkt_mock_1',
    })
    await cliTools.get('famlr_configure')!.handler({
      action: 'upsertSource',
      source: { id: 'src_min', kind: 'interval' },
    })
    expect(recordedCalls.length).toBeGreaterThanOrEqual(8)

    // 3. server.ts internal error (-32603) branch in toRpcError
    const { PassThrough } = await import('node:stream')
    const internalInput = new PassThrough()
    const internalOutput = new PassThrough()
    let internalRawOut = ''
    internalOutput.on('data', (chunk: Buffer) => {
      internalRawOut += chunk.toString('utf8')
    })
    const faultyTool = {
      name: 'faulty_meta_tool',
      get description(): string {
        throw new Error('descriptor-failure')
      },
      schema: z.object({}),
      inputSchema: { type: 'object' },
      handler: async () => ({}),
    }
    const internalErrorServer = new McpServer({
      tools: [faultyTool],
      input: internalInput,
      output: internalOutput,
      logError: () => {},
    })
    internalErrorServer.start()
    internalInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' })}\n`)
    await new Promise(resolve => setTimeout(resolve, 25))
    internalErrorServer.close()
    expect(internalRawOut).toContain('-32603')

    // 4. bin.ts in-process bootstrap coverage with immediate stdin listener cleanup
    const readyFile = path.join(makeTemporaryHome('famlr-bin-cov-'), 'ready.json')
    const previousArgv = [...process.argv]
    const beforeDataListeners = new Set(process.stdin.listeners('data'))
    const beforeEndListeners = new Set(process.stdin.listeners('end'))
    const beforeErrorListeners = new Set(process.stdin.listeners('error'))
    process.argv = [process.execPath, 'bin.ts', '--ready-file', readyFile, '--role', 'executor', '--ticket-id', 'tkt_bin']
    try {
      const { vi } = await import('vitest')
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
      try {
        await import('../../src/mcp/bin.ts')
        process.stdin.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
        await new Promise(resolve => setTimeout(resolve, 20))
        expect(fs.existsSync(readyFile)).toBe(true)
        process.stdin.pause()
      }
      finally {
        stdoutSpy.mockRestore()
      }
    }
    finally {
      process.argv = previousArgv
      for (const listener of process.stdin.listeners('data')) {
        if (!beforeDataListeners.has(listener)) {
          process.stdin.off('data', listener as (...arguments_: unknown[]) => void)
        }
      }
      for (const listener of process.stdin.listeners('end')) {
        if (!beforeEndListeners.has(listener)) {
          process.stdin.off('end', listener)
        }
      }
      for (const listener of process.stdin.listeners('error')) {
        if (!beforeErrorListeners.has(listener)) {
          process.stdin.off('error', listener as (...arguments_: unknown[]) => void)
        }
      }
    }
  })
})
