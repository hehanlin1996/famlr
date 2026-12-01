import type { LarkCommandResult, LarkConsumeHandle, LarkRunner } from '../../src/sources/feishu.ts'
import type { SourceRecord } from '../../src/store/index.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { BusServer } from '../../src/bus/server.ts'
import { buildPolicyView, Engine } from '../../src/core/index.ts'
import { feishuSourceAdapter } from '../../src/sources/feishu-policy.ts'
import {
  FEISHU_MEDIA_PRE_DOWNLOAD_LIMIT_BYTES,
  FeishuSourceConfigSchema,
  FeishuSourceDaemon,
  normalizeFeishuCardAction,
  normalizeFeishuMessageEvent,
} from '../../src/sources/feishu.ts'
import { DurableOutbox, openSqliteStore, PolicyConfigSchema } from '../../src/store/index.ts'

class FakeConsumeHandle implements LarkConsumeHandle {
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

  emitEvent(payload: unknown): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.stdout.end()
    this.stderr.end()
    for (const listener of this.exitListeners.splice(0)) {
      listener(0, signal ?? 'SIGTERM')
    }
    return true
  }
}

class MockLarkRunner implements LarkRunner {
  readonly execCalls: string[][] = []
  readonly spawnCalls: Array<{ eventKey: string, arguments_: string[], handle: FakeConsumeHandle }> = []
  execHandler: (arguments_: string[], options?: { cwd?: string }) => Promise<LarkCommandResult> | LarkCommandResult = () => ({
    exitCode: 0,
    stdout: JSON.stringify({ messages: [] }),
    stderr: '',
  })

  async exec(arguments_: string[], options?: { cwd?: string }): Promise<LarkCommandResult> {
    this.execCalls.push(arguments_)
    return this.execHandler(arguments_, options)
  }

  spawnConsume(eventKey: string, arguments_: string[]): LarkConsumeHandle {
    const handle = new FakeConsumeHandle()
    this.spawnCalls.push({ eventKey, arguments_, handle })
    return handle
  }
}

const temporaryDirectories: string[] = []
const activeCleanup: Array<() => Promise<void>> = []

function makeTemporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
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

afterEach(async () => {
  for (const cleanup of activeCleanup.splice(0)) {
    await cleanup()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('e2e Feishu normalization, policy, and daemon loop', () => {
  it('normalizes all Feishu message types, rich posts, media attachments, card actions, and policy admission', () => {
    const config = FeishuSourceConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      botOpenId: 'ou_bot',
      botAppId: 'cli_bot',
      chats: {
        oc_all: { mode: 'all_messages', name: 'All' },
        oc_mention: { mode: 'mention_only', name: 'Mention' },
      },
    })

    // Self-echo / bot filtering
    expect(normalizeFeishuMessageEvent({
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_bot', app_id: 'cli_bot' } },
      message: { message_id: 'om_self', chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: '{"text":"echo"}' },
    }, config)).toBeUndefined()

    // Post message with mention + reply parent + numeric seconds timestamp
    const postTrigger = normalizeFeishuMessageEvent({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: {
        message_id: 'om_post',
        chat_id: 'oc_mention',
        chat_type: 'group',
        root_id: 'om_root',
        parent_id: 'om_parent',
        create_time: 1_700_000_000,
        message_type: 'post',
        content: JSON.stringify({
          zh_cn: {
            title: 'Weekly Update',
            content: [[{ tag: 'text', text: 'Check this' }, { tag: 'at', user_id: 'ou_bot', user_name: 'famlr' }]],
          },
        }),
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'famlr' }],
      },
    }, config)
    expect(postTrigger?.addressed).toBe('mention')
    expect(postTrigger?.text).toContain('Weekly Update')

    // File (<20MB) and large file (>=20MB) + sticker + audio + interactive
    for (const [messageType, content] of [
      ['image', JSON.stringify({ image_key: 'img_1' })],
      ['file', JSON.stringify({ file_key: 'file_small', file_name: 'notes.txt', file_size: 1024 })],
      ['file', JSON.stringify({ file_key: 'file_big', file_name: 'dump.bin', file_size: FEISHU_MEDIA_PRE_DOWNLOAD_LIMIT_BYTES + 10 })],
      ['audio', JSON.stringify({ file_key: 'aud_1', duration: 3200 })],
      ['sticker', JSON.stringify({ file_key: 'stk_1' })],
      ['interactive', JSON.stringify({ title: 'Card Title', elements: [[{ tag: 'text', text: 'Card body' }]] })],
      ['share_chat', JSON.stringify({ chat_id: 'oc_shared' })],
    ] as const) {
      const normalized = normalizeFeishuMessageEvent({
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: `om_${messageType}`,
          chat_id: 'oc_p2p',
          chat_type: 'p2p',
          create_time: '2026-11-28T10:00:00.000Z',
          message_type: messageType,
          content,
        },
      }, config)
      expect(normalized).toBeDefined()
    }

    // Card actions (owner vs non-owner)
    const ownerCard = normalizeFeishuCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_p2p', open_message_id: 'om_card' },
      action: { value: { action: 'stop_ticket', ticketId: 'tkt_1' } },
    }, config)
    expect(ownerCard?.kind).toBe('stop_ticket')

    const strangerCard = normalizeFeishuCardAction({
      operator: { open_id: 'ou_stranger' },
      context: { open_chat_id: 'oc_p2p', open_message_id: 'om_card' },
      action: { value: { action: 'stop_ticket', ticketId: 'tkt_1' } },
    }, config)
    expect(strangerCard?.kind).toBe('stop_ticket')

    // Policy admission via feishuSourceAdapter
    const basePolicy = PolicyConfigSchema.parse({ ownerOpenId: 'ou_owner' })
    const feishuRecord: SourceRecord = {
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config,
      enabled: true,
    }
    const policyView = buildPolicyView(
      basePolicy,
      new Map([[feishuRecord.id, feishuRecord]]),
    )
    expect(policyView.isOwner({ source: 'feishu', id: 'ou_owner' })).toBe(true)
    expect(feishuSourceAdapter.sourceId).toBe('feishu')
  })

  it('runs FeishuSourceDaemon end-to-end with BusServer for inbound events, attachments, reactions, and outbox', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-e2e-feishu-')
    const store = openSqliteStore(path.join(famlrHome, 'state.db'))
    const socketPath = path.join(famlrHome, 'famlr.sock')
    const config = FeishuSourceConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      botOpenId: 'ou_bot',
      larkCliProfile: 'cli_test',
      chats: { oc_group: { mode: 'all_messages', name: 'Ops' } },
    })
    store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      mode: 'auto',
      config,
      enabled: true,
    })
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
    await bus.listen(socketPath)
    activeCleanup.push(async () => {
      await bus.close()
      store.close()
    })

    const runner = new MockLarkRunner()
    runner.execHandler = (arguments_, options) => {
      if (arguments_.includes('+messages-resources-download')) {
        const outIndex = arguments_.indexOf('--output')
        if (outIndex !== -1 && arguments_[outIndex + 1] !== undefined) {
          const targetPath = path.resolve(options?.cwd ?? famlrHome, arguments_[outIndex + 1])
          fs.mkdirSync(path.dirname(targetPath), { recursive: true })
          fs.writeFileSync(targetPath, 'png-bytes', 'utf8')
        }
        return { exitCode: 0, stdout: '{}', stderr: '' }
      }
      if (arguments_.includes('+messages-send') || arguments_.includes('+messages-reply')) {
        return { exitCode: 0, stdout: JSON.stringify({ message_id: 'om_sent_1' }), stderr: '' }
      }
      if (arguments_.includes('+messages-reactions-create')) {
        return { exitCode: 0, stdout: '{}', stderr: '' }
      }
      return { exitCode: 0, stdout: JSON.stringify({ messages: [] }), stderr: '' }
    }

    const client = new BusClient(socketPath)
    const daemon = new FeishuSourceDaemon({
      client,
      config,
      famlrHome,
      runner,
      outboxPollMs: 40,
    })

    const startPromise = daemon.start()
    await waitFor(() => runner.spawnCalls.length > 0)
    runner.spawnCalls[0].handle.emitReady(runner.spawnCalls[0].eventKey)
    await waitFor(() => runner.spawnCalls.length === 2)
    runner.spawnCalls[1].handle.emitReady(runner.spawnCalls[1].eventKey)
    await startPromise
    activeCleanup.unshift(async () => daemon.stop())

    const messageHandle = runner.spawnCalls.find(item => item.eventKey === 'im.message.receive_v1')!.handle
    const cardHandle = runner.spawnCalls.find(item => item.eventKey === 'card.action.trigger')!.handle

    messageHandle.emitEvent({
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
        message: {
          message_id: 'om_img_1',
          chat_id: 'oc_group',
          chat_type: 'group',
          message_type: 'image',
          content: JSON.stringify({ image_key: 'img_key_1' }),
        },
      },
    })

    await waitFor(() => store.query.triggers({ source: 'feishu' }).items.length > 0)

    cardHandle.emitEvent({
      event: {
        operator: { open_id: 'ou_owner' },
        context: { open_chat_id: 'oc_group', open_message_id: 'om_img_1' },
        action: { value: { action: 'followup', ticketId: 'tkt_1', text: 'continue' } },
      },
    })

    outbox.send({
      idempotencyKey: 'e2e-feishu-out-1',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_group:om_img_1' }, replyTo: 'om_img_1' },
      kind: 'result',
      text: 'All checks passed',
      at: new Date().toISOString(),
    })

    await waitFor(() => runner.execCalls.some(call => call.includes('+messages-reply') || call.includes('+messages-send')))
    expect(runner.execCalls.some(call => call.includes('+messages-resources-download'))).toBe(true)
  })
})
