import type { SessionManager } from '../agent/session/index.ts'
import type { TerminalHost } from '../agent/terminal-host.ts'
import type { FamlrConfig } from '../config/index.ts'
import type { ChannelReference, DomainEvent, Engine, Goal, PolicyView } from '../core/index.ts'
import type { PluginRegistry } from '../plugins/index.ts'
import type { DurableOutbox, PolicyConfig, SourceRecord, SqliteStore } from '../store/index.ts'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { asDriverKind, resolveExecutorModel } from '../agent/driver.ts'
import { HerdrHost, TmuxHost } from '../agent/terminal-host.ts'
import { buildPolicyView, Engine as EngineImpl, logStderr } from '../core/index.ts'
import { TerminalHostKind } from '../shared/constants.ts'
import { isProcessAlive } from '../shared/runtime.ts'
import { cascadeDisableGoalSources, EffectsQueue, PolicyConfigSchema } from '../store/index.ts'
import { noticeFromDomainEvent } from './notices.ts'

export function ensureGoalWikiFile(wikiDirectory: string | undefined, goal: Goal): void {
  if (wikiDirectory === undefined || wikiDirectory === '') {
    return
  }
  const targetPath = path.join(wikiDirectory, goal.wikiPath)
  if (fs.existsSync(targetPath)) {
    return
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  const content = [
    `# ${goal.title}`,
    '',
    `- Goal ID: ${goal.id}`,
    `- Status: ${goal.status}`,
    `- Created: ${goal.createdAt}`,
    '',
    '## Objective',
    '',
    '## Acceptance / Stop Conditions',
    '',
    '## Progress Log',
    '',
  ].join('\n')
  fs.writeFileSync(targetPath, content, 'utf8')
}

function removeStaleLockFile(lockPath: string): void {
  let existingPid = NaN
  try {
    existingPid = Number(fs.readFileSync(lockPath, 'utf8').trim())
  }
  catch {
    // treat unreadable lock as stale
  }
  if (isProcessAlive(existingPid)) {
    throw new Error(`FamlrDaemon is already running (pid=${existingPid})`)
  }
  try {
    fs.unlinkSync(lockPath)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }
}

export function acquireLockFile(lockPath: string): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      try {
        fs.writeFileSync(fd, `${process.pid}\n`, 'utf8')
      }
      finally {
        fs.closeSync(fd)
      }
      return
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
      removeStaleLockFile(lockPath)
    }
  }
  throw new Error(`Failed to acquire lockfile: ${lockPath}`)
}

export function releaseLockFile(lockPath: string): void {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim()
    if (Number(raw) === process.pid) {
      fs.unlinkSync(lockPath)
    }
  }
  catch {
    // ignore if already removed
  }
}

export async function ignoreErrors(promise?: Promise<unknown>): Promise<void> {
  if (!promise) {
    return
  }
  try {
    await promise
  }
  catch {
    // ignore cleanup errors
  }
}

export function resolveDefaultBinaries(): { famlrBin?: string, mcpCommand?: string, mcpArgs?: string[] } {
  const entry = process.argv[1]
  if (!entry || !fs.existsSync(entry)) {
    return {}
  }
  const realEntry = fs.realpathSync(entry)
  if (!realEntry.endsWith('.js')) {
    return {}
  }
  const mcpBin = path.resolve(path.dirname(realEntry), '../mcp/bin.js')
  return {
    famlrBin: realEntry,
    ...(fs.existsSync(mcpBin) && { mcpCommand: process.execPath, mcpArgs: [mcpBin] }),
  }
}

export function findEarliestEvalDeadlineMs(store: SqliteStore): number {
  let earliestMs = Infinity
  for (const thread of store.threads.list()) {
    const evaluating = thread.evaluating
    if (evaluating !== undefined && (evaluating.finishedAt === undefined || evaluating.finishedAt === '')) {
      const deadlineMs = Date.parse(evaluating.deadlineAt)
      if (Number.isFinite(deadlineMs) && deadlineMs < earliestMs) {
        earliestMs = deadlineMs
      }
    }
  }
  return earliestMs
}

const EVENT_EVAL_STARTED = 'eval.started'
const EVENT_EVAL_DECIDED = 'eval.decided'
const EVENT_GOAL_AUTO_PAUSED = 'goal.auto_paused'
const EVENT_TICKET_STALLED = 'ticket.stalled'
const EFFECT_MAIN_NOTICE = 'main.notice'

export function logDomainEvent(event: DomainEvent, getPolicy: () => PolicyConfig): void {
  if (event.type === EVENT_EVAL_STARTED) {
    logStderr('daemon', EVENT_EVAL_STARTED, {
      evalId: event.evalId,
      threadKey: event.threadKey,
      triggers: event.triggerIds.length,
    })
    return
  }
  if (event.type === EVENT_EVAL_DECIDED) {
    logStderr('daemon', EVENT_EVAL_DECIDED, {
      evalId: event.evalId,
      decisionId: event.decisionId,
      kind: event.kind,
      ticketId: event.ticketId,
    })
    return
  }
  if (event.type === 'ticket.created') {
    const policy = getPolicy()
    const driverName = asDriverKind(event.driver ?? policy.defaultExecutorDriver) ?? 'claude'
    const resolvedModel = resolveExecutorModel(policy, driverName, event.model)
    logStderr('daemon', 'ticket.start', {
      ticketId: event.ticketId,
      slug: event.slug,
      driver: driverName,
      ...(resolvedModel !== undefined && { model: resolvedModel }),
    })
    return
  }
  if (event.type === 'ticket.ended') {
    logStderr('daemon', 'ticket.close', {
      ticketId: event.ticketId,
      reason: event.reason,
    })
    return
  }
  if (event.type === EVENT_TICKET_STALLED) {
    logStderr('daemon', EVENT_TICKET_STALLED, {
      ticketId: event.ticketId,
      nudges: event.nudges,
    })
    return
  }
  if (event.type === EVENT_GOAL_AUTO_PAUSED) {
    logStderr('daemon', EVENT_GOAL_AUTO_PAUSED, {
      goalId: event.goalId,
      slug: event.slug,
      consecutiveFailures: event.consecutiveFailures,
      ticketId: event.ticketId,
    })
  }
}

export interface CreateDaemonEngineOptions {
  store: SqliteStore
  outbox: DurableOutbox
  effects: EffectsQueue
  sessionManager: SessionManager
  evalWindowMs?: number
  getPolicy: () => PolicyConfig
  getPolicyView: () => PolicyView
  scheduleImmediatePass: () => void
  onDomainEvent?: (event: DomainEvent) => void
}

export function createDaemonEngine(arguments_: CreateDaemonEngineOptions): Engine {
  const { store, outbox, effects, sessionManager, getPolicy, getPolicyView } = arguments_
  return new EngineImpl({
    repo: store,
    policy: {
      isPaused: () => getPolicyView().isPaused(),
      policyRevision: () => getPolicyView().policyRevision(),
      isOwner: actor => getPolicyView().isOwner(actor),
      canControlTicket: (actor, ticket) => getPolicyView().canControlTicket(actor, ticket),
      resolveScope: (source, meta) => getPolicyView().resolveScope(source, meta),
      gate: (trigger, context) => getPolicyView().gate(trigger, context),
      admitsInferred: rules => getPolicyView().admitsInferred(rules),
      revalidate: (mandate, fallbackActor) => getPolicyView().revalidate(mandate, fallbackActor),
      sourceMode: source => getPolicyView().sourceMode(source),
      maxConcurrentExecutors: () => getPolicyView().maxConcurrentExecutors(),
      stallWatchdog: () => ({ maxNudges: getPolicy().maxStallNudges, nudgeDelayMs: getPolicy().stallNudgeDelayMs }),
    },
    assessor: sessionManager,
    executor: sessionManager,
    outbox,
    config: {
      evalWindowMs: arguments_.evalWindowMs ?? 50,
      evalTimeoutMs: () => getPolicy().evalTimeoutMs,
    },
    events: (event) => {
      logDomainEvent(event, getPolicy)
      if (event.type === EVENT_GOAL_AUTO_PAUSED) {
        cascadeDisableGoalSources(store, event.goalId, 'daemon:goal:auto_pause')
      }
      const notice = noticeFromDomainEvent(event, store)
      if (notice) {
        effects.enqueue(EFFECT_MAIN_NOTICE, notice.key, {
          text: notice.text,
          ...(notice.fallback && { fallback: notice.fallback }),
        })
      }
      store.afterCommit(() => arguments_.scheduleImmediatePass())
      arguments_.onDomainEvent?.(event)
    },
  })
}

export function createEngineProxy(getEngine: () => Engine): ConstructorParameters<typeof SessionManager>[0]['engine'] {
  return {
    candidate: (triggerId: string) => getEngine().candidate(triggerId),
    candidateDelivered: (evalId: string) => getEngine().candidateDelivered(evalId),
    decideCandidate: (options: Parameters<Engine['decideCandidate']>[0]) =>
      getEngine().decideCandidate(options),
    decide: (triggerId: string, outcome: Parameters<Engine['decide']>[1]) =>
      getEngine().decide(triggerId, outcome),
    attach: (ticketId: string, triggerId: string, note?: string) =>
      getEngine().attach(ticketId, triggerId, note),
    reply: (request: Parameters<Engine['reply']>[0]) => getEngine().reply(request),
    note: (ticketId: string, text: string) => getEngine().note(ticketId, text),
    requestStatus: (ticketId: string) => getEngine().requestStatus(ticketId),
    assignmentStarted: (ticketId: string, assignmentId: string) =>
      getEngine().assignmentStarted(ticketId, assignmentId),
    inputsDelivered: (ticketId: string, assignmentId: string, inputIds: string[]) =>
      getEngine().inputsDelivered(ticketId, assignmentId, inputIds),
    inputsRead: (ticketId: string, inputIds: string[]) =>
      getEngine().inputsRead(ticketId, inputIds),
    turnEnded: (ticketId: string, assignmentId: string) =>
      getEngine().turnEnded(ticketId, assignmentId),
    deliveryFailed: (ticketId: string, assignmentId: string, error: string) =>
      getEngine().deliveryFailed(ticketId, assignmentId, error),
    report: (ticketId: string, report: Parameters<Engine['report']>[1]) =>
      getEngine().report(ticketId, report),
    ack: (ticketId: string, triggerId: string, text: string) =>
      getEngine().ack(ticketId, triggerId, text),
    followForContext: (ticketId: string, thread: Parameters<Engine['followForContext']>[1]) =>
      getEngine().followForContext(ticketId, thread),
    markUnrelated: (ticketId: string, threadKey: string, reason: string) =>
      getEngine().markUnrelated(ticketId, threadKey, reason),
    handback: (ticketId: string, triggerId: string, reason: string) =>
      getEngine().handback(ticketId, triggerId, reason),
    handbackByInput: (options: Parameters<Engine['handbackByInput']>[0]) =>
      getEngine().handbackByInput(options),
    assignmentInterrupted: (ticketId: string, assignmentId: string) =>
      getEngine().assignmentInterrupted(ticketId, assignmentId),
  }
}

export function resolveDefaultBlockedAlertChannel(
  store: SqliteStore,
  getPolicy: () => PolicyConfig,
  famlrConfig?: FamlrConfig,
): ChannelReference | undefined {
  if (famlrConfig?.alertChannel) {
    const { source, threadId, meta } = famlrConfig.alertChannel
    return {
      source,
      thread: { source, id: threadId },
      ...(meta && { meta }),
    }
  }
  const enabledWithOwner = store.sources.list().find(source =>
    source.enabled && typeof source.config?.ownerOpenId === 'string' && source.config.ownerOpenId !== '',
  )
  const fallbackSource = enabledWithOwner ?? store.sources.list().find(source => source.enabled && source.id === 'feishu')
  if (!fallbackSource) {
    return undefined
  }
  const configOwner = typeof fallbackSource.config?.ownerOpenId === 'string' ? fallbackSource.config.ownerOpenId : ''
  const ownerOpenId = configOwner === '' ? getPolicy().ownerOpenId : configOwner
  if (ownerOpenId === '') {
    return undefined
  }
  return {
    source: fallbackSource.id,
    thread: { source: fallbackSource.id, id: ownerOpenId },
    meta: { ownerOpenId },
  }
}

export function runCrashRecoverySweep(store: SqliteStore): void {
  store.recoverInflight()
}

export interface CreateTerminalHostOptions {
  famlrHome: string
  config?: FamlrConfig
  registry?: PluginRegistry
  herdrSession?: string
  defaultCwd: string
}

export function createTerminalHostForConfig(options: CreateTerminalHostOptions): TerminalHost {
  const hostId = options.config?.terminalHost ?? TerminalHostKind.Herdr
  const factory = options.registry?.getTerminalHostFactory(hostId)
  if (factory && options.config) {
    return factory({ famlrHome: options.famlrHome, config: options.config, pluginConfig: {} })
  }
  if (hostId === TerminalHostKind.Tmux) {
    return new TmuxHost({ sessionName: options.herdrSession, defaultCwd: options.defaultCwd })
  }
  return new HerdrHost({ sessionName: options.herdrSession, defaultCwd: options.defaultCwd })
}

export interface BuildDaemonStatusOptions {
  famlrHome: string
  socketPath: string
  store: SqliteStore
  slots: unknown
}

export function buildDaemonStatusPayload(options: BuildDaemonStatusOptions): Record<string, unknown> {
  return {
    status: 'ok',
    pid: process.pid,
    famlrHome: options.famlrHome,
    socketPath: options.socketPath,
    policyRevision: options.store.policyVersions.revision(),
    sources: options.store.sources.list().length,
    activeTickets: options.store.query.tickets({ ended: false }).total,
    slots: options.slots,
  }
}

export function createEffectsQueue(store: SqliteStore): EffectsQueue {
  const effects = new EffectsQueue(store, {
    onDead: (event) => {
      if (event.kind !== EFFECT_MAIN_NOTICE) {
        effects.enqueue(EFFECT_MAIN_NOTICE, `dead-effect:${event.id}`, {
          text: `Effect ${event.kind} (${event.key}) permanently failed after ${event.attempts} attempts: ${event.error}`,
        })
      }
    },
  })
  return effects
}

export function createPolicyAccessors(store: SqliteStore): {
  getPolicy: () => PolicyConfig
  getPolicyView: () => ReturnType<typeof buildPolicyView>
} {
  const getPolicy = (): PolicyConfig =>
    store.policyVersions.current()?.value ?? PolicyConfigSchema.parse({})
  const getPolicyView = (): ReturnType<typeof buildPolicyView> =>
    buildPolicyView(
      getPolicy(),
      new Map<string, SourceRecord>(store.sources.list().map(s => [s.id, s])),
      store.policyVersions.revision(),
    )
  return { getPolicy, getPolicyView }
}

export interface ResolveSessionManagerPathsOptions {
  famlrHome: string
  socketPath: string
  wikiDir?: string
  defaultCwd?: string
  mcpCommand?: string
  mcpArgs?: string[]
  famlrBin?: string
}

export interface ResolvedSessionManagerPaths {
  wikiDir: string
  famlrHome: string
  runtimeDir: string
  socketPath: string
  defaultCwd: string
  mcpCommand?: string
  mcpArgs?: string[]
  famlrBin?: string
}

export function resolveSessionManagerPathsAndBins(
  options: ResolveSessionManagerPathsOptions,
): ResolvedSessionManagerPaths {
  const defaults = resolveDefaultBinaries()
  return {
    wikiDir: options.wikiDir ?? path.join(options.famlrHome, 'wiki'),
    famlrHome: options.famlrHome,
    runtimeDir: path.join(options.famlrHome, 'runtime'),
    socketPath: options.socketPath,
    defaultCwd: options.defaultCwd ?? options.famlrHome,
    mcpCommand: options.mcpCommand ?? defaults.mcpCommand,
    mcpArgs: options.mcpArgs ?? defaults.mcpArgs,
    famlrBin: options.famlrBin ?? defaults.famlrBin,
  }
}
