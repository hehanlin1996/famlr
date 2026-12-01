import type { BusClient } from '../../bus/client.ts'
import type { Thread, Ticket, Trigger } from '../../core/index.ts'
import type { FeishuCursor, FeishuNotice, FeishuSourceConfig, LarkCommandResult, LarkRunner } from './types.ts'
import { logStderr } from '../../core/index.ts'
import { asRecord, asString } from '../../shared/json.ts'
import { enrichTriggersAttachments, parseLarkErrorEnvelope } from './lark-cli.ts'
import { normalizeFeishuMessageEvent, parseNumericTimestamp } from './normalizer.ts'

const LARK_CHAT_MESSAGES_LIST_CMD = '+chat-messages-list'
const LARK_PAGE_ALL_FLAG = '--page-all'

export type FeishuPollerClientPort = Pick<BusClient, 'rpc' | 'submitTriggers' | 'getCursor'>

export interface FeishuPollerDependencies {
  client: FeishuPollerClientPort
  runner: LarkRunner
  famlrHome: string
  config: FeishuSourceConfig
  effectiveConfig: () => FeishuSourceConfig
  updateCursorSerialized: (
    updater: (existing: FeishuCursor) => FeishuCursor | undefined | Promise<FeishuCursor | undefined>,
  ) => Promise<void>
  reactToEligibleTriggers: (triggers: Trigger[], results: Array<{ shouldReact?: boolean }>) => void
  isStopped: () => boolean
}

function extractBackfillItems(parsed: Record<string, unknown>): unknown[] {
  if (Array.isArray(parsed.messages)) {
    return parsed.messages
  }
  if (Array.isArray(parsed.items)) {
    return parsed.items
  }
  const dataRecord = asRecord(parsed.data)
  if (dataRecord && Array.isArray(dataRecord.items)) {
    return dataRecord.items
  }
  return []
}

function parseTopicThreadReference(thread: Thread): { chatId: string, rootId: string } | undefined {
  if (thread.ref.source !== 'feishu') {
    return undefined
  }
  const colonIndex = thread.ref.id.indexOf(':')
  if (colonIndex <= 0 || colonIndex + 1 >= thread.ref.id.length) {
    return undefined
  }
  const chatId = thread.ref.id.slice(0, colonIndex)
  const rootId = thread.ref.id.slice(colonIndex + 1)
  if (chatId === 'card' || rootId === '') {
    return undefined
  }
  return { chatId, rootId }
}

function isTicketEligibleForTopicPoll(ticket: Ticket, nowMs: number): boolean {
  if (ticket.ended === undefined) {
    return true
  }
  if (ticket.ended.reason === 'stopped' || ticket.ended.byOwner === true) {
    return false
  }
  const endedMs = Date.parse(ticket.ended.at)
  return Number.isFinite(endedMs) && nowMs - endedMs <= 86_400_000
}

export class FeishuPoller {
  private readonly dependencies: FeishuPollerDependencies
  private topicPollInFlight = false

  constructor(dependencies: FeishuPollerDependencies) {
    this.dependencies = dependencies
  }

  private async discoverBackfillChats(): Promise<string[]> {
    const configured = new Set<string>([
      ...this.dependencies.config.allowedChats,
      ...Object.keys(this.dependencies.config.chats),
    ])
    if (configured.size > 0) {
      return [...configured]
    }
    try {
      const result = await this.dependencies.client.rpc<{ items: Thread[] }>({
        method: 'query',
        target: 'threads',
        limit: 200,
      })
      const discovered = new Set<string>()
      for (const thread of result.items) {
        if (thread.ref.source !== 'feishu') {
          continue
        }
        const colonIndex = thread.ref.id.indexOf(':')
        const chatId = colonIndex > 0 ? thread.ref.id.slice(0, colonIndex) : thread.ref.id
        if (chatId !== '' && chatId !== 'card') {
          discovered.add(chatId)
        }
      }
      return [...discovered]
    }
    catch {
      return []
    }
  }

  private buildBackfillErrorNotice(result: LarkCommandResult, endIso: string): FeishuNotice {
    const errorInfo = parseLarkErrorEnvelope(result)
    const isMissingScope
      = errorInfo.subtype === 'missing_scope' || /missing_scope/i.test(errorInfo.message)
    return {
      at: endIso,
      phase: 'backfill',
      subtype: isMissingScope ? 'missing_scope' : (errorInfo.subtype ?? 'backfill_error'),
      message: errorInfo.message,
      ...(isMissingScope && { missingScopes: errorInfo.missingScopes }),
    }
  }

  private normalizeBackfillItems(stdout: string, chatId: string): Trigger[] {
    const parsed = JSON.parse(stdout || '{}') as Record<string, unknown>
    const triggers: Trigger[] = []
    const effective = this.dependencies.effectiveConfig()
    for (const item of extractBackfillItems(parsed)) {
      const itemRec = asRecord(item)
      const payload = itemRec && itemRec.chat_id === undefined ? { ...itemRec, chat_id: chatId } : item
      const normalized = normalizeFeishuMessageEvent(payload, effective)
      if (normalized) {
        triggers.push(normalized)
      }
    }
    return triggers
  }

  private async backfillChat(
    chatId: string,
    startIso: string,
    endIso: string,
  ): Promise<FeishuNotice | undefined> {
    try {
      const result = await this.dependencies.runner.exec([
        'im',
        LARK_CHAT_MESSAGES_LIST_CMD,
        '--as',
        'bot',
        '--chat-id',
        chatId,
        '--start',
        startIso,
        '--end',
        endIso,
        '--order',
        'asc',
        LARK_PAGE_ALL_FLAG,
        '--format',
        'json',
      ])

      if (result.exitCode !== 0) {
        return this.buildBackfillErrorNotice(result, endIso)
      }

      const triggers = await enrichTriggersAttachments(
        this.dependencies.runner,
        this.dependencies.famlrHome,
        this.normalizeBackfillItems(result.stdout, chatId),
      )
      if (triggers.length > 0) {
        const response = await this.dependencies.client.submitTriggers(triggers)
        logStderr('feishu', 'trigger.backfill', { chatId, count: response.results.length })
      }
      return undefined
    }
    catch (error) {
      return {
        at: endIso,
        phase: 'backfill',
        subtype: 'backfill_exception',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private async updateBackfillCursor(endIso: string, notices: FeishuNotice[]): Promise<void> {
    try {
      await this.dependencies.updateCursorSerialized(existing => ({
        ...existing,
        lastBackfillAt: endIso,
        ...(notices.length > 0 && { notices: [...(existing.notices ?? []).slice(-9), ...notices] }),
      }))
    }
    catch {
      // non-fatal cursor update failure
    }
  }

  private resolveBackfillStartMs(nowMs: number, cursor: FeishuCursor): number {
    const windowStartMs = nowMs - this.dependencies.config.backfillWindowHours * 3_600_000
    const lastBackfillAt = cursor.lastBackfillAt
    if (lastBackfillAt === undefined || lastBackfillAt === '') {
      return windowStartMs
    }
    const numericTimestamp = /^\d+$/.test(lastBackfillAt.trim())
      ? parseNumericTimestamp(Number(lastBackfillAt.trim()))
      : lastBackfillAt
    const parsedMs = Date.parse(numericTimestamp)
    if (!Number.isFinite(parsedMs) || parsedMs > nowMs) {
      return windowStartMs
    }
    return Math.max(windowStartMs, parsedMs)
  }

  private collectNewTopicTriggers(options: {
    items: unknown[]
    parsedReference: { chatId: string, rootId: string }
    seen: Set<string>
  }): { triggers: Trigger[], hasNewMessages: boolean } {
    const { items, parsedReference, seen } = options
    const effective = this.dependencies.effectiveConfig()
    const triggers: Trigger[] = []
    let hasNewMessages = false

    for (const item of items) {
      const rec = asRecord(item)
      const messageId = asString(rec?.message_id)
      if (!rec || messageId === undefined || asString(rec.root_id) !== parsedReference.rootId) {
        continue
      }
      if (seen.has(messageId)) {
        continue
      }
      seen.add(messageId)
      hasNewMessages = true
      const payload = rec.chat_id === undefined ? { ...rec, chat_id: parsedReference.chatId } : rec
      const normalized = normalizeFeishuMessageEvent(payload, effective)
      if (normalized) {
        triggers.push(normalized)
      }
    }
    return { triggers, hasNewMessages }
  }

  private resolveTopicPollStartIso(thread: Thread, watermarks: Record<string, string | undefined>, nowMs: number): string {
    const existing = watermarks[thread.key]
    if (existing !== undefined && existing !== '') {
      return existing
    }
    const windowStartMs = nowMs - this.dependencies.config.backfillWindowHours * 3_600_000
    const createdMs = Date.parse(thread.createdAt)
    if (Number.isFinite(createdMs) && createdMs <= nowMs) {
      return new Date(Math.max(windowStartMs, createdMs)).toISOString()
    }
    return new Date(windowStartMs).toISOString()
  }

  private parseTopicPollPayload(
    stdout: string,
    thread: Thread,
    parsedReference: { chatId: string, rootId: string },
  ): Record<string, unknown> | undefined {
    try {
      return JSON.parse(stdout || '{}') as Record<string, unknown>
    }
    catch (error) {
      logStderr('feishu', 'topic.poll_parse_failed', {
        threadKey: thread.key,
        chatId: parsedReference.chatId,
        rootId: parsedReference.rootId,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  private async submitTopicPollTriggers(triggers: Trigger[]): Promise<void> {
    if (triggers.length === 0) {
      return
    }
    const response = await this.dependencies.client.submitTriggers(triggers)
    for (const [index, resultItem] of response.results.entries()) {
      logStderr('feishu', 'trigger.inbound', {
        kind: 'topic_poll',
        triggerId: resultItem.id,
        status: resultItem.status,
        messageId: asString(triggers[index]?.meta.messageId),
      })
    }
    this.dependencies.reactToEligibleTriggers(triggers, response.results)
  }

  private async pollSingleTopic(options: {
    thread: Thread
    parsedReference: { chatId: string, rootId: string }
    seenMap: Record<string, string[]>
    watermarks: Record<string, string>
  }): Promise<boolean> {
    const { thread, parsedReference, seenMap, watermarks } = options
    const pollNowMs = Date.now()
    const startIso = this.resolveTopicPollStartIso(thread, watermarks, pollNowMs)
    const result = await this.dependencies.runner.exec([
      'im',
      LARK_CHAT_MESSAGES_LIST_CMD,
      '--as',
      'bot',
      '--chat-id',
      parsedReference.chatId,
      '--start',
      startIso,
      '--order',
      'asc',
      LARK_PAGE_ALL_FLAG,
      '--format',
      'json',
    ])
    if (result.exitCode !== 0) {
      return false
    }

    const parsed = this.parseTopicPollPayload(result.stdout, thread, parsedReference)
    if (!parsed) {
      return false
    }

    const existingSeen = seenMap[thread.key] ?? [parsedReference.rootId]
    const seen = new Set<string>(existingSeen)
    const { triggers: normalizedTriggers, hasNewMessages } = this.collectNewTopicTriggers({
      items: extractBackfillItems(parsed),
      parsedReference,
      seen,
    })
    const triggers = await enrichTriggersAttachments(
      this.dependencies.runner,
      this.dependencies.famlrHome,
      normalizedTriggers,
    )
    await this.submitTopicPollTriggers(triggers)

    const nextWatermark = new Date(pollNowMs - 5000).toISOString()
    const isChanged = !Object.hasOwn(seenMap, thread.key)
      || watermarks[thread.key] !== nextWatermark
      || hasNewMessages
    if (isChanged) {
      seenMap[thread.key] = [...seen].slice(-200)
      watermarks[thread.key] = nextWatermark
    }
    return isChanged
  }

  private findPollableTopicTarget(
    thread: Thread,
    eligibleIds: Set<string>,
  ): { chatId: string, rootId: string } | undefined {
    const contextSet = new Set(thread.context)
    const hasOwnEligible = thread.subscriptions.some(id => !contextSet.has(id) && eligibleIds.has(id))
    return hasOwnEligible ? parseTopicThreadReference(thread) : undefined
  }

  private async pollTopicTargets(options: {
    threads: Thread[]
    eligibleIds: Set<string>
    seenMap: Record<string, string[]>
    watermarks: Record<string, string>
  }): Promise<boolean> {
    const { threads, eligibleIds, seenMap, watermarks } = options
    let isCursorChanged = false
    for (const thread of threads) {
      if (this.dependencies.isStopped()) {
        break
      }
      const parsedReference = this.findPollableTopicTarget(thread, eligibleIds)
      if (parsedReference && await this.pollSingleTopic({ thread, parsedReference, seenMap, watermarks })) {
        isCursorChanged = true
      }
    }
    return isCursorChanged
  }

  async runStartupBackfill(): Promise<void> {
    const chatIds = await this.discoverBackfillChats()
    if (chatIds.length === 0) {
      return
    }

    let cursor: FeishuCursor = {}
    try {
      cursor = ((await this.dependencies.client.getCursor('feishu')) as FeishuCursor | null) ?? {}
    }
    catch {
      // non-fatal cursor read failure
    }

    const now = new Date()
    const start = new Date(this.resolveBackfillStartMs(now.getTime(), cursor))
    const startIso = start.toISOString()
    const endIso = now.toISOString()
    const notices: FeishuNotice[] = []

    for (const chatId of chatIds) {
      if (this.dependencies.isStopped()) {
        return
      }
      const notice = await this.backfillChat(chatId, startIso, endIso)
      if (notice) {
        notices.push(notice)
      }
    }

    await this.updateBackfillCursor(endIso, notices)
  }

  async pollSubscribedTopicsOnce(): Promise<void> {
    if (this.dependencies.isStopped() || this.topicPollInFlight) {
      return
    }
    this.topicPollInFlight = true
    try {
      const [threadsResult, ticketsResult] = await Promise.all([
        this.dependencies.client.rpc<{ items: Thread[] }>({ method: 'query', target: 'threads', limit: 200 }),
        this.dependencies.client.rpc<{ items: Ticket[] }>({ method: 'query', target: 'tickets', limit: 200 }),
      ])
      const nowMs = Date.now()
      const eligibleIds = new Set(
        ticketsResult.items.filter(t => isTicketEligibleForTopicPoll(t, nowMs)).map(t => t.id),
      )
      const cursor = ((await this.dependencies.client.getCursor('feishu')) as FeishuCursor | null) ?? {}
      const seenMap = { ...cursor.seenTopicMessages }
      const watermarks = { ...cursor.topicPollWatermarks }
      const isCursorChanged = await this.pollTopicTargets({
        threads: threadsResult.items,
        eligibleIds,
        seenMap,
        watermarks,
      })
      if (isCursorChanged) {
        await this.dependencies.updateCursorSerialized(existing => ({
          ...existing,
          seenTopicMessages: seenMap,
          topicPollWatermarks: watermarks,
        }))
      }
    }
    catch (error) {
      if (!this.dependencies.isStopped()) {
        logStderr('feishu', 'topic.poll_failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    finally {
      this.topicPollInFlight = false
    }
  }
}
