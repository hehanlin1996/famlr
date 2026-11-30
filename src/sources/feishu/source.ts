import type { PolicyConfig, SourceRecord } from '../../store/index.ts'
import type {
  ActiveConsumer,
  FeishuCursor,
  FeishuSourceConfig,
  FeishuSourceDaemonOptions,
  LarkRunner,
} from './types.ts'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { BusClient } from '../../bus/client.ts'
import { logStderr } from '../../core/index.ts'
import { asRecord, asString, parseJsonRecord } from '../../shared/json.ts'
import { createDefaultLarkRunner, enrichTriggerAttachments, spawnLarkConsumer } from './lark-cli.ts'
import { normalizeFeishuCardAction, normalizeFeishuMessageEvent } from './normalizer.ts'
import { FeishuOutbox } from './outbox.ts'
import { FeishuPoller } from './poller.ts'
import { FeishuSourceConfigSchema } from './types.ts'

const TRIGGER_SKIPPED_EVENT = 'trigger.skipped'
const TRIGGER_INBOUND_EVENT = 'trigger.inbound'

/**
 * Long-lived Feishu source daemon managing `lark-cli event consume` streams,
 * startup backfill, owner-only card callbacks, and threaded outbox delivery.
 */
export class FeishuSourceDaemon {
  private readonly client: BusClient
  private readonly config: FeishuSourceConfig
  private readonly famlrHome: string
  private readonly runner: LarkRunner
  private readonly outboxPollMs: number
  private readonly readyTimeoutMs: number
  private readonly onFatalError?: (error: Error) => void

  private readonly consumers: ActiveConsumer[] = []
  private readonly outbox: FeishuOutbox
  private readonly poller: FeishuPoller
  private outboxTimer?: NodeJS.Timeout
  private topicPollTimer?: NodeJS.Timeout
  private stopped = false
  private cursorChain: Promise<void> = Promise.resolve()
  private runtimeBotOpenId?: string
  private runtimeBotAppId?: string

  constructor(options: FeishuSourceDaemonOptions) {
    this.client = options.client
    this.config = options.config
    this.famlrHome = options.famlrHome ?? process.env.FAMLR_HOME ?? path.join(os.homedir(), '.famlr')
    this.runner = options.runner ?? createDefaultLarkRunner(options.config.larkCliBin, options.config.larkCliProfile)
    this.outboxPollMs = options.outboxPollMs ?? 500
    this.readyTimeoutMs = options.readyTimeoutMs ?? 15_000
    this.onFatalError = options.onFatalError

    this.outbox = new FeishuOutbox({
      client: this.client,
      runner: this.runner,
      isStopped: () => this.stopped,
      appendNotice: async (notice) => {
        try {
          await this.updateCursorSerialized(existing => ({
            ...existing,
            notices: [...(existing.notices ?? []).slice(-9), notice],
          }))
        }
        catch {
          // non-fatal notice write failure
        }
      },
    })

    this.poller = new FeishuPoller({
      client: this.client,
      runner: this.runner,
      famlrHome: this.famlrHome,
      config: this.config,
      effectiveConfig: () => this.effectiveConfig(),
      updateCursorSerialized: async updater => this.updateCursorSerialized(updater),
      reactToEligibleTriggers: (triggers, results) => this.outbox.reactToEligibleTriggers(triggers, results),
      isStopped: () => this.stopped,
    })
  }

  private effectiveConfig(): FeishuSourceConfig {
    return {
      ...this.config,
      ...(this.runtimeBotOpenId !== undefined && { botOpenId: this.runtimeBotOpenId }),
      ...(this.runtimeBotAppId !== undefined && { botAppId: this.runtimeBotAppId }),
    }
  }

  private parseBotIdentity(stdout: string): { botOpenId: string, botAppId?: string } | undefined {
    const parsed = parseJsonRecord(stdout)
    const dataRecord = asRecord(parsed?.data)
    const botRecord = asRecord(parsed?.bot) ?? asRecord(dataRecord?.bot) ?? parsed
    const botOpenId = asString(botRecord?.open_id)
    if (botOpenId === undefined) {
      return undefined
    }
    const botAppId = asString(botRecord?.app_id)
    return { botOpenId, ...(botAppId !== undefined && { botAppId }) }
  }

  private async updateCursorSerialized(
    updater: (existing: FeishuCursor) => FeishuCursor | undefined | Promise<FeishuCursor | undefined>,
  ): Promise<void> {
    const previous = this.cursorChain
    const { promise: nextChain, resolve: release } = Promise.withResolvers<void>()
    this.cursorChain = nextChain
    await previous
    try {
      const existing = ((await this.client.getCursor('feishu')) as FeishuCursor | null) ?? {}
      const next = await updater(existing)
      if (next !== undefined) {
        await this.client.setCursor('feishu', next)
      }
    }
    finally {
      release()
    }
  }

  private async fetchAndCacheBotIdentity(): Promise<void> {
    const result = await this.runner.exec(['api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot'])
    if (result.exitCode !== 0) {
      return
    }
    const identity = this.parseBotIdentity(result.stdout)
    if (!identity) {
      return
    }
    this.runtimeBotOpenId = identity.botOpenId
    this.runtimeBotAppId = identity.botAppId
    await this.updateCursorSerialized(existing => ({
      ...existing,
      ...identity,
    }))
  }

  private async detectBotIdentity(): Promise<void> {
    if (this.config.botOpenId !== undefined && this.config.botOpenId !== '') {
      return
    }
    try {
      const existing = ((await this.client.getCursor('feishu')) as FeishuCursor | null) ?? {}
      if (existing.botOpenId !== undefined && existing.botOpenId !== '') {
        this.runtimeBotOpenId = existing.botOpenId
        this.runtimeBotAppId = existing.botAppId
        return
      }
      await this.fetchAndCacheBotIdentity()
    }
    catch {
      // non-fatal bot identity probe failure
    }
  }

  private async handleMessageEvent(payload: unknown): Promise<void> {
    const normalized = normalizeFeishuMessageEvent(payload, this.effectiveConfig())
    if (!normalized) {
      logStderr('feishu', TRIGGER_SKIPPED_EVENT, { kind: 'message', reason: 'ignored_or_unaddressed' })
      return
    }
    const trigger = await enrichTriggerAttachments(this.runner, this.famlrHome, normalized)
    const result = await this.client.submitTrigger(trigger)
    logStderr('feishu', TRIGGER_INBOUND_EVENT, {
      kind: 'message',
      triggerId: result.id,
      status: result.status,
      messageId: asString(trigger.meta.messageId),
    })
    if (trigger.human !== false && trigger.meta.cardAction === undefined) {
      void this.outbox.maybeReactInbound(asString(trigger.meta.messageId), result.shouldReact)
    }
  }

  private async handleCardActionEvent(payload: unknown): Promise<void> {
    const action = normalizeFeishuCardAction(payload, this.effectiveConfig())
    if (!action) {
      logStderr('feishu', TRIGGER_SKIPPED_EVENT, { kind: 'card_action', reason: 'ignored_or_invalid' })
      return
    }

    if (action.kind === 'stop_ticket') {
      await this.client.rpc({
        method: 'policyAction',
        action: 'stopTicket',
        ticketId: action.ticketId,
        actor: action.actor,
        reason: 'Stopped via Feishu card action',
      })
      return
    }

    if (action.kind === 'retry_ticket') {
      await this.client.rpc({
        method: 'policyAction',
        action: 'retryTicket',
        ticketId: action.ticketId,
        actor: action.actor,
      })
      return
    }

    const result = await this.client.submitTrigger(action.trigger)
    logStderr('feishu', TRIGGER_INBOUND_EVENT, {
      kind: 'card_action',
      triggerId: result.id,
      status: result.status,
    })
  }

  private scheduleTopicPoll(): void {
    if (this.stopped || this.config.topicPollIntervalMs <= 0) {
      return
    }
    this.topicPollTimer = setTimeout(() => {
      void this.pollSubscribedTopicsOnce().finally(() => {
        this.scheduleTopicPoll()
      })
    }, this.config.topicPollIntervalMs)
  }

  private scheduleOutboxPoll(): void {
    if (this.stopped) {
      return
    }
    this.outboxTimer = setTimeout(() => {
      void this.drainOutboxOnce().finally(() => {
        this.scheduleOutboxPoll()
      })
    }, this.outboxPollMs)
  }

  async start(): Promise<void> {
    this.stopped = false
    logStderr('feishu', 'daemon.start', {
      outboxPollMs: this.outboxPollMs,
      topicPollIntervalMs: this.config.topicPollIntervalMs,
    })
    await this.detectBotIdentity()

    const onUnexpectedExit = (fatal: Error): void => {
      void this.stop().finally(() => this.onFatalError?.(fatal))
    }

    try {
      const messageConsumer = await spawnLarkConsumer({
        runner: this.runner,
        eventKey: 'im.message.receive_v1',
        readyTimeoutMs: this.readyTimeoutMs,
        isStopped: () => this.stopped,
        onEvent: async payload => this.handleMessageEvent(payload),
        onUnexpectedExit,
      })
      this.consumers.push(messageConsumer)

      const cardConsumer = await spawnLarkConsumer({
        runner: this.runner,
        eventKey: 'card.action.trigger',
        readyTimeoutMs: this.readyTimeoutMs,
        isStopped: () => this.stopped,
        onEvent: async payload => this.handleCardActionEvent(payload),
        onUnexpectedExit,
      })
      this.consumers.push(cardConsumer)
      logStderr('feishu', 'ws.ready', {
        consumers: this.consumers.map(c => c.eventKey).join(','),
      })
    }
    catch (error) {
      await this.stop()
      throw error
    }

    this.scheduleOutboxPoll()
    this.scheduleTopicPoll()
    logStderr('feishu', 'pollers.started', {
      outboxPollMs: this.outboxPollMs,
      topicPollIntervalMs: this.config.topicPollIntervalMs,
    })

    void this.poller.runStartupBackfill().catch((error) => {
      logStderr('feishu', 'backfill.failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  async stop(): Promise<void> {
    this.stopped = true
    logStderr('feishu', 'daemon.stop')
    if (this.outboxTimer) {
      clearTimeout(this.outboxTimer)
      this.outboxTimer = undefined
    }
    if (this.topicPollTimer) {
      clearTimeout(this.topicPollTimer)
      this.topicPollTimer = undefined
    }

    const active = [...this.consumers]
    this.consumers.length = 0

    for (const consumer of active) {
      if (!consumer.stdinKeepAlive.writableEnded) {
        consumer.stdinKeepAlive.end()
      }
      const stdin = consumer.handle.stdin
      if (stdin && !stdin.destroyed && !stdin.writableEnded) {
        stdin.end()
      }
      consumer.handle.kill('SIGTERM')
    }

    await Promise.all(
      active.map(async (c) => {
        await c.exited
        const stdin = c.handle.stdin
        if (stdin && !stdin.destroyed && !stdin.writableFinished) {
          await new Promise<void>((resolve) => {
            let timer: NodeJS.Timeout | undefined
            const done = (): void => {
              clearTimeout(timer)
              resolve()
            }
            timer = setTimeout(done, 250)
            stdin.once('finish', done)
            stdin.once('close', done)
          })
        }
      }),
    )
  }

  async drainOutboxOnce(): Promise<void> {
    await this.outbox.drainOnce()
  }

  async pollSubscribedTopicsOnce(): Promise<void> {
    await this.poller.pollSubscribedTopicsOnce()
  }
}

async function loadFeishuDaemonConfig(client: BusClient): Promise<FeishuSourceConfig | undefined> {
  const sourcesResult = await client.rpc<{ items: SourceRecord[] }>({
    method: 'query',
    target: 'sources',
  })
  const feishuSource = sourcesResult.items.find(s => s.id === 'feishu')
  if (!feishuSource || !feishuSource.enabled) {
    return undefined
  }

  const policyEntry = await client.rpc<{ value: PolicyConfig } | null>({
    method: 'query',
    target: 'policy',
  })
  const parsedConfig = FeishuSourceConfigSchema.parse(feishuSource.config ?? {})
  const policyOwnerOpenId = policyEntry?.value.ownerOpenId ?? ''
  return {
    ...parsedConfig,
    ownerOpenId: parsedConfig.ownerOpenId === '' ? policyOwnerOpenId : parsedConfig.ownerOpenId,
  }
}

function resolveFeishuCliSocketPath(argv: string[]): string {
  const socketIndex = argv.indexOf('--socket')
  const explicitSocket = socketIndex === -1 ? undefined : argv[socketIndex + 1]
  if (explicitSocket !== undefined) {
    return explicitSocket
  }
  if (process.env.FAMLR_SOCKET !== undefined) {
    return process.env.FAMLR_SOCKET
  }
  const defaultHome = process.env.FAMLR_HOME ?? path.join(process.env.HOME ?? '.', '.famlr')
  return path.join(defaultHome, 'famlr.sock')
}

/**
 * CLI entrypoint for `famlr internal source-feishu` invoked by `SourceSupervisor`.
 */
export async function runFeishuSourceCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const socketPath = resolveFeishuCliSocketPath(argv)
  const client = new BusClient(socketPath)
  const config = await loadFeishuDaemonConfig(client)
  if (!config) {
    return 0
  }

  let fatalError: Error | undefined
  const { promise: donePromise, resolve: resolveDone } = Promise.withResolvers<void>()

  const famlrHome = process.env.FAMLR_HOME ?? path.dirname(socketPath)
  const daemon = new FeishuSourceDaemon({
    client,
    config,
    famlrHome,
    onFatalError: (error) => {
      fatalError = error
      resolveDone()
    },
  })

  let isStarted = false
  let isStopping = false
  let hasStopRequest = false
  const triggerStop = (): void => {
    if (isStopping) {
      return
    }
    isStopping = true
    void daemon.stop().finally(resolveDone)
  }
  const shutdown = (): void => {
    hasStopRequest = true
    if (isStarted) {
      triggerStop()
    }
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  try {
    await daemon.start()
    isStarted = true
    if (hasStopRequest) {
      triggerStop()
    }
    await donePromise
  }
  finally {
    process.off('SIGINT', shutdown)
    process.off('SIGTERM', shutdown)
  }

  if (fatalError) {
    throw fatalError
  }

  return 0
}
