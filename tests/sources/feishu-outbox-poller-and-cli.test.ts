import type { Thread, Ticket, Trigger } from '../../src/core/index.ts'
import type {
  LarkCommandResult,
  LarkConsumeHandle,
  LarkRunner,
} from '../../src/sources/feishu.ts'
import type { FeishuCursor, FeishuNotice } from '../../src/sources/feishu/types.ts'
import type { SourceRecord } from '../../src/store/index.ts'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { BusServer } from '../../src/bus/server.ts'
import { buildPolicyView, Engine } from '../../src/core/index.ts'
import {
  feishuSourceAdapter,
  isFeishuOwner,
  registerFeishuSourceAdapter,
  renderFeishuPromptSummary,
  resolveFeishuGroupScope,
  resolveFeishuScope,
} from '../../src/sources/feishu-policy.ts'
import {
  createDefaultFeishuSourceRecord,
  createDefaultLarkRunner,
  downloadMessageResource,
  FEISHU_MEDIA_PRE_DOWNLOAD_LIMIT_BYTES,
  FeishuOutbox,
  FeishuPoller,
  FeishuSourceConfigSchema,
  FeishuSourceDaemon,
  normalizeFeishuCardAction,
  normalizeFeishuMessageEvent,
  runFeishuSourceCli,
} from '../../src/sources/feishu.ts'
import {
  checkWithdrawnReplyError,
  enrichTriggerAttachments,
  parseLarkErrorEnvelope,
  sanitizeAttachmentFileName,
  spawnLarkConsumer,
} from '../../src/sources/feishu/lark-cli.ts'
import { DurableOutbox, openSqliteStore, PolicyConfigSchema } from '../../src/store/index.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

class GapConsumeHandle implements LarkConsumeHandle {
  private readonly exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
  private readonly errorListeners: Array<(error: Error) => void> = []
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin = new PassThrough()

  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  once(event: 'error', listener: (error: Error) => void): this
  once(
    event: 'exit' | 'error',
    listener: ((code: number | null, signal: NodeJS.Signals | null) => void) | ((error: Error) => void),
  ): this {
    if (event === 'exit') {
      this.exitListeners.push(listener as (code: number | null, signal: NodeJS.Signals | null) => void)
    }
    else {
      this.errorListeners.push(listener as (error: Error) => void)
    }
    return this
  }

  emitReady(eventKey: string): void {
    this.stderr.write(`[event] ready event_key=${eventKey}\n`)
  }

  emitStderr(line: string): void {
    this.stderr.write(`${line}\n`)
  }

  emitEvent(payload: unknown): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  emitError(error: Error): void {
    for (const listener of this.errorListeners.splice(0)) {
      listener(error)
    }
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    for (const listener of this.exitListeners.splice(0)) {
      listener(code, signal)
    }
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.stdout.end()
    this.stderr.end()
    this.emitExit(0, signal ?? 'SIGTERM')
    return true
  }
}

class GapLarkRunner implements LarkRunner {
  readonly execCalls: string[][] = []
  readonly spawnCalls: Array<{ eventKey: string, arguments_: string[], handle: GapConsumeHandle }> = []
  execHandler: (arguments_: string[], cwd?: string) => Promise<LarkCommandResult> | LarkCommandResult = () => ({
    exitCode: 0,
    stdout: JSON.stringify({ messages: [] }),
    stderr: '',
  })

  async exec(arguments_: string[], options?: { cwd?: string }): Promise<LarkCommandResult> {
    this.execCalls.push(arguments_)
    return this.execHandler(arguments_, options?.cwd)
  }

  spawnConsume(eventKey: string, arguments_: string[]): LarkConsumeHandle {
    const handle = new GapConsumeHandle()
    this.spawnCalls.push({ eventKey, arguments_, handle })
    return handle
  }
}

const temporaryDirectories: string[] = []
const activeCleanup: Array<() => Promise<void>> = []

function makeTemporaryDirectory(prefix: string): string {
  const directory = createShortTestTemporaryDirectory(prefix)
  temporaryDirectories.push(directory)
  return directory
}

async function waitFor(isConditionMet: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isConditionMet()) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

function makeTicket(options: { id: string, threadId: string, nowIso: string, ended?: Exclude<Ticket['ended'], undefined> }): Ticket {
  const { id, threadId, nowIso, ended } = options
  return {
    id,
    slug: id,
    title: id,
    scope: 'oc_1',
    origin: { triggerId: 'trg_1', triggerIds: ['trg_1'] },
    channels: [{ source: 'feishu', thread: { source: 'feishu', id: threadId }, replyTo: 'om_ticket_target' }],
    inputs: [],
    undelivered: [],
    assignments: [],
    ...(ended !== undefined && { ended }),
    createdAt: nowIso,
    updatedAt: nowIso,
  }
}

function makeThread(options: { key: string, source: string, id: string, subscriptions: string[], nowIso: string }): Thread {
  return {
    key: options.key,
    ref: { source: options.source, id: options.id },
    createdAt: options.nowIso,
    subscriptions: options.subscriptions,
    pending: [],
    meta: {},
  }
}

function createTestBusHarness(): {
  famlrHome: string
  socketPath: string
  store: ReturnType<typeof openSqliteStore>
  outbox: DurableOutbox
  bus: BusServer
} {
  const famlrHome = makeTemporaryDirectory('famlr-gap-feishu-')
  const store = openSqliteStore(path.join(famlrHome, 'state.db'))
  const socketPath = path.join(famlrHome, 'famlr.sock')
  const policy = PolicyConfigSchema.parse({ ownerOpenId: 'ou_owner' })
  store.policyVersions.save(policy, 'test')
  const outbox = new DurableOutbox(store)
  const getPolicyView = (): ReturnType<typeof buildPolicyView> => {
    const current = store.policyVersions.current()?.value ?? policy
    const sourcesMap = new Map<string, SourceRecord>(store.sources.list().map(s => [s.id, s]))
    return buildPolicyView(current, sourcesMap)
  }
  const engine = new Engine({
    repo: store,
    policy: {
      sourceMode: sourceId => getPolicyView().sourceMode(sourceId),
      policyRevision: () => getPolicyView().policyRevision(),
      isOwner: actor => getPolicyView().isOwner(actor),
      canControlTicket: (actor, ticket) => getPolicyView().canControlTicket(actor, ticket),
      resolveScope: (sourceId, meta) => getPolicyView().resolveScope(sourceId, meta),
      gate: (trigger, context) => getPolicyView().gate(trigger, context),
      admitsInferred: record => getPolicyView().admitsInferred(record),
      revalidate: (message, actor) => getPolicyView().revalidate(message, actor),
      isPaused: () => getPolicyView().isPaused(),
      maxConcurrentExecutors: () => getPolicyView().maxConcurrentExecutors(),
    },
    assessor: { enqueue() {}, cancel() {} },
    executor: { startTicket() {}, deliverInputs() {}, stopTicket() {}, resumeTicket() {} },
    outbox,
  })
  const bus = new BusServer({
    store,
    outbox,
    engine,
    policyView: getPolicyView,
  })
  return { famlrHome, socketPath, store, outbox, bus }
}

afterEach(async () => {
  for (const cleanup of activeCleanup.splice(0)) {
    await cleanup()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('e2e Feishu coverage gaps', () => {
  it('covers feishu-policy scope resolution, owner matching, prompt rendering, and defaults', () => {
    registerFeishuSourceAdapter()
    const defaultRecord = createDefaultFeishuSourceRecord()
    expect(defaultRecord.id).toBe('feishu')
    expect(defaultRecord.kind).toBe('daemon')
    expect(defaultRecord.enabled).toBe(false)

    expect(resolveFeishuGroupScope({
      chats: { oc_obs: { mode: 'all_messages' } },
      allowedChats: ['oc_legacy'],
      otherChats: 'off',
    }, 'oc_obs')).toEqual({ listened: true, observed: true, row: 'oc_obs' })

    expect(resolveFeishuGroupScope({
      chats: { oc_mention: { mode: 'mention_only' } },
    }, 'oc_mention')).toEqual({ listened: true, observed: false, row: 'oc_mention' })

    expect(resolveFeishuGroupScope({
      allowedChats: ['oc_legacy'],
    }, 'oc_legacy')).toEqual({ listened: true, observed: true, row: 'oc_legacy' })

    expect(resolveFeishuGroupScope({ otherChats: 'off' }, '')).toEqual({
      listened: false,
      observed: false,
      reason: 'chat_not_allowed',
    })
    expect(resolveFeishuGroupScope({}, 'oc_other')).toEqual({
      listened: true,
      observed: false,
      row: 'other_chats',
    })

    expect(resolveFeishuScope({ config: { directMessages: false } }, { direct: true })).toEqual({
      listened: false,
      observed: false,
      reason: 'direct_messages_disabled',
    })
    expect(resolveFeishuScope({ config: {} }, { chatType: 'p2p' })).toEqual({
      listened: true,
      observed: false,
      row: 'direct',
    })
    expect(resolveFeishuScope({ config: { chats: { oc_g: { mode: 'all_messages' } } } }, { chatId: 'oc_g' })).toEqual({
      listened: true,
      observed: true,
      row: 'oc_g',
    })
    expect(resolveFeishuScope({ config: {} })).toEqual({
      listened: true,
      observed: false,
      row: 'other_chats',
    })

    expect(isFeishuOwner('ou_src', { ownerOpenId: 'ou_src' }, 'ou_global')).toBe(true)
    expect(isFeishuOwner('ou_global', { ownerOpenId: '' }, 'ou_global')).toBe(true)
    expect(isFeishuOwner('ou_x', {}, '')).toBe(false)

    expect(renderFeishuPromptSummary({ id: 'feishu', enabled: false, config: {} })).toEqual([])
    const summaryOff = renderFeishuPromptSummary({
      id: 'feishu',
      enabled: true,
      config: {
        directMessages: false,
        otherChats: 'off',
        chats: {
          oc_named: { name: 'Ops', mode: 'all_messages' },
          oc_unnamed: {},
        },
      },
    })
    expect(summaryOff.join('\n')).toContain('directMessages=false, otherChats=off')
    expect(summaryOff.join('\n')).toContain('Ops(oc_named): all_messages; oc_unnamed(oc_unnamed): mention_only')

    const summaryMinimal = renderFeishuPromptSummary({
      id: 'feishu',
      enabled: true,
      config: {},
    })
    expect(summaryMinimal.some(line => line.startsWith('- feishuChats:'))).toBe(false)
    expect(feishuSourceAdapter.sourceId).toBe('feishu')
  })

  it('covers normalizer-content and normalizer edge cases for posts, attachments, timestamps, and card actions', () => {
    const config = FeishuSourceConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      botOpenId: 'ou_bot',
      botAppId: 'cli_bot',
      directMessages: false,
      otherChats: 'off',
      allowedChats: ['oc_allowed'],
      chats: { oc_chat: { mode: 'mention_only' } },
    })

    expect(normalizeFeishuMessageEvent(null, config)).toBeUndefined()
    expect(normalizeFeishuCardAction('bad', config)).toBeUndefined()
    expect(normalizeFeishuMessageEvent({ message: { message_id: 'om_1', chat_id: 'oc_chat' } }, config)).toBeUndefined()

    expect(normalizeFeishuMessageEvent({
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_other', app_id: 'cli_bot' } },
      message: { message_id: 'om_app', chat_id: 'oc_chat', chat_type: 'group', message_type: 'text', content: '{"text":"hi"}' },
    }, config)).toBeUndefined()

    expect(normalizeFeishuMessageEvent({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'om_dm', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: '{"text":"hi"}' },
    }, config)).toBeUndefined()
    expect(normalizeFeishuMessageEvent({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'om_off', chat_id: 'oc_unlisted', chat_type: 'group', message_type: 'text', content: '{"text":"hi"}' },
    }, config)).toBeUndefined()

    const postRich = normalizeFeishuMessageEvent({
      sender: { sender_type: 'bot', sender_id: { user_id: 'u_bot2' } },
      message: {
        message_id: 'om_post_rich',
        chat_id: 'oc_allowed',
        chat_type: 'group',
        create_time: '1700000000000',
        message_type: 'post',
        body: {
          content: {
            en_us: {
              content: [
                'not-an-array',
                [
                  { tag: 'at', user_name: '@alice' },
                  { tag: 'at', user_name: '' },
                  { tag: 'hr' },
                  { tag: 'img', image_key: 'img_dup', file_size: '2048' },
                  { tag: 'img', image_key: 'img_dup', size: 100 },
                ],
              ],
            },
          },
        },
        mentions: [
          null,
          { key: '@_all', name: 'all' },
          { key: '@_u1', id: 'ou_bot', name: 'famlr' },
        ],
      },
    }, config)
    expect(postRich?.human).toBe(false)
    expect(postRich?.addressed).toBe('mention')
    expect(postRich?.text).toContain('@alice')
    expect(Array.isArray(postRich?.meta.attachments)).toBe(true)

    const postImageOnly = normalizeFeishuMessageEvent({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: {
        message_id: 'om_post_img',
        chat_id: 'oc_chat',
        chat_type: 'group',
        create_time: 'invalid-date',
        message_type: 'post',
        content: JSON.stringify({
          ja_jp: {
            content: [[{ tag: 'img', image_key: 'img_only', file_name: 'pic.png' }]],
          },
        }),
      },
    }, config)
    expect(postImageOnly?.text).toBe('[image]')

    const postEmpty = normalizeFeishuMessageEvent({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: {
        message_id: 'om_post_empty',
        chat_id: 'oc_chat',
        chat_type: 'group',
        message_type: 'post',
        content: JSON.stringify({ content: 'bad' }),
      },
    }, config)
    expect(postEmpty?.text).toBe('[post]')

    const directText = normalizeFeishuMessageEvent({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: {
        message_id: 'om_direct_text',
        chat_id: 'oc_chat',
        chat_type: 'group',
        text: 'direct body',
        mentions: [{ key: '@_b', id: { user_id: 'ou_bot' } }],
      },
    }, config)
    expect(directText?.text).toBe('direct body')
    expect(directText?.addressed).toBe('mention')
  })

  it('covers normalizer content fallbacks and card ticket actions', () => {
    const config = FeishuSourceConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      botOpenId: 'ou_bot',
      chats: { oc_chat: { mode: 'mention_only' } },
    })
    for (const [id, messageType, content] of [
      ['om_plain', 'text', 'plain string'],
      ['om_blank', 'text', ' '.repeat(3)],
      ['om_badjson', 'custom', '{not-json'],
      ['om_emptyobj', 'custom', { foo: 'bar' }],
      ['om_imgname', 'image', { image_key: 'img_named', file_name: 'photo.jpg' }],
      ['om_filenoname', 'file', { file_key: 'file_anon' }],
      ['om_nocontent', undefined, undefined],
    ] as const) {
      const normalized = normalizeFeishuMessageEvent({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: id,
          chat_id: 'oc_chat',
          chat_type: 'group',
          ...(messageType !== undefined && { message_type: messageType }),
          ...(content !== undefined && { content }),
        },
      }, config)
      expect(normalized).toBeDefined()
    }

    expect(normalizeFeishuCardAction({ action: { value: { kind: 'x' } } }, config)).toBeUndefined()
    expect(normalizeFeishuCardAction({
      operator_id: 'ou_owner',
      action: { value: { type: 'retry_ticket', ticket_id: 'tkt_retry' } },
    }, config)).toEqual({
      kind: 'retry_ticket',
      ticketId: 'tkt_retry',
      actor: { source: 'feishu', id: 'ou_owner' },
    })
    expect(normalizeFeishuCardAction({
      operator: { user_id: 'ou_owner' },
      action: { value: { kind: 'stopTicket', ticketId: 'tkt_stop2' } },
    }, config)?.kind).toBe('stop_ticket')
  })

  it('covers card action trigger fallbacks', () => {
    const config = FeishuSourceConfigSchema.parse({ ownerOpenId: 'ou_owner' })
    const genericCard = normalizeFeishuCardAction({
      event_id: 'evt_card_1',
      operator: { open_id: 'ou_owner' },
      action: { input_value: 'typed input', value: { kind: 'approve' } },
    }, config)
    expect(genericCard?.kind).toBe('trigger')
    if (genericCard?.kind === 'trigger') {
      expect(genericCard.trigger.text).toBe('typed input')
      expect(genericCard.trigger.channel?.thread.id).toBe('card:card')
    }
  })

  it('covers lark-cli runner, error parsing, attachment downloads, and consumer lifecycle edge cases', async () => {
    const temporaryDirectory = makeTemporaryDirectory('famlr-gap-lark-')
    const binDirectory = path.join(temporaryDirectory, 'bin')
    fs.mkdirSync(binDirectory, { recursive: true })
    const fakeBin = path.join(binDirectory, 'fake-lark')
    fs.writeFileSync(
      fakeBin,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args[0] === "event" && args[1] === "consume") {',
        String.raw`  process.stderr.write("[event] ready event_key=" + args[2] + "\n");`,
        '  setTimeout(() => process.exit(0), 20);',
        '} else {',
        '  process.stdout.write(JSON.stringify({ args, cwd: process.cwd() }));',
        '  process.exit(args.includes("--fail") ? 2 : 0);',
        '}',
      ].join('\n'),
      { mode: 0o755 },
    )

    const previousPath = process.env.PATH
    process.env.PATH = `${binDirectory}${path.delimiter}${previousPath ?? ''}`
    try {
      const pathRunner = createDefaultLarkRunner('fake-lark', 'prof1')
      const okResult = await pathRunner.exec(['im', '+ping'], { cwd: temporaryDirectory })
      expect(okResult.exitCode).toBe(0)
      expect(okResult.stdout).toContain('prof1')

      const failResult = await pathRunner.exec(['--fail'])
      expect(failResult.exitCode).toBe(2)

      const noProfileRunner = createDefaultLarkRunner(fakeBin)
      const consumerHandle = noProfileRunner.spawnConsume('im.message.receive_v1', ['--as', 'bot'])
      await new Promise<void>((resolve) => {
        consumerHandle.once('exit', () => resolve())
      })
    }
    finally {
      process.env.PATH = previousPath
    }

    const missingRunner = createDefaultLarkRunner('/nonexistent-lark-cli-bin-xyz')
    await expect(missingRunner.exec(['--version'])).rejects.toThrow()

    expect(parseLarkErrorEnvelope({
      exitCode: 1,
      stdout: '',
      stderr: JSON.stringify({ error: { subtype: 'missing_scope', missing_scopes: ['im:message'], message: 'need scope' } }),
    })).toEqual({
      subtype: 'missing_scope',
      missingScopes: ['im:message'],
      message: 'need scope',
    })
    expect(parseLarkErrorEnvelope({
      exitCode: 1,
      stdout: JSON.stringify({ error: { type: 'rate_limit' } }),
      stderr: 'ignored\n',
    }).subtype).toBe('rate_limit')
    expect(parseLarkErrorEnvelope({
      exitCode: 3,
      stdout: '',
      stderr: '',
    }).message).toContain('exited with code 3')
    expect(checkWithdrawnReplyError({
      exitCode: 1,
      stdout: JSON.stringify({ code: 230_011, msg: 'recalled' }),
      stderr: '',
    }).withdrawn).toBe(true)
    expect(checkWithdrawnReplyError({
      exitCode: 1,
      stdout: '',
      stderr: 'message was withdrawn by user',
    }).withdrawn).toBe(true)

    expect(sanitizeAttachmentFileName('..', 'fallback.bin')).toBe('fallback.bin')
    expect(sanitizeAttachmentFileName('a/b c.txt', 'fallback.bin')).toBe('b_c.txt')

    const mockRunner = new GapLarkRunner()
    const missingMeta = await downloadMessageResource({
      runner: mockRunner,
      attachment: { kind: 'file', fileName: 'x.txt' },
      famlrHome: temporaryDirectory,
    })
    expect(missingMeta.pendingDownload).toBe(true)
    expect(missingMeta.downloadError).toBe('missing_feishu_attachment_metadata')

    const tooBig = await downloadMessageResource({
      runner: mockRunner,
      attachment: {
        kind: 'file',
        fileName: 'huge.bin',
        sizeBytes: FEISHU_MEDIA_PRE_DOWNLOAD_LIMIT_BYTES,
        sourceMeta: { messageId: 'om_big', fileKey: 'fk_big', resourceType: 'file' },
      },
      famlrHome: temporaryDirectory,
    })
    expect(tooBig.pendingDownload).toBe(true)

    const usedFileNames = new Set<string>(['dup.txt'])
    mockRunner.execHandler = () => ({ exitCode: 1, stdout: '', stderr: 'download denied' })
    const failedDownload = await downloadMessageResource({
      runner: mockRunner,
      attachment: {
        kind: 'file',
        fileName: 'dup.txt',
        sourceMeta: { messageId: 'om_dup', fileKey: 'fk_dup', resourceType: 'file' },
      },
      famlrHome: temporaryDirectory,
      at: 'not-iso',
      usedFileNames,
    })
    expect(failedDownload.pendingDownload).toBe(true)
    expect(failedDownload.downloadError).toBe('download denied')
    expect(usedFileNames.has('fk_dup_dup.txt')).toBe(true)

    mockRunner.execHandler = () => {
      throw new Error('spawn exploded')
    }
    const threwDownload = await downloadMessageResource({
      runner: mockRunner,
      attachment: {
        kind: 'image',
        sourceMeta: { messageId: 'om_throw', fileKey: 'fk_throw', resourceType: 'image' },
      },
      famlrHome: temporaryDirectory,
    })
    expect(threwDownload.downloadError).toBe('spawn exploded')

    const enriched = await enrichTriggerAttachments(mockRunner, temporaryDirectory, {
      id: 't_1',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'oc_1:om_1' }],
      actor: { source: 'feishu', id: 'ou_owner' },
      isOwner: true,
      human: true,
      strength: 'explicit',
      at: '2026-11-28T00:00:00.000Z',
      text: 'hi',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_1' } },
      meta: { attachments: ['invalid-item'] },
    })
    expect(enriched.meta.attachments).toEqual([])

    await expect(spawnLarkConsumer({
      runner: mockRunner,
      eventKey: 'im.message.receive_v1',
      readyTimeoutMs: 25,
      isStopped: () => false,
      onEvent: async () => {},
      onUnexpectedExit: () => {},
    })).rejects.toThrow('Timed out waiting for [event] ready')

    const errorBeforeRunner = new GapLarkRunner()
    const errorBeforePromise = spawnLarkConsumer({
      runner: errorBeforeRunner,
      eventKey: 'im.message.receive_v1',
      readyTimeoutMs: 1000,
      isStopped: () => false,
      onEvent: async () => {},
      onUnexpectedExit: () => {},
    })
    errorBeforeRunner.spawnCalls[0].handle.emitError(new Error('enoent'))
    await expect(errorBeforePromise).rejects.toThrow('failed before ready: enoent')

    const exitBeforeRunner = new GapLarkRunner()
    const exitBeforePromise = spawnLarkConsumer({
      runner: exitBeforeRunner,
      eventKey: 'im.message.receive_v1',
      readyTimeoutMs: 1000,
      isStopped: () => false,
      onEvent: async () => {},
      onUnexpectedExit: () => {},
    })
    exitBeforeRunner.spawnCalls[0].handle.emitStderr('auth failed')
    await waitFor(() => true)
    exitBeforeRunner.spawnCalls[0].handle.emitExit(1, null)
    await expect(exitBeforePromise).rejects.toThrow('failed before ready: exit=1')

    const afterReadyRunner = new GapLarkRunner()
    const unexpectedErrors: Error[] = []
    const readyPromise = spawnLarkConsumer({
      runner: afterReadyRunner,
      eventKey: 'im.message.receive_v1',
      readyTimeoutMs: 1000,
      isStopped: () => false,
      onEvent: async () => {
        throw new Error('handler boom')
      },
      onUnexpectedExit: (error) => {
        unexpectedErrors.push(error)
      },
    })
    const readyHandle = afterReadyRunner.spawnCalls[0].handle
    readyHandle.emitReady('im.message.receive_v1')
    await readyPromise
    readyHandle.stdout.write('\nnot-json\n{"ok":true}\n')
    await waitFor(() => true)
    readyHandle.emitError(new Error('stream died'))
    await waitFor(() => unexpectedErrors.length === 1)
    expect(unexpectedErrors[0].message).toContain('errored: stream died')

    const exitAfterRunner = new GapLarkRunner()
    const exitAfterErrors: Error[] = []
    const exitReadyPromise = spawnLarkConsumer({
      runner: exitAfterRunner,
      eventKey: 'card.action.trigger',
      readyTimeoutMs: 1000,
      isStopped: () => false,
      onEvent: async () => {},
      onUnexpectedExit: (error) => {
        exitAfterErrors.push(error)
      },
    })
    const exitAfterHandle = exitAfterRunner.spawnCalls[0].handle
    exitAfterHandle.emitReady('card.action.trigger')
    await exitReadyPromise
    exitAfterHandle.emitExit(null, null)
    await waitFor(() => exitAfterErrors.length === 1)
    expect(exitAfterErrors[0].message).toContain('exited unexpectedly with code null')
  })

  it('covers FeishuOutbox delivery, retries, withdrawn gone, card replies, and reaction permissions', async () => {
    const harness = createTestBusHarness()
    await harness.bus.listen(harness.socketPath)
    activeCleanup.push(async () => {
      await harness.bus.close()
      harness.store.close()
    })
    const client = new BusClient(harness.socketPath)
    const runner = new GapLarkRunner()
    const notices: FeishuNotice[] = []
    let isStopped = false

    const outbox = new FeishuOutbox({
      client,
      runner,
      appendNotice: async (notice) => {
        notices.push(notice)
      },
      isStopped: () => isStopped,
    })

    harness.outbox.send({
      idempotencyKey: 'out-missing-reply',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'no-colon' } },
      kind: 'result',
      text: 'hello',
      at: new Date().toISOString(),
    })

    const longIdKey = `out-${'x'.repeat(60)}`
    const nowIso = new Date().toISOString()
    const ticket = makeTicket({ id: 'tkt_outbox_1', threadId: 'oc_1:om_root_1', nowIso })
    harness.store.tickets.save(ticket)
    harness.outbox.send({
      idempotencyKey: longIdKey,
      ticketId: ticket.id,
      channel: {
        source: 'feishu',
        thread: { source: 'feishu', id: 'oc_1:om_root_1' },
        meta: { cardJson: JSON.stringify({ header: { title: 'Card' } }) },
      },
      kind: 'result',
      text: 'fallback',
      at: nowIso,
    })

    harness.outbox.send({
      idempotencyKey: 'out-withdrawn',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_withdrawn' }, replyTo: 'om_withdrawn' },
      kind: 'direct_reply',
      text: 'hi',
      at: nowIso,
    })

    harness.outbox.send({
      idempotencyKey: 'out-retry',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_retry' }, replyTo: 'om_retry' },
      kind: 'result',
      text: 'hi',
      at: nowIso,
    })

    harness.outbox.send({
      idempotencyKey: 'out-throw',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_throw' }, replyTo: 'om_throw' },
      kind: 'result',
      text: 'hi',
      at: nowIso,
    })

    runner.execHandler = (arguments_) => {
      if (arguments_.includes('reactions')) {
        return {
          exitCode: 1,
          stdout: JSON.stringify({ error: { subtype: 'missing_scope', missing_scopes: ['im:message.reactions:write'], message: 'missing_scope' } }),
          stderr: '',
        }
      }
      if (arguments_.includes('om_withdrawn')) {
        return { exitCode: 1, stdout: JSON.stringify({ code: 230_011, msg: 'withdrawn' }), stderr: '' }
      }
      if (arguments_.includes('om_retry')) {
        return { exitCode: 1, stdout: '', stderr: 'temporary network error' }
      }
      if (arguments_.includes('om_throw')) {
        throw new Error('exec crashed')
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }

    void outbox.maybeReactInbound('om_ticket_target', true)
    await Promise.all([outbox.drainOnce(), outbox.drainOnce()])

    expect(notices.some(n => n.phase === 'reaction' && n.subtype === 'missing_scope')).toBe(true)
    expect(runner.execCalls.some(c => c.includes('--msg-type') && c.includes('interactive'))).toBe(true)

    outbox.reactToEligibleTriggers([
      {
        id: 't_bot',
        source: 'feishu',
        threads: [{ source: 'feishu', id: 'oc_1:om_1' }],
        actor: { source: 'feishu', id: 'b' },
        isOwner: false,
        human: false,
        strength: 'explicit',
        at: nowIso,
        text: 'x',
        channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_1' } },
        meta: { messageId: 'om_1' },
      },
    ], [{ shouldReact: true }])

    const failingClient: ConstructorParameters<typeof FeishuOutbox>[0]['client'] = {
      claimOutbox: async () => {
        throw new Error('bus down')
      },
      settleOutbox: async () => {},
      rpc: async <T = unknown>(): Promise<T> => {
        throw new Error('bus down')
      },
    }
    const failingOutbox = new FeishuOutbox({
      client: failingClient,
      runner,
      appendNotice: async () => {},
      isStopped: () => false,
    })
    await failingOutbox.drainOnce()

    isStopped = true
    await outbox.drainOnce()
  })

  it('covers FeishuPoller startup backfill, thread discovery, topic polling, dedup, and errors', async () => {
    const harness = createTestBusHarness()
    await harness.bus.listen(harness.socketPath)
    activeCleanup.push(async () => {
      await harness.bus.close()
      harness.store.close()
    })
    const client = new BusClient(harness.socketPath)
    const runner = new GapLarkRunner()
    const config = FeishuSourceConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      botOpenId: 'ou_bot',
      backfillWindowHours: 24,
      topicPollIntervalMs: 15_000,
    })
    harness.store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config,
      enabled: true,
    })

    const nowIso = new Date().toISOString()
    harness.store.tickets.save(makeTicket({ id: 'tkt_active', threadId: 'oc_disc:om_root_active', nowIso }))
    harness.store.tickets.save(makeTicket({
      id: 'tkt_recent',
      threadId: 'oc_disc:om_root_recent',
      nowIso,
      ended: { at: nowIso, reason: 'ready', byOwner: false },
    }))
    harness.store.tickets.save(makeTicket({
      id: 'tkt_stopped',
      threadId: 'oc_disc:om_root_stopped',
      nowIso,
      ended: { at: nowIso, reason: 'stopped', byOwner: true },
    }))

    harness.store.threads.save(makeThread({ key: 'feishu:oc_disc:om_root_active', source: 'feishu', id: 'oc_disc:om_root_active', subscriptions: ['tkt_active'], nowIso }))
    harness.store.threads.save(makeThread({ key: 'feishu:oc_disc:om_root_recent', source: 'feishu', id: 'oc_disc:om_root_recent', subscriptions: ['tkt_recent'], nowIso }))
    harness.store.threads.save(makeThread({ key: 'feishu:oc_disc:om_root_stopped', source: 'feishu', id: 'oc_disc:om_root_stopped', subscriptions: ['tkt_stopped'], nowIso }))
    harness.store.threads.save(makeThread({ key: 'feishu:card:1', source: 'feishu', id: 'card:1', subscriptions: [], nowIso }))
    harness.store.threads.save(makeThread({ key: 'other:x:1', source: 'other', id: 'x:1', subscriptions: [], nowIso }))

    const lastBackfillSeconds = Math.floor((Date.now() - 60_000) / 1000)
    await client.setCursor('feishu', {
      lastBackfillAt: String(lastBackfillSeconds),
      seenTopicMessages: {
        'feishu:oc_disc:om_root_active': ['om_root_active', 'om_seen_1'],
      },
    })

    let pollCount = 0
    runner.execHandler = (arguments_) => {
      if (arguments_.includes('--end')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            data: {
              items: [
                {
                  sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
                  message_id: 'om_backfill_1',
                  chat_type: 'p2p',
                  message_type: 'text',
                  content: '{"text":"backfilled"}',
                },
              ],
            },
          }),
          stderr: '',
        }
      }
      pollCount += 1
      if (pollCount === 1) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            items: [
              {
                sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
                message_id: 'om_seen_1',
                root_id: 'om_root_active',
                chat_type: 'group',
                message_type: 'text',
                content: '{"text":"already seen"}',
              },
              {
                sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
                message_id: 'om_topic_new',
                root_id: 'om_root_active',
                chat_type: 'group',
                message_type: 'text',
                content: '{"text":"new topic reply"}',
              },
              {
                sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
                message_id: 'om_other_root',
                root_id: 'om_different',
                chat_type: 'group',
                message_type: 'text',
                content: '{"text":"ignore"}',
              },
            ],
          }),
          stderr: '',
        }
      }
      return { exitCode: 0, stdout: 'not-valid-json', stderr: '' }
    }

    const reacted: Trigger[] = []
    const poller = new FeishuPoller({
      client,
      runner,
      famlrHome: harness.famlrHome,
      config,
      effectiveConfig: () => config,
      updateCursorSerialized: async (updater) => {
        const current = ((await client.getCursor('feishu')) as FeishuCursor | null) ?? {}
        const next = await updater(current)
        if (next) {
          await client.setCursor('feishu', next)
        }
      },
      reactToEligibleTriggers: (triggers) => {
        reacted.push(...triggers)
      },
      isStopped: () => false,
    })

    await poller.runStartupBackfill()
    await Promise.all([poller.pollSubscribedTopicsOnce(), poller.pollSubscribedTopicsOnce()])

    const cursorAfter = (await client.getCursor('feishu')) as FeishuCursor
    expect(cursorAfter.lastBackfillAt).toBeDefined()
    expect(cursorAfter.seenTopicMessages?.['feishu:oc_disc:om_root_active']).toContain('om_topic_new')
    const hasNewTopic = reacted.some(t => t.externalId === 'om_topic_new')
    expect(hasNewTopic).toBe(true)

    const errorConfig = FeishuSourceConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      allowedChats: ['oc_err_scope', 'oc_err_throw'],
    })
    runner.execHandler = (arguments_) => {
      if (arguments_.includes('oc_err_scope')) {
        return {
          exitCode: 1,
          stdout: JSON.stringify({ error: { subtype: 'missing_scope', missing_scopes: ['im:message:readonly'], message: 'missing_scope' } }),
          stderr: '',
        }
      }
      throw new Error('runner crashed')
    }
    const errorPoller = new FeishuPoller({
      client,
      runner,
      famlrHome: harness.famlrHome,
      config: errorConfig,
      effectiveConfig: () => errorConfig,
      updateCursorSerialized: async (updater) => {
        const current = ((await client.getCursor('feishu')) as FeishuCursor | null) ?? {}
        const next = await updater(current)
        if (next) {
          await client.setCursor('feishu', next)
        }
      },
      reactToEligibleTriggers: () => {},
      isStopped: () => false,
    })
    await client.setCursor('feishu', { lastBackfillAt: 'not-a-timestamp' })
    await errorPoller.runStartupBackfill()
    const errorCursor = (await client.getCursor('feishu')) as FeishuCursor
    expect(errorCursor.notices?.some(n => n.subtype === 'missing_scope')).toBe(true)
    expect(errorCursor.notices?.some(n => n.subtype === 'backfill_exception')).toBe(true)

    const brokenPoller = new FeishuPoller({
      client: {
        rpc: async () => {
          throw new Error('rpc failed')
        },
        submitTriggers: async () => ({ results: [] }),
        getCursor: async () => null,
      },
      runner,
      famlrHome: harness.famlrHome,
      config,
      effectiveConfig: () => config,
      updateCursorSerialized: async () => {},
      reactToEligibleTriggers: () => {},
      isStopped: () => false,
    })
    await brokenPoller.runStartupBackfill()
    await brokenPoller.pollSubscribedTopicsOnce()
  })

  it('covers FeishuSourceDaemon identity probe, card policyActions, unexpected consumer exit, and runFeishuSourceCli', async () => {
    const harness = createTestBusHarness()
    await harness.bus.listen(harness.socketPath)
    activeCleanup.push(async () => {
      await harness.bus.close()
      harness.store.close()
    })

    const config = FeishuSourceConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      topicPollIntervalMs: 5000,
    })
    harness.store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config,
      enabled: true,
    })

    const client = new BusClient(harness.socketPath)
    const runner = new GapLarkRunner()
    runner.execHandler = (arguments_) => {
      if (arguments_.includes('/open-apis/bot/v3/info')) {
        return { exitCode: 0, stdout: JSON.stringify({ data: { bot: { open_id: 'ou_detected', app_id: 'cli_detected' } } }), stderr: '' }
      }
      return { exitCode: 0, stdout: JSON.stringify({ messages: [] }), stderr: '' }
    }

    const fatalErrors: Error[] = []
    const daemon = new FeishuSourceDaemon({
      client,
      config,
      famlrHome: harness.famlrHome,
      runner,
      outboxPollMs: 5000,
      onFatalError: (error) => {
        fatalErrors.push(error)
      },
    })

    const startPromise = daemon.start()
    await waitFor(() => runner.spawnCalls.length === 1)
    runner.spawnCalls[0].handle.emitReady(runner.spawnCalls[0].eventKey)
    await waitFor(() => runner.spawnCalls.length === 2)
    runner.spawnCalls[1].handle.emitReady(runner.spawnCalls[1].eventKey)
    await startPromise

    const cachedCursor = (await client.getCursor('feishu')) as FeishuCursor
    expect(cachedCursor.botOpenId).toBe('ou_detected')
    expect(cachedCursor.botAppId).toBe('cli_detected')

    const messageHandle = runner.spawnCalls[0].handle
    const cardHandle = runner.spawnCalls[1].handle

    messageHandle.emitEvent({ sender: { sender_type: 'app', sender_id: { open_id: 'ou_detected' } }, message: { message_id: 'om_echo', chat_id: 'oc_1', chat_type: 'p2p', content: '{"text":"echo"}' } })
    cardHandle.emitEvent({ bad: true })

    const ticket = makeTicket({ id: 'tkt_card_1', threadId: 'oc_1:om_1', nowIso: new Date().toISOString() })
    harness.store.tickets.save(ticket)
    cardHandle.emitEvent({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: 'stop_ticket', ticketId: ticket.id } },
    })
    await waitFor(() => harness.store.tickets.get(ticket.id)?.ended?.reason === 'stopped')

    cardHandle.emitEvent({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: 'retry_ticket', ticketId: ticket.id } },
    })
    const retryableTicket = makeTicket({
      id: 'tkt_retry_ok',
      threadId: 'oc_1:om_1',
      nowIso: new Date().toISOString(),
      ended: { at: new Date().toISOString(), reason: 'ready', byOwner: false },
    })
    harness.store.tickets.save(retryableTicket)
    cardHandle.emitEvent({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: 'retry_ticket', ticketId: retryableTicket.id } },
    })
    await waitFor(() => true)

    messageHandle.emitExit(1, null)
    await waitFor(() => fatalErrors.length === 1)
    expect(fatalErrors[0].message).toContain('exited unexpectedly')

    const failRunner = new GapLarkRunner()
    const failDaemon = new FeishuSourceDaemon({
      client,
      config,
      famlrHome: harness.famlrHome,
      runner: failRunner,
      readyTimeoutMs: 30,
    })
    await expect(failDaemon.start()).rejects.toThrow('Timed out waiting for [event] ready')

    harness.store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: {},
      enabled: false,
    })
    expect(await runFeishuSourceCli(['--socket', harness.socketPath])).toBe(0)

    const binDirectory = path.join(harness.famlrHome, 'cli-bin')
    fs.mkdirSync(binDirectory, { recursive: true })
    const larkBin = path.join(binDirectory, 'lark-cli')
    fs.writeFileSync(
      larkBin,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args[0] === "event" && args[1] === "consume") {',
        String.raw`  process.stderr.write("[event] ready event_key=" + args[2] + "\n");`,
        '  setTimeout(() => process.exit(2), 40);',
        '} else {',
        '  process.stdout.write("{}");',
        '}',
      ].join('\n'),
      { mode: 0o755 },
    )
    harness.store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: { larkCliBin: larkBin, botOpenId: 'ou_bot' },
      enabled: true,
    })
    await expect(runFeishuSourceCli(['--socket', harness.socketPath])).rejects.toThrow('exited unexpectedly')
  })

  it('covers outbox pending reactions, non-permission reaction errors, and mid-drain stop', async () => {
    const harness = createTestBusHarness()
    await harness.bus.listen(harness.socketPath)
    activeCleanup.push(async () => {
      await harness.bus.close()
      harness.store.close()
    })
    const client = new BusClient(harness.socketPath)
    const runner = new GapLarkRunner()
    let isStopped = false

    const outbox = new FeishuOutbox({
      client,
      runner,
      appendNotice: async () => {},
      isStopped: () => isStopped,
    })

    const { promise: reactionGate, resolve: releaseReaction } = Promise.withResolvers<void>()
    let reactionCall = 0
    runner.execHandler = async (arguments_) => {
      if (arguments_.includes('reactions')) {
        reactionCall += 1
        if (reactionCall === 1) {
          await reactionGate
          return { exitCode: 0, stdout: '{}', stderr: '' }
        }
        if (reactionCall === 2) {
          throw new Error('reaction socket error')
        }
        return { exitCode: 1, stdout: '', stderr: 'transient reaction error' }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }

    const inboundReaction = outbox.maybeReactInbound('om_slow', true)
    harness.outbox.send({
      idempotencyKey: 'out-slow-react',
      channel: {
        source: 'feishu',
        thread: { source: 'feishu', id: 'oc_1:om_slow' },
        replyTo: 'om_slow',
        meta: { reactToMessageId: 'om_slow' },
      },
      kind: 'result',
      text: 'done',
      at: new Date().toISOString(),
    })
    const drainPromise = outbox.drainOnce()
    await waitFor(() => reactionCall === 1)
    releaseReaction()
    await Promise.all([inboundReaction, drainPromise])

    // Non-result/non-direct_reply kind skips completion reaction; eligible human trigger reacts
    harness.outbox.send({
      idempotencyKey: 'out-progress-kind',
      ticketId: 'tkt_missing',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_prog' }, replyTo: 'om_prog' },
      kind: 'ack',
      text: 'working',
      at: new Date().toISOString(),
    })
    await outbox.drainOnce()

    outbox.reactToEligibleTriggers([
      {
        id: 't_human',
        source: 'feishu',
        threads: [{ source: 'feishu', id: 'oc_1:om_h1' }],
        actor: { source: 'feishu', id: 'ou_owner' },
        isOwner: true,
        human: true,
        strength: 'explicit',
        at: new Date().toISOString(),
        text: 'hi',
        channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_h1' } },
        meta: { messageId: 'om_h1' },
      },
    ], [{ shouldReact: true }])
    await waitFor(() => reactionCall >= 3)

    // Mid-loop stop
    harness.outbox.send({
      idempotencyKey: 'out-mid-1',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_m1' }, replyTo: 'om_m1' },
      kind: 'result',
      text: '1',
      at: new Date().toISOString(),
    })
    harness.outbox.send({
      idempotencyKey: 'out-mid-2',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_m2' }, replyTo: 'om_m2' },
      kind: 'result',
      text: '2',
      at: new Date().toISOString(),
    })
    runner.execHandler = () => {
      isStopped = true
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }
    await outbox.drainOnce()
    expect(isStopped).toBe(true)
  })

  it('covers poller watermarks, old/invalid threads, stopped loops, and daemon timer + SIGINT shutdown', async () => {
    const harness = createTestBusHarness()
    await harness.bus.listen(harness.socketPath)
    activeCleanup.push(async () => {
      await harness.bus.close()
      harness.store.close()
    })

    const client = new BusClient(harness.socketPath)
    const runner = new GapLarkRunner()
    const config = FeishuSourceConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      chats: { oc_c1: { mode: 'all_messages' } },
      backfillWindowHours: 1,
      topicPollIntervalMs: 25,
    })
    harness.store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config,
      enabled: true,
    })

    const oldIso = new Date(Date.now() - 10 * 3_600_000).toISOString()
    const futureIso = new Date(Date.now() + 10 * 3_600_000).toISOString()
    harness.store.tickets.save(makeTicket({ id: 'tkt_old_ended', threadId: 'oc_c1:om_old', nowIso: oldIso, ended: { at: oldIso, reason: 'ready', byOwner: false } }))
    harness.store.tickets.save(makeTicket({ id: 'tkt_live', threadId: 'oc_c1:om_live', nowIso: oldIso }))
    harness.store.threads.save(makeThread({ key: 'feishu:oc_c1:om_old', source: 'feishu', id: 'oc_c1:om_old', subscriptions: ['tkt_old_ended'], nowIso: oldIso }))
    harness.store.threads.save(makeThread({ key: 'feishu:oc_c1:om_live', source: 'feishu', id: 'oc_c1:om_live', subscriptions: ['tkt_live'], nowIso: futureIso }))

    await client.setCursor('feishu', {
      botOpenId: 'ou_cached_bot',
      botAppId: 'cli_cached_bot',
      lastBackfillAt: futureIso,
    })

    let isPollerStopped = false
    const poller = new FeishuPoller({
      client,
      runner,
      famlrHome: harness.famlrHome,
      config,
      effectiveConfig: () => config,
      updateCursorSerialized: async (updater) => {
        const current = ((await client.getCursor('feishu')) as FeishuCursor | null) ?? {}
        const next = await updater(current)
        if (next) {
          await client.setCursor('feishu', next)
        }
      },
      reactToEligibleTriggers: () => {},
      isStopped: () => isPollerStopped,
    })

    runner.execHandler = () => ({ exitCode: 1, stdout: '', stderr: 'poll err' })
    await poller.pollSubscribedTopicsOnce()
    runner.execHandler = () => ({ exitCode: 0, stdout: JSON.stringify({ items: [] }), stderr: '' })
    await poller.pollSubscribedTopicsOnce()
    // Second poll hits existing watermark branch
    await poller.pollSubscribedTopicsOnce()
    isPollerStopped = true
    await poller.runStartupBackfill()
    await poller.pollSubscribedTopicsOnce()

    // Daemon with cached bot identity + fast outbox & topic timers
    const daemon = new FeishuSourceDaemon({
      client,
      config,
      famlrHome: harness.famlrHome,
      runner,
      outboxPollMs: 25,
    })
    const startPromise = daemon.start()
    await waitFor(() => runner.spawnCalls.length === 1)
    runner.spawnCalls[0].handle.emitReady(runner.spawnCalls[0].eventKey)
    await waitFor(() => runner.spawnCalls.length === 2)
    runner.spawnCalls[1].handle.emitReady(runner.spawnCalls[1].eventKey)
    await startPromise
    await new Promise(resolve => setTimeout(resolve, 60))
    await daemon.stop()

    // runFeishuSourceCli graceful SIGINT shutdown returning 0
    const binDirectory = path.join(harness.famlrHome, 'sigint-bin')
    fs.mkdirSync(binDirectory, { recursive: true })
    const larkBin = path.join(binDirectory, 'lark-cli')
    fs.writeFileSync(
      larkBin,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args[0] === "event" && args[1] === "consume") {',
        String.raw`  process.stderr.write("[event] ready event_key=" + args[2] + "\n");`,
        '  process.stdin.resume();',
        '  process.stdin.on("end", () => process.exit(0));',
        '} else {',
        '  process.stdout.write("{}");',
        '}',
      ].join('\n'),
      { mode: 0o755 },
    )
    harness.store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: { larkCliBin: larkBin, botOpenId: 'ou_bot', topicPollIntervalMs: 0 },
      enabled: true,
    })
    const cliPromise = runFeishuSourceCli(['--socket', harness.socketPath])
    setTimeout(() => {
      process.emit('SIGINT', 'SIGINT')
    }, 120)
    expect(await cliPromise).toBe(0)
  })

  it('covers remaining normalizer, lark-cli, and bot identity probe error branches', async () => {
    const config = FeishuSourceConfigSchema.parse({ ownerOpenId: 'ou_owner', botOpenId: 'ou_bot' })
    const message = normalizeFeishuMessageEvent({
      header: { create_time: '2026-11-28T00:00:00.000Z' },
      sender_id: 'ou_owner',
      message: {
        message_id: 'om_hdr_time',
        chat_id: 'oc_1',
        chat_type: 'p2p',
        thread_id: 'omt_1',
        message_type: 'text',
        content: '{"text":"hi"}',
      },
    }, config)
    expect(message?.meta.feishuThreadId).toBe('omt_1')

    const cardPrompt = normalizeFeishuCardAction({
      header: { event_id: 'evt_p', create_time: 1_700_000_000 },
      operator: { open_id: 'ou_owner' },
      context: { chat_id: 'oc_c', message_id: 'om_c', root_id: 'om_r' },
      value: { prompt: 'run prompt', action: 'custom' },
    }, config)
    expect(cardPrompt?.kind).toBe('trigger')

    const cardEmptyText = normalizeFeishuCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: {} },
    }, config)
    expect(cardEmptyText?.kind).toBe('trigger')

    expect(parseLarkErrorEnvelope({
      exitCode: 1,
      stdout: `${JSON.stringify({ unrelated: true })}\n${JSON.stringify({ code: 999 })}`,
      stderr: '',
    }).code).toBe(999)

    const stoppedRunner = new GapLarkRunner()
    let isStopped = false
    const p = spawnLarkConsumer({
      runner: stoppedRunner,
      eventKey: 'im.message.receive_v1',
      readyTimeoutMs: 1000,
      isStopped: () => isStopped,
      onEvent: async () => {},
      onUnexpectedExit: () => {
        throw new Error('should not be called when stopped')
      },
    })
    const h = stoppedRunner.spawnCalls[0].handle
    h.emitReady('im.message.receive_v1')
    await p
    isStopped = true
    h.emitError(new Error('ignored'))
    h.emitExit(0, null)

    const harness = createTestBusHarness()
    await harness.bus.listen(harness.socketPath)
    activeCleanup.push(async () => {
      await harness.bus.close()
      harness.store.close()
    })
    harness.store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: {},
      enabled: true,
    })
    const client = new BusClient(harness.socketPath)
    const badIdentityRunner = new GapLarkRunner()
    badIdentityRunner.execHandler = (arguments_) => {
      if (arguments_.includes('/open-apis/bot/v3/info')) {
        return { exitCode: 1, stdout: '', stderr: 'no auth' }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }
    const daemon = new FeishuSourceDaemon({
      client,
      config: FeishuSourceConfigSchema.parse({ topicPollIntervalMs: 0 }),
      famlrHome: harness.famlrHome,
      runner: badIdentityRunner,
    })
    const s = daemon.start()
    await waitFor(() => badIdentityRunner.spawnCalls.length === 1)
    badIdentityRunner.spawnCalls[0].handle.emitReady(badIdentityRunner.spawnCalls[0].eventKey)
    await waitFor(() => badIdentityRunner.spawnCalls.length === 2)
    badIdentityRunner.spawnCalls[1].handle.emitReady(badIdentityRunner.spawnCalls[1].eventKey)
    await s
    await daemon.stop()
  })

  it('covers remaining branch paths in outbox, poller, source, and lark-cli', async () => {
    const harness = createTestBusHarness()
    await harness.bus.listen(harness.socketPath)
    activeCleanup.push(async () => {
      await harness.bus.close()
      harness.store.close()
    })
    const client = new BusClient(harness.socketPath)
    const runner = new GapLarkRunner()
    const nowIso = new Date().toISOString()

    // Outbox: permission_denied reaction, ticket meta.reactToMessageId, empty ticket replyTo, string throws
    const ticketMetaReact = makeTicket({ id: 'tkt_meta_react', threadId: 'oc_1:om_mr', nowIso })
    ticketMetaReact.channels = [{ source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_mr' }, meta: { reactToMessageId: 'om_from_meta' } }]
    harness.store.tickets.save(ticketMetaReact)

    const ticketEmptyReply = makeTicket({ id: 'tkt_empty_reply', threadId: 'oc_1:om_er', nowIso })
    ticketEmptyReply.channels = [{ source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_er' }, replyTo: '' }]
    harness.store.tickets.save(ticketEmptyReply)

    harness.outbox.send({
      idempotencyKey: 'out-meta-react',
      ticketId: 'tkt_meta_react',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_mr' }, replyTo: 'om_mr' },
      kind: 'result',
      text: 'ok',
      at: nowIso,
    })
    harness.outbox.send({
      idempotencyKey: 'out-empty-reply',
      ticketId: 'tkt_empty_reply',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_er' }, replyTo: 'om_er' },
      kind: 'result',
      text: 'ok',
      at: nowIso,
    })
    harness.outbox.send({
      idempotencyKey: 'out-empty-ticket-id',
      ticketId: '',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_et' }, replyTo: 'om_et' },
      kind: 'result',
      text: 'ok',
      at: nowIso,
    })
    harness.outbox.send({
      idempotencyKey: 'out-str-throw',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_st' }, replyTo: 'om_st' },
      kind: 'result',
      text: 'ok',
      at: nowIso,
    })

    let reactionIndex = 0
    runner.execHandler = (arguments_) => {
      if (arguments_.includes('reactions')) {
        reactionIndex += 1
        if (reactionIndex === 1) {
          throw new Error('reaction string boom')
        }
        return { exitCode: 1, stdout: '', stderr: 'permission denied' }
      }
      if (arguments_.includes('om_st')) {
        throw new Error('outbox string boom')
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }
    const notices: FeishuNotice[] = []
    const outbox = new FeishuOutbox({
      client,
      runner,
      appendNotice: async (notice) => {
        notices.push(notice)
      },
      isStopped: () => false,
    })
    await outbox.drainOnce()
    expect(notices.some(n => n.subtype === 'permission_denied')).toBe(true)

    // Poller: eligible subscriptions on non-feishu, no-colon, and card threads; empty stdout; chat_id present; generic backfill error; string throws
    const config = FeishuSourceConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      botOpenId: 'ou_bot',
      chats: { oc_p1: { mode: 'all_messages' } },
    })
    harness.store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config,
      enabled: true,
    })
    harness.store.tickets.save(makeTicket({ id: 'tkt_elig', threadId: 'oc_p1:om_p1', nowIso }))
    harness.store.threads.save(makeThread({ key: 'other:elig:1', source: 'other', id: 'elig:1', subscriptions: ['tkt_elig'], nowIso }))
    harness.store.threads.save(makeThread({ key: 'feishu:nocolon', source: 'feishu', id: 'nocolon', subscriptions: ['tkt_elig'], nowIso }))
    harness.store.threads.save(makeThread({ key: 'feishu:card:elig', source: 'feishu', id: 'card:elig', subscriptions: ['tkt_elig'], nowIso }))
    harness.store.threads.save(makeThread({ key: 'feishu:oc_p1:om_p1', source: 'feishu', id: 'oc_p1:om_p1', subscriptions: ['tkt_elig'], nowIso }))

    runner.execHandler = (arguments_) => {
      if (arguments_.includes('--end')) {
        return { exitCode: 1, stdout: '', stderr: 'generic backfill fail' }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          items: [{
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
            message_id: 'om_with_chat',
            root_id: 'om_p1',
            chat_id: 'oc_p1',
            chat_type: 'group',
            message_type: 'text',
            content: '{"text":"with chat_id"}',
          }],
        }),
        stderr: '',
      }
    }
    const poller = new FeishuPoller({
      client,
      runner,
      famlrHome: harness.famlrHome,
      config,
      effectiveConfig: () => config,
      updateCursorSerialized: async (updater) => {
        const current = ((await client.getCursor('feishu')) as FeishuCursor | null) ?? {}
        const next = await updater(current)
        if (next) {
          await client.setCursor('feishu', next)
        }
      },
      reactToEligibleTriggers: () => {},
      isStopped: () => false,
    })
    await poller.runStartupBackfill()
    await poller.pollSubscribedTopicsOnce()

    // Empty stdout topic poll & string throw on backfill/poll
    runner.execHandler = () => ({ exitCode: 0, stdout: '', stderr: '' })
    await poller.pollSubscribedTopicsOnce()

    const stringThrowPoller = new FeishuPoller({
      client: {
        rpc: async () => {
          throw new Error('rpc string fail')
        },
        submitTriggers: async () => ({ results: [] }),
        getCursor: async () => {
          throw new Error('cursor string fail')
        },
      },
      runner: {
        exec: async () => {
          throw new Error('exec string fail')
        },
        spawnConsume: runner.spawnConsume.bind(runner),
      },
      famlrHome: harness.famlrHome,
      config,
      effectiveConfig: () => config,
      updateCursorSerialized: async () => {
        throw new Error('update string fail')
      },
      reactToEligibleTriggers: () => {},
      isStopped: () => false,
    })
    await stringThrowPoller.runStartupBackfill()
    await stringThrowPoller.pollSubscribedTopicsOnce()

    // lark-cli: downloadMessageResource success with sizeBytes, stdout-only error, empty error, string throw, bad resourceType, non-Error onEvent
    runner.execHandler = () => ({ exitCode: 0, stdout: '{}', stderr: '' })
    const okSized = await downloadMessageResource({
      runner,
      attachment: {
        kind: 'file',
        fileName: 'ok.txt',
        sizeBytes: 128,
        sourceMeta: { messageId: 'om_ok', fileKey: 'fk_ok', resourceType: 'file' },
      },
      famlrHome: harness.famlrHome,
    })
    expect(okSized.sizeBytes).toBe(128)
    expect(okSized.localPath).toBeDefined()

    runner.execHandler = () => ({ exitCode: 1, stdout: 'stdout err', stderr: '' })
    const stdoutErrorDl = await downloadMessageResource({
      runner,
      attachment: { kind: 'file', sourceMeta: { messageId: 'om_e1', fileKey: 'fk_e1', resourceType: 'file' } },
      famlrHome: harness.famlrHome,
    })
    expect(stdoutErrorDl.downloadError).toBe('stdout err')

    runner.execHandler = () => ({ exitCode: 4, stdout: '', stderr: '' })
    const emptyErrorDl = await downloadMessageResource({
      runner,
      attachment: { kind: 'file', sourceMeta: { messageId: 'om_e2', fileKey: 'fk_e2', resourceType: 'file' } },
      famlrHome: harness.famlrHome,
    })
    expect(emptyErrorDl.downloadError).toBe('exit_code_4')

    runner.execHandler = () => {
      throw new Error('dl string error')
    }
    const stringErrorDl = await downloadMessageResource({
      runner,
      attachment: { kind: 'file', sourceMeta: { messageId: 'om_e3', fileKey: 'fk_e3', resourceType: 'file' } },
      famlrHome: harness.famlrHome,
    })
    expect(stringErrorDl.downloadError).toBe('dl string error')

    const enrichedBad = await enrichTriggerAttachments(runner, harness.famlrHome, {
      id: 't_bad_att',
      source: 'feishu',
      threads: [{ source: 'feishu', id: 'oc_1:om_1' }],
      actor: { source: 'feishu', id: 'ou_owner' },
      isOwner: true,
      human: true,
      strength: 'explicit',
      at: nowIso,
      text: 'hi',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_1' } },
      meta: {
        attachments: [
          { messageId: 'om_1', fileKey: 'fk_1', resourceType: 'audio', sizeBytes: 'bad' },
        ],
      },
    })
    expect(enrichedBad.meta.attachments).toEqual([])

    const nullExitRunner = new GapLarkRunner()
    const nullExitPromise = spawnLarkConsumer({
      runner: nullExitRunner,
      eventKey: 'im.message.receive_v1',
      readyTimeoutMs: 1000,
      isStopped: () => false,
      onEvent: async () => {
        throw new Error('string handler error')
      },
      onUnexpectedExit: () => {},
    })
    nullExitRunner.spawnCalls[0].handle.emitExit(null, null)
    await expect(nullExitPromise).rejects.toThrow('exit=null')

    // Source: default famlrHome, identity empty {}, identity root open_id
    const defaultHomeDaemon = new FeishuSourceDaemon({
      client,
      config: FeishuSourceConfigSchema.parse({ topicPollIntervalMs: 0 }),
      runner,
    })
    runner.execHandler = (arguments_) => {
      if (arguments_.includes('/open-apis/bot/v3/info')) {
        return { exitCode: 0, stdout: '{}', stderr: '' }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }
    const ds = defaultHomeDaemon.start()
    await waitFor(() => runner.spawnCalls.length === 1)
    runner.spawnCalls[0].handle.emitReady(runner.spawnCalls[0].eventKey)
    await waitFor(() => runner.spawnCalls.length === 2)
    runner.spawnCalls[1].handle.emitReady(runner.spawnCalls[1].eventKey)
    await ds
    await defaultHomeDaemon.stop()
  })

  it('covers final branch edges: PATH empty segment, SIGKILL exit, double SIGINT, senderName, root.value, and no-colon backfill', async () => {
    const harness = createTestBusHarness()
    await harness.bus.listen(harness.socketPath)
    activeCleanup.push(async () => {
      await harness.bus.close()
      harness.store.close()
    })

    // normalizer: senderName & root.value
    const config = FeishuSourceConfigSchema.parse({ ownerOpenId: 'ou_owner', botOpenId: 'ou_bot' })
    const namedMessage = normalizeFeishuMessageEvent({
      sender: { name: 'Alice', sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'om_named', chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: '{"text":"hi"}' },
    }, config)
    expect(namedMessage?.actor.name).toBe('Alice')

    const rootValueCard = normalizeFeishuCardAction({
      operator: { open_id: 'ou_owner' },
      value: { action: 'stop_ticket', ticketId: 'tkt_rv' },
    }, config)
    expect(rootValueCard?.kind).toBe('stop_ticket')

    // lark-cli: PATH with empty segment + SIGKILL null exitCode + double failBeforeReady
    const binDirectory = path.join(harness.famlrHome, 'kill-bin')
    fs.mkdirSync(binDirectory, { recursive: true })
    const killBin = path.join(binDirectory, 'kill-lark')
    fs.writeFileSync(
      killBin,
      [
        '#!/usr/bin/env node',
        'process.kill(process.pid, "SIGKILL");',
      ].join('\n'),
      { mode: 0o755 },
    )
    const previousPath = process.env.PATH
    process.env.PATH = `:${binDirectory}${path.delimiter}${previousPath ?? ''}`
    try {
      const killRunner = createDefaultLarkRunner('kill-lark')
      const killResult = await killRunner.exec(['test'])
      expect(killResult.exitCode).toBe(1)
    }
    finally {
      process.env.PATH = previousPath
    }

    const doubleFailRunner = new GapLarkRunner()
    const doubleFailPromise = spawnLarkConsumer({
      runner: doubleFailRunner,
      eventKey: 'im.message.receive_v1',
      readyTimeoutMs: 1000,
      isStopped: () => false,
      onEvent: async () => {},
      onUnexpectedExit: () => {},
    })
    doubleFailRunner.spawnCalls[0].handle.emitError(new Error('first'))
    doubleFailRunner.spawnCalls[0].handle.emitExit(1, null)
    await expect(doubleFailPromise).rejects.toThrow('first')

    // poller: no-colon thread discovery + empty stdout backfill + item with chat_id
    const client = new BusClient(harness.socketPath)
    const nowIso = new Date().toISOString()
    harness.store.threads.save(makeThread({ key: 'feishu:oc_nocolon_chat', source: 'feishu', id: 'oc_nocolon_chat', subscriptions: [], nowIso }))
    const runner = new GapLarkRunner()
    let backfillCall = 0
    runner.execHandler = () => {
      backfillCall += 1
      if (backfillCall === 1) {
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          messages: [{
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
            message_id: 'om_bf_chat',
            chat_id: 'oc_nocolon_chat',
            chat_type: 'p2p',
            message_type: 'text',
            content: '{"text":"bf"}',
          }],
        }),
        stderr: '',
      }
    }
    const poller = new FeishuPoller({
      client,
      runner,
      famlrHome: harness.famlrHome,
      config,
      effectiveConfig: () => config,
      updateCursorSerialized: async () => {},
      reactToEligibleTriggers: () => {},
      isStopped: () => false,
    })
    await poller.runStartupBackfill()
    await poller.runStartupBackfill()

    // runFeishuSourceCli with FAMLR_SOCKET env + no ownerOpenId in source config + double SIGINT
    const larkBin = path.join(binDirectory, 'lark-cli')
    fs.writeFileSync(
      larkBin,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args[0] === "event" && args[1] === "consume") {',
        String.raw`  process.stderr.write("[event] ready event_key=" + args[2] + "\n");`,
        '  process.stdin.resume();',
        '  process.stdin.on("end", () => process.exit(0));',
        '} else {',
        '  process.stdout.write("{}");',
        '}',
      ].join('\n'),
      { mode: 0o755 },
    )
    harness.store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: { larkCliBin: larkBin, botOpenId: 'ou_bot', topicPollIntervalMs: 0 },
      enabled: true,
    })
    const previousSocket = process.env.FAMLR_SOCKET
    const previousHome = process.env.FAMLR_HOME
    process.env.FAMLR_SOCKET = harness.socketPath
    delete process.env.FAMLR_HOME
    try {
      const cliPromise = runFeishuSourceCli([])
      setTimeout(() => {
        process.emit('SIGINT', 'SIGINT')
        process.emit('SIGINT', 'SIGINT')
      }, 120)
      expect(await cliPromise).toBe(0)
    }
    finally {
      if (previousSocket === undefined) {
        delete process.env.FAMLR_SOCKET
      }
      else {
        process.env.FAMLR_SOCKET = previousSocket
      }
      if (previousHome !== undefined) {
        process.env.FAMLR_HOME = previousHome
      }
    }
  }, 15_000)

  it('covers outbox missing-ticket lookup, pending reaction await, daemon appendNotice, and FAMLR_HOME socket fallback', async () => {
    const harness = createTestBusHarness()
    await harness.bus.listen(harness.socketPath)
    activeCleanup.push(async () => {
      await harness.bus.close()
      harness.store.close()
    })
    const client = new BusClient(harness.socketPath)
    const runner = new GapLarkRunner()

    // Outbox: missing ticket RPC catch + pending reaction await
    const { promise: gate, resolve: releaseGate } = Promise.withResolvers<void>()
    let hasReactStarted = false
    runner.execHandler = async (arguments_) => {
      if (arguments_.includes('reactions')) {
        hasReactStarted = true
        await gate
        return { exitCode: 0, stdout: '{}', stderr: '' }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }
    const outbox = new FeishuOutbox({
      client,
      runner,
      appendNotice: async () => {},
      isStopped: () => false,
    })
    const pReact = outbox.maybeReactInbound('om_await_pending', true)
    await waitFor(() => hasReactStarted)
    harness.outbox.send({
      idempotencyKey: 'out-await-pending',
      ticketId: 'tkt_nonexistent_id',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_await_pending' }, replyTo: 'om_await_pending' },
      kind: 'result',
      text: 'done',
      at: new Date().toISOString(),
    })
    const pDrain = outbox.drainOnce()
    await waitFor(() => runner.execCalls.some(c => c.includes('om_await_pending')))
    setTimeout(releaseGate, 30)
    await Promise.all([pReact, pDrain])

    // lark-cli: PATH miss fallback + stderr data chunk
    const missingInPathRunner = createDefaultLarkRunner('nonexistent-cmd-in-path-xyz')
    await expect(missingInPathRunner.exec(['--version'])).rejects.toThrow()

    const stderrBin = path.join(harness.famlrHome, 'stderr-lark.mjs')
    fs.writeFileSync(
      stderrBin,
      'process.stderr.write("stderr-chunk"); process.exit(1);\n',
      { mode: 0o755 },
    )
    const stderrResult = await createDefaultLarkRunner(process.execPath).exec([stderrBin])
    expect(stderrResult.stderr).toBe('stderr-chunk')

    // Daemon: appendNotice via missing_scope reaction + root open_id bot identity + existing notices
    harness.store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: {},
      enabled: true,
    })
    await client.setCursor('feishu', {
      notices: [{ at: new Date().toISOString(), phase: 'backfill', subtype: 'x', message: 'prev' }],
    })
    runner.execHandler = (arguments_) => {
      if (arguments_.includes('/open-apis/bot/v3/info')) {
        return { exitCode: 0, stdout: JSON.stringify({ open_id: 'ou_root_only' }), stderr: '' }
      }
      if (arguments_.includes('reactions')) {
        return { exitCode: 1, stdout: JSON.stringify({ error: { subtype: 'missing_scope', message: 'missing_scope' } }), stderr: '' }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }
    const daemon = new FeishuSourceDaemon({
      client,
      config: FeishuSourceConfigSchema.parse({ topicPollIntervalMs: 0 }),
      famlrHome: harness.famlrHome,
      runner,
      outboxPollMs: 20,
    })
    const startP = daemon.start()
    await waitFor(() => runner.spawnCalls.length === 1)
    runner.spawnCalls[0].handle.emitReady(runner.spawnCalls[0].eventKey)
    await waitFor(() => runner.spawnCalls.length === 2)
    runner.spawnCalls[1].handle.emitReady(runner.spawnCalls[1].eventKey)
    await startP

    runner.spawnCalls[0].handle.emitEvent({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: { message_id: 'om_notice_trigger', chat_id: 'oc_dm_n', chat_type: 'p2p', message_type: 'text', content: '{"text":"hi"}' },
    })
    await waitFor(() => runner.execCalls.some(c => c.includes('reactions') && c.some(argument => argument.includes('om_notice_trigger'))))
    // Second result outbox row after reactionsDisabled = true
    harness.outbox.send({
      idempotencyKey: 'out-after-disabled',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1:om_dis' }, replyTo: 'om_dis' },
      kind: 'result',
      text: 'after disabled',
      at: new Date().toISOString(),
    })
    await waitFor(() => runner.execCalls.some(c => c.includes('om_dis')))
    await daemon.stop()

    // spawnLarkConsumer: >50 stderr lines + second [event] ready after settled
    const noisyRunner = new GapLarkRunner()
    const noisyPromise = spawnLarkConsumer({
      runner: noisyRunner,
      eventKey: 'im.message.receive_v1',
      readyTimeoutMs: 1000,
      isStopped: () => false,
      onEvent: async () => {},
      onUnexpectedExit: () => {},
    })
    const noisyHandle = noisyRunner.spawnCalls[0].handle
    for (let index = 0; index < 52; index += 1) {
      noisyHandle.emitStderr(`line-${index}`)
    }
    noisyHandle.emitReady('im.message.receive_v1')
    await noisyPromise
    noisyHandle.emitReady('im.message.receive_v1')
    noisyHandle.kill('SIGTERM')

    // runFeishuSourceCli([]) using FAMLR_HOME/famlr.sock when disabled
    harness.store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: {},
      enabled: false,
    })
    const previousSocket = process.env.FAMLR_SOCKET
    const previousHome = process.env.FAMLR_HOME
    const previousUserHome = process.env.HOME
    delete process.env.FAMLR_SOCKET
    process.env.FAMLR_HOME = harness.famlrHome
    try {
      expect(await runFeishuSourceCli([])).toBe(0)
      delete process.env.FAMLR_HOME
      delete process.env.HOME
      await expect(runFeishuSourceCli([])).rejects.toThrow()
    }
    finally {
      if (previousSocket !== undefined) {
        process.env.FAMLR_SOCKET = previousSocket
      }
      if (previousHome === undefined) {
        delete process.env.FAMLR_HOME
      }
      else {
        process.env.FAMLR_HOME = previousHome
      }
      if (previousUserHome !== undefined) {
        process.env.HOME = previousUserHome
      }
    }

    // runFeishuSourceCli with no policyVersions saved -> policyEntry === null
    const noPolicyHome = makeTemporaryDirectory('famlr-nopolicy-')
    const noPolicyStore = openSqliteStore(path.join(noPolicyHome, 'state.db'))
    const noPolicySocket = path.join(noPolicyHome, 'famlr.sock')
    const noPolicyOutbox = new DurableOutbox(noPolicyStore)
    const noPolicyBus = new BusServer({
      store: noPolicyStore,
      outbox: noPolicyOutbox,
      engine: new Engine({
        repo: noPolicyStore,
        policy: {
          sourceMode: () => 'auto',
          policyRevision: () => 0,
          isOwner: () => true,
          canControlTicket: () => true,
          resolveScope: () => ({ listened: true, observed: false, row: 'direct' }),
          gate: () => ({ allow: true, mode: 'auto' }),
          admitsInferred: () => false,
          revalidate: () => ({ ok: true }),
          isPaused: () => false,
          maxConcurrentExecutors: () => 1,
        },
        assessor: { enqueue() {}, cancel() {} },
        executor: { startTicket() {}, deliverInputs() {}, stopTicket() {}, resumeTicket() {} },
        outbox: noPolicyOutbox,
      }),
      policyView: () => buildPolicyView(PolicyConfigSchema.parse({}), new Map()),
    })
    await noPolicyBus.listen(noPolicySocket)
    activeCleanup.push(async () => {
      await noPolicyBus.close()
      noPolicyStore.close()
    })
    noPolicyStore.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: { larkCliBin: path.join(harness.famlrHome, 'nonexistent-bin'), botOpenId: 'ou_bot' },
      enabled: true,
    })
    await expect(runFeishuSourceCli(['--socket', noPolicySocket])).rejects.toThrow()

    // Direct execution of src/sources/feishu.ts (enabled: true -> exit 1, enabled: false -> exit 0)
    const execFileAsync = promisify(execFile)
    const feishuEntry = path.resolve('src/sources/feishu.ts')
    await expect(execFileAsync(process.execPath, [feishuEntry, '--socket', noPolicySocket])).rejects.toThrow()

    noPolicyStore.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config: {},
      enabled: false,
    })
    const directResult = await execFileAsync(process.execPath, [feishuEntry, '--socket', noPolicySocket])
    expect(directResult.stderr).toBe('')
  })
})
