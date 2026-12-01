import type { PassThrough, Writable } from 'node:stream'
import type { BusClient } from '../../bus/client.ts'
import type { ActorReference, Trigger, TriggerAttachment } from '../../core/index.ts'
import type { SourceRecord } from '../../store/index.ts'
import { z } from 'zod'

export const FeishuChatRuleSchema = z.object({
  mode: z.enum(['mention_only', 'all_messages']).default('mention_only'),
  name: z.string().optional(),
})

export type FeishuChatRule = z.infer<typeof FeishuChatRuleSchema>

export const FeishuSourceConfigSchema = z.object({
  larkCliBin: z.string().min(1).default('lark-cli'),
  larkCliProfile: z.string().min(1).optional(),
  botOpenId: z.string().optional(),
  botAppId: z.string().optional(),
  ownerOpenId: z.string().default(''),
  directMessages: z.boolean().default(true),
  chats: z.record(z.string(), FeishuChatRuleSchema).default({}),
  otherChats: z.enum(['off', 'mention_only']).default('mention_only'),
  allowedChats: z.array(z.string()).default([]),
  backfillWindowHours: z.number().positive().default(24),
  topicPollIntervalMs: z.number().int().nonnegative().default(15_000),
})

export type FeishuSourceConfig = z.infer<typeof FeishuSourceConfigSchema>

export interface LarkCommandResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface LarkConsumeHandle {
  stdout: NodeJS.ReadableStream
  stderr: NodeJS.ReadableStream
  stdin?: Writable | null
  readonly pid?: number
  kill: (signal?: NodeJS.Signals) => boolean
  once: ((event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void) => this)
    & ((event: 'error', listener: (error: Error) => void) => this)
}

export const FEISHU_MEDIA_PRE_DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024

export interface LarkExecOptions {
  cwd?: string
}

export interface LarkExecRunner {
  readonly larkCliProfile?: string
  exec: (arguments_: string[], options?: LarkExecOptions) => Promise<LarkCommandResult>
}

export interface LarkRunner extends LarkExecRunner {
  spawnConsume: (eventKey: string, arguments_: string[]) => LarkConsumeHandle
}

export type NormalizedFeishuCardAction
  = | { kind: 'stop_ticket', ticketId: string, actor: ActorReference }
    | { kind: 'retry_ticket', ticketId: string, actor: ActorReference }
    | { kind: 'trigger', trigger: Trigger }

export interface FeishuNotice {
  at: string
  phase: 'backfill' | 'stream' | 'reaction'
  subtype: string
  message: string
  missingScopes?: string[]
}

export interface FeishuCursor {
  lastBackfillAt?: string
  notices?: FeishuNotice[]
  botOpenId?: string
  botAppId?: string
  seenTopicMessages?: Record<string, string[]>
  topicPollWatermarks?: Record<string, string>
}

export interface ActiveConsumer {
  eventKey: string
  handle: LarkConsumeHandle
  stdinKeepAlive: PassThrough
  exited: Promise<void>
}

export interface FeishuSourceDaemonOptions {
  client: BusClient
  config: FeishuSourceConfig
  famlrHome?: string
  runner?: LarkRunner
  outboxPollMs?: number
  readyTimeoutMs?: number
  onFatalError?: (error: Error) => void
}

export interface ParsedLarkError {
  subtype?: string
  code?: number
  message: string
  missingScopes?: string[]
}

export interface DownloadMessageResourceOptions {
  runner: LarkExecRunner
  attachment: TriggerAttachment
  famlrHome: string
  at?: string
  usedFileNames?: Set<string>
  larkCliProfile?: string
}

/**
 * Returns a default `SourceRecord` for the built-in `feishu` daemon source.
 */
export function createDefaultFeishuSourceRecord(): SourceRecord {
  return {
    id: 'feishu',
    title: 'Built-in Feishu',
    kind: 'daemon',
    command: 'famlr internal source-feishu',
    mode: 'auto',
    config: {},
    enabled: false,
  }
}
