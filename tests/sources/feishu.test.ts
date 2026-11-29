import type { AssessorPort, ExecutorPort } from '../../src/core/index.ts'
import type { LarkCommandResult, LarkConsumeHandle, LarkRunner } from '../../src/sources/feishu.ts'
import type { SourceRecord } from '../../src/store/index.ts'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { BusServer } from '../../src/bus/server.ts'
import { buildPolicyView, Engine, key, threadKey } from '../../src/core/index.ts'
import {
  downloadMessageResource,
  FEISHU_MEDIA_PRE_DOWNLOAD_LIMIT_BYTES,
  FeishuSourceConfigSchema,
  FeishuSourceDaemon,
  normalizeFeishuCardAction,
  normalizeFeishuMessageEvent,
} from '../../src/sources/feishu.ts'
import {
  DurableOutbox,
  openSqliteStore,
  PolicyConfigSchema,

} from '../../src/store/index.ts'

class FakeConsumeHandle implements LarkConsumeHandle {
  private readonly exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
  private readonly errorListeners: Array<(error: Error) => void> = []
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin = new PassThrough()
  readonly signals: Array<NodeJS.Signals | undefined> = []
  stdinEnded = false

  constructor() {
    this.stdin.on('finish', () => {
      this.stdinEnded = true
    })
  }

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

  emit(event: 'exit', code: number | null, signal: NodeJS.Signals | null): void {
    if (event === 'exit') {
      for (const listener of this.exitListeners.splice(0)) {
        listener(code, signal)
      }
    }
  }

  emitReady(eventKey: string): void {
    this.stderr.write(`[event] ready event_key=${eventKey}\n`)
  }

  emitEvent(payload: unknown): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.signals.push(signal)
    this.stdout.end()
    this.stderr.end()
    this.emit('exit', 0, signal ?? 'SIGTERM')
    return true
  }
}

class MockLarkRunner implements LarkRunner {
  readonly execCalls: string[][] = []
  readonly spawnCalls: Array<{ eventKey: string, args: string[], handle: FakeConsumeHandle }> = []
  execHandler: (arguments_: string[]) => Promise<LarkCommandResult> | LarkCommandResult = () => ({
    exitCode: 0,
    stdout: JSON.stringify({ messages: [] }),
    stderr: '',
  })

  async exec(arguments_: string[]): Promise<LarkCommandResult> {
    this.execCalls.push(arguments_)
    return this.execHandler(arguments_)
  }

  spawnConsume(eventKey: string, arguments_: string[]): LarkConsumeHandle {
    const handle = new FakeConsumeHandle()
    this.spawnCalls.push({ eventKey, args: arguments_, handle })
    queueMicrotask(() => handle.emitReady(eventKey))
    return handle
  }
}

function makeTestEnvironment() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-feishu-test-'))
  const databasePath = path.join(directory, 'famlr.db')
  const socketPath = path.join(os.tmpdir(), `famlr-feishu-${randomUUID().slice(0, 8)}.sock`)

  const store = openSqliteStore(databasePath)
  const outbox = new DurableOutbox(store)
  const policy = PolicyConfigSchema.parse({ ownerOpenId: 'ou_owner' })
  store.policyVersions.save(policy, 'test')

  const assessor: AssessorPort = {
    enqueue() {},
    cancel() {},
  }
  const executor: ExecutorPort = {
    startTicket() {},
    deliverInputs() {},
    stopTicket() {},
    resumeTicket() {},
  }

  const getPolicyView = () => {
    const currentPolicy = store.policyVersions.current()?.value ?? policy
    const sources = new Map<string, SourceRecord>(store.sources.list().map(s => [s.id, s]))
    return buildPolicyView(currentPolicy, sources)
  }

  const engine = new Engine({
    repo: store,
    policy: {
      sourceMode: s => getPolicyView().sourceMode(s),
      policyRevision: () => getPolicyView().policyRevision(),
      isOwner: a => getPolicyView().isOwner(a),
      canControlTicket: (a, t) => getPolicyView().canControlTicket(a, t),
      resolveScope: (s, m) => getPolicyView().resolveScope(s, m),
      gate: (t, c) => getPolicyView().gate(t, c),
      admitsInferred: r => getPolicyView().admitsInferred(r),
      revalidate: (m, a) => getPolicyView().revalidate(m, a),
      isPaused: () => getPolicyView().isPaused(),
      maxConcurrentExecutors: () => getPolicyView().maxConcurrentExecutors(),
    },
    assessor,
    executor,
    outbox,
  })

  return { directory, socketPath, store, outbox, engine, getPolicyView }
}

describe('feishu source', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const function_ = cleanups.pop()!
      await function_()
    }
  })

  it('normalizeFeishuMessageEvent drops bot self-echoes, enforces ownerOpenId, and derives thread id', () => {
    const config = FeishuSourceConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      botOpenId: 'ou_bot',
      botAppId: 'cli_bot_app',
      allowedChats: ['oc_chat_1'],
    })

    // 1. External bot passes through with human: false (filtered at PolicyView allowedBots gate, not Source)
    const externalBotTrigger = normalizeFeishuMessageEvent(
      {
        event: {
          sender: { sender_id: { open_id: 'ou_other_bot', app_id: 'cli_other_bot' }, sender_type: 'app' },
          message: {
            message_id: 'om_1',
            chat_id: 'oc_chat_1',
            chat_type: 'group',
            message_type: 'text',
            content: '{"text":"CI failed"}',
            create_time: '1700000000000',
          },
        },
      },
      config,
    )
    expect(externalBotTrigger).toBeDefined()
    expect(externalBotTrigger!.human).toBe(false)
    expect(externalBotTrigger!.isOwner).toBe(false)

    // 2. sender_id === botOpenId is dropped even if sender_type is user
    expect(
      normalizeFeishuMessageEvent(
        {
          event: {
            sender: { sender_id: { open_id: 'ou_bot' }, sender_type: 'user' },
            message: {
              message_id: 'om_2',
              chat_id: 'oc_chat_1',
              message_type: 'text',
              content: '{"text":"echo"}',
              create_time: '1700000000000',
            },
          },
        },
        config,
      ),
    ).toBeUndefined()

    // 3. sender_id === botAppId is dropped
    expect(
      normalizeFeishuMessageEvent(
        {
          event: {
            sender: { sender_id: { open_id: 'cli_bot_app' }, sender_type: 'user' },
            message: {
              message_id: 'om_3',
              chat_id: 'oc_chat_1',
              message_type: 'text',
              content: '{"text":"echo"}',
              create_time: '1700000000000',
            },
          },
        },
        config,
      ),
    ).toBeUndefined()

    // 4. Non-owner user in allowedChats gets isOwner: false and thread = chatId:rootId
    const nonOwnerTrigger = normalizeFeishuMessageEvent(
      {
        event: {
          sender: { sender_id: { open_id: 'ou_colleague' }, sender_type: 'user' },
          message: {
            message_id: 'om_reply_1',
            root_id: 'om_root_1',
            chat_id: 'oc_chat_1',
            chat_type: 'group',
            message_type: 'text',
            content: '{"text":"hello team"}',
            create_time: '1700000001000',
          },
        },
      },
      config,
    )
    expect(nonOwnerTrigger).toBeDefined()
    expect(nonOwnerTrigger!.source).toBe('feishu')
    expect(nonOwnerTrigger!.id).toBe(key('feishu', 'om_reply_1'))
    expect(nonOwnerTrigger!.isOwner).toBe(false)
    expect(nonOwnerTrigger!.threads).toEqual([{ source: 'feishu', id: 'oc_chat_1:om_root_1' }])
    expect(nonOwnerTrigger!.text).toBe('hello team')

    // 5. Owner user without root_id gets isOwner: true and thread = chatId:messageId
    const ownerTrigger = normalizeFeishuMessageEvent(
      {
        event: {
          sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
          message: {
            message_id: 'om_owner_1',
            chat_id: 'oc_chat_1',
            chat_type: 'p2p',
            message_type: 'text',
            content: '{"text":"deploy now"}',
            create_time: '1700000002000',
          },
        },
      },
      config,
    )
    expect(ownerTrigger).toBeDefined()
    expect(ownerTrigger!.isOwner).toBe(true)
    expect(ownerTrigger!.threads).toEqual([{ source: 'feishu', id: 'oc_chat_1:om_owner_1' }])
    expect(ownerTrigger!.channel).toMatchObject({
      source: 'feishu',
      thread: { source: 'feishu', id: 'oc_chat_1:om_owner_1' },
      replyTo: 'om_owner_1',
    })
  })

  it('normalizeFeishuCardAction forwards operator actor for Bus-side auth and translates actions', () => {
    const config = FeishuSourceConfigSchema.parse({
      larkCliProfile: 'cli_test_profile_001',
      ownerOpenId: 'ou_owner',
      allowedChats: ['oc_chat_1'],
    })
    expect(config.larkCliProfile).toBe('cli_test_profile_001')

    // Non-owner click forwards operator actor for Bus-side PolicyView.canControlTicket check
    expect(
      normalizeFeishuCardAction(
        {
          event: {
            operator: { open_id: 'ou_other' },
            action: { value: { action: 'stop_ticket', ticketId: 'tkt_1' } },
            context: { open_chat_id: 'oc_chat_1', open_message_id: 'om_card_1' },
          },
        },
        config,
      ),
    ).toEqual({ kind: 'stop_ticket', ticketId: 'tkt_1', actor: { source: 'feishu', id: 'ou_other' } })

    // Owner stop_ticket
    expect(
      normalizeFeishuCardAction(
        {
          event: {
            operator: { open_id: 'ou_owner' },
            action: { value: { action: 'stop_ticket', ticketId: 'tkt_1' } },
            context: { open_chat_id: 'oc_chat_1', open_message_id: 'om_card_1' },
          },
        },
        config,
      ),
    ).toEqual({ kind: 'stop_ticket', ticketId: 'tkt_1', actor: { source: 'feishu', id: 'ou_owner' } })

    // Owner retry_ticket
    expect(
      normalizeFeishuCardAction(
        {
          event: {
            operator: { open_id: 'ou_owner' },
            action: { value: { action: 'retry_ticket', ticketId: 'tkt_2' } },
            context: { open_chat_id: 'oc_chat_1', open_message_id: 'om_card_1' },
          },
        },
        config,
      ),
    ).toEqual({ kind: 'retry_ticket', ticketId: 'tkt_2', actor: { source: 'feishu', id: 'ou_owner' } })

    // Owner custom reply action -> Trigger
    const customAction = normalizeFeishuCardAction(
      {
        header: { event_id: 'evt_card_9', create_time: '1700000003000' },
        event: {
          operator: { open_id: 'ou_owner' },
          action: { value: { action: 'approve', text: 'Proceed with release' } },
          context: { open_chat_id: 'oc_chat_1', open_message_id: 'om_card_1' },
        },
      },
      config,
    )
    expect(customAction).toBeDefined()
    expect(customAction!.kind).toBe('trigger')
    if (customAction?.kind === 'trigger') {
      expect(customAction.trigger.isOwner).toBe(true)
      expect(customAction.trigger.source).toBe('feishu')
      expect(customAction.trigger.text).toBe('Proceed with release')
      expect(customAction.trigger.threads).toEqual([{ source: 'feishu', id: 'oc_chat_1:om_card_1' }])
    }
  })

  it('startup backfill recovers missed owner message deduplicated against live stream and degrades gracefully on missing_scope', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: 'famlr internal source-feishu',
      mode: 'auto',
      config: {
        ownerOpenId: 'ou_owner',
        botOpenId: 'ou_bot',
        allowedChats: ['oc_chat_1'],
        backfillWindowHours: 24,
      },
      enabled: true,
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const client = new BusClient(socketPath)
    const runner = new MockLarkRunner()
    runner.execHandler = async (arguments_) => {
      if (arguments_.includes('+chat-messages-list')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            messages: [
              {
                message_id: 'om_missed_1',
                chat_id: 'oc_chat_1',
                create_time: String(Date.now() - 60_000),
                sender: { id: 'ou_owner', id_type: 'open_id', sender_type: 'user' },
                body: { content: '{"text":"missed while offline"}' },
              },
            ],
          }),
          stderr: '',
        }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }

    const daemon = new FeishuSourceDaemon({
      client,
      config: FeishuSourceConfigSchema.parse({
        ownerOpenId: 'ou_owner',
        botOpenId: 'ou_bot',
        allowedChats: ['oc_chat_1'],
      }),
      runner,
      outboxPollMs: 500,
    })

    await daemon.start()
    cleanups.push(async () => daemon.stop())

    // Backfill runs asynchronously after WS startup and recovers om_missed_1
    const deadline = Date.now() + 2000
    while (store.query.triggers({ source: 'feishu' }).items.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10))
    }
    const afterBackfill = store.query.triggers({ source: 'feishu' })
    expect(afterBackfill.items).toHaveLength(1)
    expect(afterBackfill.items[0].id).toBe(key('feishu', 'om_missed_1'))
    expect(afterBackfill.items[0].text).toBe('missed while offline')

    // Live stream emits the same message_id -> deduplicated by BusServer/Engine
    const messageConsume = runner.spawnCalls.find(c => c.eventKey === 'im.message.receive_v1')!
    expect(messageConsume).toBeDefined()
    expect(messageConsume.handle.stdinEnded).toBe(false)

    messageConsume.handle.emitEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_missed_1',
          chat_id: 'oc_chat_1',
          message_type: 'text',
          content: '{"text":"missed while offline"}',
          create_time: String(Date.now() - 60_000),
        },
      },
    })

    await new Promise(r => setTimeout(r, 60))
    expect(store.query.triggers({ source: 'feishu' }).items).toHaveLength(1)

    await daemon.stop()
    // Shutdown closed stdin and sent SIGTERM (never SIGKILL)
    for (const call of runner.spawnCalls) {
      expect(call.handle.stdinEnded).toBe(true)
      expect(call.handle.signals).toEqual(['SIGTERM'])
    }

    // Second daemon run with missing_scope on backfill degrades gracefully without aborting live stream
    const runner2 = new MockLarkRunner()
    runner2.execHandler = async (arguments_) => {
      if (arguments_.includes('+chat-messages-list')) {
        return {
          exitCode: 3,
          stdout: '',
          stderr: JSON.stringify({
            ok: false,
            error: {
              type: 'auth',
              subtype: 'missing_scope',
              message: 'missing scope im:message:readonly',
              missing_scopes: ['im:message:readonly'],
            },
          }),
        }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }

    const daemon2 = new FeishuSourceDaemon({
      client,
      config: FeishuSourceConfigSchema.parse({
        ownerOpenId: 'ou_owner',
        botOpenId: 'ou_bot',
        allowedChats: ['oc_chat_1'],
      }),
      runner: runner2,
      outboxPollMs: 500,
    })

    await daemon2.start()
    cleanups.push(async () => daemon2.stop())

    let cursor: { notices?: Array<{ subtype?: string }> } | null = null
    const noticeDeadline = Date.now() + 2000
    while (Date.now() < noticeDeadline) {
      cursor = (await client.getCursor('feishu')) as { notices?: Array<{ subtype?: string }> } | null
      if (cursor?.notices?.some(n => n.subtype === 'missing_scope')) {
        break
      }
      await new Promise(r => setTimeout(r, 10))
    }
    expect(cursor?.notices?.some(n => n.subtype === 'missing_scope')).toBe(true)

    // Live stream still works after missing_scope backfill notice
    const messageConsume2 = runner2.spawnCalls.find(c => c.eventKey === 'im.message.receive_v1')!
    messageConsume2.handle.emitEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_live_after_scope',
          chat_id: 'oc_chat_1',
          message_type: 'text',
          content: '{"text":"live still works"}',
          create_time: String(Date.now()),
        },
      },
    })
    await new Promise(r => setTimeout(r, 60))
    expect(store.query.triggers({ source: 'feishu' }).items).toHaveLength(2)
  })

  it('outbox delivery sends threaded markdown replies and settles gone on 230011 or retry on transient errors', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: 'famlr internal source-feishu',
      mode: 'auto',
      config: { ownerOpenId: 'ou_owner', allowedChats: ['oc_chat_1'] },
      enabled: true,
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const client = new BusClient(socketPath)
    let mode: 'ok' | '230011' | 'network' = 'ok'
    const runner = new MockLarkRunner()
    runner.execHandler = async (arguments_) => {
      if (arguments_.includes('+messages-reply')) {
        if (mode === '230011') {
          return {
            exitCode: 1,
            stdout: '',
            stderr: JSON.stringify({ code: 230_011, msg: 'message has been withdrawn' }),
          }
        }
        if (mode === 'network') {
          return {
            exitCode: 4,
            stdout: '',
            stderr: 'network timeout',
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ message_id: 'om_sent_1' }), stderr: '' }
      }
      return { exitCode: 0, stdout: JSON.stringify({ messages: [] }), stderr: '' }
    }

    const daemon = new FeishuSourceDaemon({
      client,
      config: FeishuSourceConfigSchema.parse({
        ownerOpenId: 'ou_owner',
        allowedChats: [],
      }),
      runner,
      outboxPollMs: 30,
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    // 1. Successful threaded reply
    outbox.enqueue({
      idempotencyKey: 'idem-ok-1',
      channel: {
        source: 'feishu',
        thread: { source: 'feishu', id: 'oc_chat_1:om_root_1' },
        replyTo: 'om_msg_1',
      },
      kind: 'direct_reply',
      text: 'Done checking.',
      at: new Date().toISOString(),
    })

    await new Promise(r => setTimeout(r, 100))
    const replyCall = runner.execCalls.find(c => c.includes('+messages-reply'))
    expect(replyCall).toBeDefined()
    expect(replyCall).toContain('--message-id')
    expect(replyCall).toContain('om_msg_1')
    expect(replyCall).toContain('--markdown')
    expect(replyCall).toContain('Done checking.')
    expect(replyCall).toContain('--reply-in-thread')
    expect(replyCall).toContain('--idempotency-key')
    expect(replyCall).toContain('idem-ok-1')
    expect(outbox.status('idem-ok-1')?.status).toBe('sent')

    // 2. 230011 withdrawn -> settled as gone
    mode = '230011'
    outbox.enqueue({
      idempotencyKey: 'idem-gone-1',
      channel: {
        source: 'feishu',
        thread: { source: 'feishu', id: 'oc_chat_1:om_root_2' },
        replyTo: 'om_msg_2',
      },
      kind: 'direct_reply',
      text: 'Reply to deleted msg',
      at: new Date().toISOString(),
    })
    await new Promise(r => setTimeout(r, 100))
    expect(outbox.status('idem-gone-1')?.status).toBe('gone')

    // 3. Transient network error -> settled as retry (remains pending with attempts=1)
    // Stop background polling first or drain deterministically so it doesn't exhaust 3 attempts in 100ms
    await daemon.stop()
    const daemonRetry = new FeishuSourceDaemon({
      client,
      config: FeishuSourceConfigSchema.parse({
        ownerOpenId: 'ou_owner',
        allowedChats: [],
      }),
      runner,
      outboxPollMs: 60_000,
    })
    await daemonRetry.start()
    cleanups.push(async () => daemonRetry.stop())

    mode = 'network'
    outbox.enqueue({
      idempotencyKey: 'idem-retry-1',
      channel: {
        source: 'feishu',
        thread: { source: 'feishu', id: 'oc_chat_1:om_root_3' },
        replyTo: 'om_msg_3',
      },
      kind: 'direct_reply',
      text: 'Transient failure',
      at: new Date().toISOString(),
    })
    await daemonRetry.drainOutboxOnce()
    const retryRow = outbox.status('idem-retry-1')
    expect(retryRow?.status).toBe('pending')
    expect(retryRow?.attempts).toBe(1)
    expect(retryRow?.lastError).toContain('network timeout')
  })

  it('cleans up first consumer on partial startup failure and does not hang in stop() if stdin is destroyed', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const client = new BusClient(socketPath)

    // 1. Partial startup failure: card.action.trigger exits before ready
    const partialRunner = new MockLarkRunner()
    partialRunner.spawnConsume = (eventKey, arguments_) => {
      const handle = new FakeConsumeHandle()
      partialRunner.spawnCalls.push({ eventKey, args: arguments_, handle })
      if (eventKey === 'im.message.receive_v1') {
        queueMicrotask(() => handle.emitReady(eventKey))
      }
      else {
        queueMicrotask(() => {
          handle.stderr.write('{"ok":false,"error":{"type":"validation","message":"bad key"}}\n')
          handle.emit('exit', 2, null)
        })
      }
      return handle
    }

    const partialDaemon = new FeishuSourceDaemon({
      client,
      config: FeishuSourceConfigSchema.parse({ ownerOpenId: 'ou_owner', allowedChats: [] }),
      runner: partialRunner,
      outboxPollMs: 60_000,
    })

    await expect(partialDaemon.start()).rejects.toThrow(/card\.action\.trigger failed before ready/)
    const firstConsumer = partialRunner.spawnCalls.find(
      c => c.eventKey === 'im.message.receive_v1',
    )
    expect(firstConsumer?.handle.signals).toEqual(['SIGTERM'])
    expect(firstConsumer?.handle.stdinEnded).toBe(true)

    // 2. Destroyed stdin before stop() resolves cleanly without hanging
    const destroyedRunner = new MockLarkRunner()
    const daemon = new FeishuSourceDaemon({
      client,
      config: FeishuSourceConfigSchema.parse({ ownerOpenId: 'ou_owner', allowedChats: [] }),
      runner: destroyedRunner,
      outboxPollMs: 60_000,
    })
    await daemon.start()
    for (const call of destroyedRunner.spawnCalls) {
      call.handle.stdin.destroy()
    }
    await expect(daemon.stop()).resolves.toBeUndefined()
  })

  it('normalizes group mentions (@_user_1 -> @Name, @_all ignored), auto-detects botOpenId into cursor, and polls subscribed topics', async () => {
    const config = FeishuSourceConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      botOpenId: 'ou_watchman',
      otherChats: 'mention_only',
    })

    const mentionedTrigger = normalizeFeishuMessageEvent(
      {
        event: {
          sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
          message: {
            message_id: 'om_grp_1',
            chat_id: 'oc_new_grp',
            chat_type: 'group',
            message_type: 'text',
            content: '{"text":"@_user_1 please check @_all"}',
            mentions: [
              { key: '@_user_1', id: { open_id: 'ou_watchman' }, name: 'Agent Watchman' },
              { key: '@_all', id: { open_id: 'all' }, name: 'All' },
            ],
            create_time: '1700000005000',
          },
        },
      },
      config,
    )
    expect(mentionedTrigger?.addressed).toBe('mention')
    expect(mentionedTrigger?.scope).toBe('other_chats')
    expect(mentionedTrigger?.text).toBe('@Agent Watchman please check @_all')

    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: 'famlr internal source-feishu',
      mode: 'auto',
      config: { ownerOpenId: 'ou_owner', otherChats: 'mention_only' },
      enabled: true,
    })
    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    // Seed a subscribed group ticket on oc_new_grp:om_grp_1
    const ticket = store.tickets.get('tkt_poll_1') ?? {
      id: 'tkt_poll_1',
      slug: 'poll-1',
      title: 'Poll test',
      scope: 'Scope',
      origin: { triggerId: 'tr_0', triggerIds: ['tr_0'] },
      channels: [{ source: 'feishu', thread: { source: 'feishu', id: 'oc_new_grp:om_grp_1' } }],
      inputs: [],
      undelivered: [],
      assignments: [{ id: 'asg_1', state: 'running', createdAt: '2026-11-27T10:00:00.000Z' }],
      createdAt: '2026-11-27T10:00:00.000Z',
      updatedAt: '2026-11-27T10:00:00.000Z',
    }
    const grpThreadKey = threadKey({ source: 'feishu', id: 'oc_new_grp:om_grp_1' })
    store.tickets.save(ticket)
    store.threads.save({
      key: grpThreadKey,
      ref: { source: 'feishu', id: 'oc_new_grp:om_grp_1' },
      createdAt: '2026-11-27T10:00:00.000Z',
      subscriptions: [ticket.id],
      pending: [],
      meta: {},
    })

    const runner = new MockLarkRunner()
    runner.execHandler = (arguments_) => {
      if (arguments_[0] === 'api' && arguments_[2] === '/open-apis/bot/v3/info') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ bot: { open_id: 'ou_watchman', app_id: 'cli_watchman' } }),
          stderr: '',
        }
      }
      if (arguments_[0] === 'im' && arguments_[1] === '+chat-messages-list') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            messages: [
              {
                message_id: 'om_grp_1',
                chat_id: 'oc_new_grp',
                chat_type: 'group',
                sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
                message_type: 'text',
                content: '{"text":"root"}',
                create_time: '1700000005000',
              },
              {
                message_id: 'om_grp_reply_2',
                root_id: 'om_grp_1',
                chat_id: 'oc_new_grp',
                chat_type: 'group',
                sender: { sender_id: { open_id: 'ou_teammate' }, sender_type: 'user' },
                message_type: 'text',
                content: '{"text":"unmentioned topic followup"}',
                create_time: '1700000006000',
              },
            ],
          }),
          stderr: '',
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ messages: [] }), stderr: '' }
    }

    const client = new BusClient(socketPath)
    const daemon = new FeishuSourceDaemon({
      client,
      config: FeishuSourceConfigSchema.parse({
        ownerOpenId: 'ou_owner',
        otherChats: 'mention_only',
        topicPollIntervalMs: 0,
      }),
      runner,
      outboxPollMs: 60_000,
    })
    cleanups.push(async () => daemon.stop())

    await daemon.start()
    await daemon.pollSubscribedTopicsOnce()

    const cursor = await client.getCursor('feishu') as { botOpenId?: string, seenTopicMessages?: Record<string, string[]> }
    expect(cursor.botOpenId).toBe('ou_watchman')
    expect(cursor.seenTopicMessages?.[grpThreadKey]).toContain('om_grp_reply_2')

    const updatedTicket = store.tickets.get('tkt_poll_1')!
    expect(updatedTicket.inputs.some(input => input.text === 'unmentioned topic followup')).toBe(true)
  })

  it('captures parentId and preserves feishuThreadId in trigger.meta', () => {
    const config = FeishuSourceConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      otherChats: 'mention_only',
    })

    const withParent = normalizeFeishuMessageEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_reply_2',
          root_id: 'om_root_1',
          parent_id: 'om_parent_1',
          thread_id: 'omt_thread_1',
          chat_id: 'oc_group_1',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '<at user_id="ou_bot"></at> follow up' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
          create_time: '1700000010000',
        },
      },
    }, config)

    expect(withParent?.meta).toMatchObject({
      chatId: 'oc_group_1',
      messageId: 'om_reply_2',
      rootId: 'om_root_1',
      parentId: 'om_parent_1',
      feishuThreadId: 'omt_thread_1',
    })

    const withoutParent = normalizeFeishuMessageEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_dm_1',
          chat_id: 'oc_dm_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: 'hello' }),
          create_time: '1700000011000',
        },
      },
    }, config)

    expect(withoutParent?.meta).toMatchObject({
      chatId: 'oc_dm_1',
      messageId: 'om_dm_1',
    })
    expect(withoutParent?.meta).not.toHaveProperty('parentId')
  })

  it('adds OnIt on eligible inbound/polled messages, skips backfill, awaits OnIt before DONE, and resolves follow-up om_2', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: 'famlr internal source-feishu',
      mode: 'auto',
      config: { ownerOpenId: 'ou_owner', botOpenId: 'ou_bot', allowedChats: ['oc_chat_1'] },
      enabled: true,
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const client = new BusClient(socketPath)
    const reactionEvents: Array<{ messageId: string, emoji: string }> = []
    const { promise: slowOnItGate, resolve: releaseSlowOnIt } = Promise.withResolvers<void>()

    const recordReaction = async (arguments_: string[]): Promise<void> => {
      const parameters = JSON.parse(arguments_[arguments_.indexOf('--params') + 1] ?? '{}') as { message_id: string }
      const data = JSON.parse(arguments_[arguments_.indexOf('--data') + 1] ?? '{}') as {
        reaction_type: { emoji_type: string }
      }
      if (parameters.message_id === 'om_live_fast' && data.reaction_type.emoji_type === 'OnIt') {
        await slowOnItGate
      }
      reactionEvents.push({ messageId: parameters.message_id, emoji: data.reaction_type.emoji_type })
    }

    const runner = new MockLarkRunner()
    runner.execHandler = async (arguments_) => {
      if (arguments_[0] === 'im' && arguments_[1] === '+chat-messages-list') {
        const isBackfill = arguments_.includes('--end')
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            messages: isBackfill
              ? [
                  {
                    message_id: 'om_backfill_only',
                    chat_id: 'oc_chat_1',
                    chat_type: 'p2p',
                    sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
                    message_type: 'text',
                    content: '{"text":"backfill msg"}',
                    create_time: String(Date.now() - 120_000),
                  },
                ]
              : [
                  {
                    message_id: 'om_polled_2',
                    root_id: 'om_root_poll',
                    chat_id: 'oc_chat_1',
                    chat_type: 'group',
                    sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
                    message_type: 'text',
                    content: '{"text":"polled followup"}',
                    create_time: String(Date.now()),
                  },
                ],
          }),
          stderr: '',
        }
      }
      if (arguments_[0] === 'im' && arguments_[1] === 'reactions' && arguments_[2] === 'create') {
        await recordReaction(arguments_)
        return { exitCode: 0, stdout: '{}', stderr: '' }
      }
      if (arguments_.includes('+messages-reply')) {
        return { exitCode: 0, stdout: JSON.stringify({ message_id: 'om_reply_sent' }), stderr: '' }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }

    const daemon = new FeishuSourceDaemon({
      client,
      config: FeishuSourceConfigSchema.parse({
        ownerOpenId: 'ou_owner',
        botOpenId: 'ou_bot',
        allowedChats: ['oc_chat_1'],
        topicPollIntervalMs: 0,
      }),
      runner,
      outboxPollMs: 25,
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    // Backfill ran on startup for om_backfill_only -> MUST NOT add OnIt
    expect(reactionEvents.some(event_ => event_.messageId === 'om_backfill_only')).toBe(false)

    // 1. Live stream message om_live_fast + fast direct_reply race: DONE must wait for OnIt
    const messageConsume = runner.spawnCalls.find(c => c.eventKey === 'im.message.receive_v1')!
    messageConsume.handle.emitEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_live_fast',
          chat_id: 'oc_chat_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: '{"text":"fast question"}',
          create_time: String(Date.now()),
        },
      },
    })

    await new Promise(r => setTimeout(r, 40))
    outbox.enqueue({
      idempotencyKey: 'idem-fast-direct-reply',
      channel: {
        source: 'feishu',
        thread: { source: 'feishu', id: 'oc_chat_1:om_live_fast' },
        replyTo: 'om_live_fast',
      },
      kind: 'direct_reply',
      text: 'Quick answer',
      at: new Date().toISOString(),
    })

    // Give outbox poller time to deliver reply while OnIt is still in-flight
    await new Promise(r => setTimeout(r, 80))
    expect(outbox.status('idem-fast-direct-reply')?.status).toBe('sent')
    expect(reactionEvents.filter(event_ => event_.messageId === 'om_live_fast')).toEqual([])

    // Now release OnIt -> OnIt completes first, then DONE runs
    releaseSlowOnIt()
    await new Promise(r => setTimeout(r, 60))
    expect(reactionEvents.filter(event_ => event_.messageId === 'om_live_fast')).toEqual([
      { messageId: 'om_live_fast', emoji: 'OnIt' },
      { messageId: 'om_live_fast', emoji: 'DONE' },
    ])

    // 2. Topic poll + follow-up om_2 target resolution on ticket result
    const pollThread = { source: 'feishu', id: 'oc_chat_1:om_root_poll' }
    const pollThreadKey = key('thread', 'feishu', 'oc_chat_1:om_root_poll')
    store.tickets.save({
      id: 'tkt_react_followup',
      slug: 'react-followup',
      title: 'Follow-up ticket',
      scope: 'test',
      origin: { triggerId: 'tr_0', triggerIds: ['tr_0'] },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      channels: [{ source: 'feishu', thread: pollThread, replyTo: 'om_root_poll' }],
      inputs: [],
      undelivered: [],
      assignments: [{ id: 'asg_react_1', state: 'running', createdAt: new Date().toISOString() }],
    })
    store.threads.save({
      key: pollThreadKey,
      ref: pollThread,
      createdAt: new Date().toISOString(),
      subscriptions: ['tkt_react_followup'],
      context: [],
      pending: [],
      meta: {},
    })

    await daemon.pollSubscribedTopicsOnce()
    await new Promise(r => setTimeout(r, 50))
    expect(reactionEvents).toContainEqual({ messageId: 'om_polled_2', emoji: 'OnIt' })

    // Outbox result with stale replyTo (om_root_poll) resolves to updated ticket reactToMessageId (om_polled_2)
    outbox.enqueue({
      idempotencyKey: 'idem-result-followup',
      ticketId: 'tkt_react_followup',
      channel: {
        source: 'feishu',
        thread: pollThread,
        replyTo: 'om_root_poll',
      },
      kind: 'result',
      text: 'Final result',
      at: new Date().toISOString(),
    })

    await new Promise(r => setTimeout(r, 80))
    expect(outbox.status('idem-result-followup')?.status).toBe('sent')
    expect(reactionEvents).toContainEqual({ messageId: 'om_polled_2', emoji: 'DONE' })
    expect(reactionEvents.some(event_ => event_.messageId === 'om_root_poll' && event_.emoji === 'DONE')).toBe(false)
  })

  it('disables reactions on missing_scope with a single reaction notice without failing delivery', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: 'famlr internal source-feishu',
      mode: 'auto',
      config: { ownerOpenId: 'ou_owner', botOpenId: 'ou_bot', allowedChats: ['oc_chat_1'] },
      enabled: true,
    })

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: getPolicyView,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
      fs.rmSync(socketPath, { force: true })
    })

    const client = new BusClient(socketPath)
    let reactionAttempts = 0
    const runner = new MockLarkRunner()
    runner.execHandler = async (arguments_) => {
      if (arguments_[0] === 'im' && arguments_[1] === 'reactions' && arguments_[2] === 'create') {
        reactionAttempts += 1
        return {
          exitCode: 3,
          stdout: '',
          stderr: JSON.stringify({
            ok: false,
            error: {
              type: 'auth',
              subtype: 'missing_scope',
              message: 'missing scope im:message.reaction:write',
              missing_scopes: ['im:message.reaction:write'],
            },
          }),
        }
      }
      if (arguments_.includes('+messages-reply')) {
        return { exitCode: 0, stdout: JSON.stringify({ message_id: 'om_reply_ok' }), stderr: '' }
      }
      return { exitCode: 0, stdout: JSON.stringify({ messages: [] }), stderr: '' }
    }

    const daemon = new FeishuSourceDaemon({
      client,
      config: FeishuSourceConfigSchema.parse({
        ownerOpenId: 'ou_owner',
        botOpenId: 'ou_bot',
        allowedChats: [],
        topicPollIntervalMs: 0,
      }),
      runner,
      outboxPollMs: 25,
    })
    await daemon.start()
    cleanups.push(async () => daemon.stop())

    const messageConsume = runner.spawnCalls.find(c => c.eventKey === 'im.message.receive_v1')!
    messageConsume.handle.emitEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_scope_1',
          chat_id: 'oc_chat_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: '{"text":"first msg"}',
          create_time: String(Date.now()),
        },
      },
    })
    await new Promise(r => setTimeout(r, 60))

    // Second message + outbox delivery after reactionsDisabled=true -> no further reaction attempts, delivery succeeds
    messageConsume.handle.emitEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_scope_2',
          chat_id: 'oc_chat_1',
          chat_type: 'p2p',
          message_type: 'text',
          content: '{"text":"second msg"}',
          create_time: String(Date.now()),
        },
      },
    })
    outbox.enqueue({
      idempotencyKey: 'idem-scope-delivery',
      channel: {
        source: 'feishu',
        thread: { source: 'feishu', id: 'oc_chat_1:om_scope_1' },
        replyTo: 'om_scope_1',
      },
      kind: 'direct_reply',
      text: 'Delivered despite missing reaction scope',
      at: new Date().toISOString(),
    })

    await new Promise(r => setTimeout(r, 80))
    expect(reactionAttempts).toBe(1)
    expect(outbox.status('idem-scope-delivery')?.status).toBe('sent')

    const cursor = (await client.getCursor('feishu')) as {
      notices?: Array<{ phase?: string, subtype?: string, missingScopes?: string[] }>
    } | null
    const reactionNotices = cursor?.notices?.filter(n => n.phase === 'reaction') ?? []
    expect(reactionNotices).toHaveLength(1)
    expect(reactionNotices[0]).toMatchObject({
      phase: 'reaction',
      subtype: 'missing_scope',
      missingScopes: ['im:message.reaction:write'],
    })
  })

  it('emits structured lifecycle logs and forwards lark-cli consumer stderr immediately', async () => {
    const { directory, socketPath, store, outbox, engine, getPolicyView } = makeTestEnvironment()
    store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: 'famlr internal source-feishu',
      mode: 'auto',
      config: {},
      enabled: true,
    })
    const server = new BusServer({ store, outbox, engine, policyView: getPolicyView })
    await server.listen(socketPath)
    cleanups.push(async () => {
      await server.close()
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
    })

    const stderrLogs: string[] = []
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderrLogs.push(typeof chunk === 'string' ? chunk : String(chunk))
      return true
    })

    try {
      const client = new BusClient(socketPath)
      const runner = new MockLarkRunner()
      runner.execHandler = (arguments_) => {
        if (arguments_.includes('reactions')) {
          return { exitCode: 1, stdout: '', stderr: 'reaction temporary error' }
        }
        if (arguments_.includes('+messages-reply')) {
          return { exitCode: 0, stdout: JSON.stringify({ message_id: 'om_reply_log' }), stderr: '' }
        }
        return { exitCode: 0, stdout: JSON.stringify({ messages: [] }), stderr: '' }
      }

      const daemon = new FeishuSourceDaemon({
        client,
        config: FeishuSourceConfigSchema.parse({
          ownerOpenId: 'ou_owner',
          botOpenId: 'ou_bot',
          allowedChats: [],
          topicPollIntervalMs: 0,
        }),
        runner,
        outboxPollMs: 25,
      })
      await daemon.start()
      cleanups.push(async () => daemon.stop())

      const messageConsume = runner.spawnCalls.find(c => c.eventKey === 'im.message.receive_v1')!
      // Forwarded immediately even after consumer is already ready
      messageConsume.handle.stderr.write('ws reconnecting after ready\n')

      // Skipped (bot's own message)
      messageConsume.handle.emitEvent({
        event: {
          sender: { sender_id: { open_id: 'ou_bot' }, sender_type: 'app' },
          message: {
            message_id: 'om_bot_skip',
            chat_id: 'oc_chat_1',
            chat_type: 'p2p',
            message_type: 'text',
            content: '{"text":"ignore me"}',
            create_time: String(Date.now()),
          },
        },
      })

      // Stored human message -> triggers reaction failure log
      messageConsume.handle.emitEvent({
        event: {
          sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
          message: {
            message_id: 'om_log_1',
            chat_id: 'oc_chat_1',
            chat_type: 'p2p',
            message_type: 'text',
            content: '{"text":"hello log"}',
            create_time: String(Date.now()),
          },
        },
      })

      // Outbox delivery
      outbox.enqueue({
        idempotencyKey: 'idem-log-delivery',
        channel: {
          source: 'feishu',
          thread: { source: 'feishu', id: 'oc_chat_1:om_log_1' },
          replyTo: 'om_log_1',
        },
        kind: 'direct_reply',
        text: 'Reply logged',
        at: new Date().toISOString(),
      })

      await new Promise(r => setTimeout(r, 100))
      await daemon.stop()

      const joined = stderrLogs.join('')
      expect(joined).toContain('[feishu] daemon.start')
      expect(joined).toContain('[feishu] consumer.spawn eventKey=im.message.receive_v1')
      expect(joined).toContain('[feishu] consumer.ready eventKey=im.message.receive_v1')
      expect(joined).toContain('[feishu] consumer.stderr eventKey=im.message.receive_v1 line="ws reconnecting after ready"')
      expect(joined).toContain('[feishu] ws.ready')
      expect(joined).toContain('[feishu] pollers.started')
      expect(joined).toContain('[feishu] trigger.skipped kind=message')
      expect(joined).toContain('[feishu] trigger.inbound kind=message')
      expect(joined).toContain('status=stored')
      expect(joined).toContain('[feishu] reaction.failed messageId=om_log_1')
      expect(joined).toContain('[feishu] outbox.sent outboxId=idem-log-delivery')
      expect(joined).toContain('[feishu] daemon.stop')
    }
    finally {
      stderrSpy.mockRestore()
    }
  })

  it('normalizeFeishuMessageEvent extracts image, file, and post inline image attachments', () => {
    const config = FeishuSourceConfigSchema.parse({ ownerOpenId: 'ou_owner' })

    const imageTrigger = normalizeFeishuMessageEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_img_1',
          chat_id: 'oc_dm_1',
          chat_type: 'p2p',
          message_type: 'image',
          content: JSON.stringify({ image_key: 'img_v2_abc' }),
          create_time: '1700000000000',
        },
      },
    }, config)
    expect(imageTrigger?.text).toBe('[image]')
    expect(imageTrigger?.meta.attachments).toEqual([
      {
        kind: 'image',
        fileName: 'img_v2_abc.png',
        downloadHint: 'lark-cli im +messages-resources-download --as bot --message-id om_img_1 --file-key img_v2_abc --type image --output img_v2_abc.png',
        sourceMeta: {
          messageId: 'om_img_1',
          fileKey: 'img_v2_abc',
          resourceType: 'image',
        },
      },
    ])

    const fileTrigger = normalizeFeishuMessageEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_file_1',
          chat_id: 'oc_dm_1',
          chat_type: 'p2p',
          message_type: 'file',
          content: JSON.stringify({
            file_key: 'file_v2_xyz',
            file_name: 'report.pdf',
            file_size: 2048,
          }),
          create_time: '1700000000000',
        },
      },
    }, config)
    expect(fileTrigger?.text).toBe('[file: report.pdf]')
    expect(fileTrigger?.meta.attachments).toEqual([
      {
        kind: 'file',
        fileName: 'report.pdf',
        sizeBytes: 2048,
        downloadHint: 'lark-cli im +messages-resources-download --as bot --message-id om_file_1 --file-key file_v2_xyz --type file --output report.pdf',
        sourceMeta: {
          messageId: 'om_file_1',
          fileKey: 'file_v2_xyz',
          resourceType: 'file',
        },
      },
    ])

    const postTrigger = normalizeFeishuMessageEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_post_1',
          chat_id: 'oc_dm_1',
          chat_type: 'p2p',
          message_type: 'post',
          content: JSON.stringify({
            zh_cn: {
              title: 'Bug Screenshot',
              content: [
                [{ tag: 'text', text: 'See attached:' }, { tag: 'img', image_key: 'img_post_1' }],
                [{ tag: 'img', image_key: 'img_post_2' }, { tag: 'img', image_key: 'img_post_1' }],
              ],
            },
          }),
          create_time: '1700000000000',
        },
      },
    }, config)
    expect(postTrigger?.text).toBe('Bug Screenshot\nSee attached:')
    expect(postTrigger?.meta.attachments).toEqual([
      {
        kind: 'image',
        fileName: 'img_post_1.png',
        downloadHint: 'lark-cli im +messages-resources-download --as bot --message-id om_post_1 --file-key img_post_1 --type image --output img_post_1.png',
        sourceMeta: {
          messageId: 'om_post_1',
          fileKey: 'img_post_1',
          resourceType: 'image',
        },
      },
      {
        kind: 'image',
        fileName: 'img_post_2.png',
        downloadHint: 'lark-cli im +messages-resources-download --as bot --message-id om_post_1 --file-key img_post_2 --type image --output img_post_2.png',
        sourceMeta: {
          messageId: 'om_post_1',
          fileKey: 'img_post_2',
          resourceType: 'image',
        },
      },
    ])
  })

  it('downloadMessageResource isolates cwd for <20MB attachments, skips >=20MB, and degrades gracefully on error', async () => {
    const famlrHome = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-media-dl-'))
    cleanups.push(() => fs.rmSync(famlrHome, { recursive: true, force: true }))

    const execCalls: Array<{ args: string[], cwd?: string }> = []
    const runner: LarkRunner = {
      async exec(arguments_, options) {
        execCalls.push({ args: arguments_, cwd: options?.cwd })
        if (arguments_.includes('img_fail')) {
          return { exitCode: 1, stdout: '', stderr: 'permission denied' }
        }
        return { exitCode: 0, stdout: '{"code":0}', stderr: '' }
      },
      spawnConsume() {
        return new FakeConsumeHandle()
      },
    }

    const small = await downloadMessageResource({
      runner,
      famlrHome,
      at: '2026-11-28T10:00:00.000Z',
      attachment: {
        kind: 'image',
        fileName: '../unsafe/shot.png',
        sizeBytes: 1024,
        sourceMeta: {
          messageId: 'om_small_1',
          fileKey: 'img_small_1',
          resourceType: 'image',
        },
      },
    })
    const expectedDirectory = path.join(famlrHome, 'attachments', '2026-11-28', 'om_small_1')
    expect(small.localPath).toBe(path.join(expectedDirectory, 'shot.png'))
    expect(small.pendingDownload).toBeUndefined()
    expect(execCalls[0]?.cwd).toBe(expectedDirectory)
    expect(execCalls[0]?.args).toEqual([
      'im',
      '+messages-resources-download',
      '--as',
      'bot',
      '--message-id',
      'om_small_1',
      '--file-key',
      'img_small_1',
      '--type',
      'image',
      '--output',
      'shot.png',
    ])

    const large = await downloadMessageResource({
      runner,
      famlrHome,
      at: '2026-11-28T10:00:00.000Z',
      attachment: {
        kind: 'file',
        fileName: 'dump.tar.gz',
        sizeBytes: FEISHU_MEDIA_PRE_DOWNLOAD_LIMIT_BYTES,
        sourceMeta: {
          messageId: 'om_big_1',
          fileKey: 'file_big_1',
          resourceType: 'file',
        },
      },
    })
    expect(large.localPath).toBeUndefined()
    expect(large.pendingDownload).toBe(true)
    expect(large.downloadHint).toContain('lark-cli im +messages-resources-download --as bot --message-id om_big_1 --file-key file_big_1 --type file --output dump.tar.gz')
    expect(execCalls).toHaveLength(1)

    const failed = await downloadMessageResource({
      runner,
      famlrHome,
      at: '2026-11-28T10:00:00.000Z',
      attachment: {
        kind: 'image',
        fileName: 'fail.png',
        sourceMeta: {
          messageId: 'om_fail_1',
          fileKey: 'img_fail',
          resourceType: 'image',
        },
      },
    })
    expect(failed.localPath).toBeUndefined()
    expect(failed.pendingDownload).toBe(true)
    expect(failed.downloadError).toContain('permission denied')
  })

  it('feishu source daemon pre-downloads <20MB media and preserves >=20MB metadata on inbound events', async () => {
    const environment = makeTestEnvironment()
    cleanups.push(() => {
      environment.store.close()
      fs.rmSync(environment.directory, { recursive: true, force: true })
    })

    const server = new BusServer({
      engine: environment.engine,
      store: environment.store,
      outbox: environment.outbox,
      policyView: environment.getPolicyView,
    })
    await server.listen(environment.socketPath)
    cleanups.push(async () => {
      await server.close()
    })

    const runner = new MockLarkRunner()
    const downloadCwds: string[] = []
    runner.exec = async (arguments_: string[], options?: { cwd?: string }): Promise<LarkCommandResult> => {
      runner.execCalls.push(arguments_)
      if (arguments_[1] === '+messages-resources-download' && options?.cwd !== undefined) {
        downloadCwds.push(options.cwd)
        const outIndex = arguments_.indexOf('--output')
        if (outIndex !== -1) {
          fs.writeFileSync(path.join(options.cwd, arguments_[outIndex + 1]), 'img-bytes')
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ messages: [] }), stderr: '' }
    }

    const daemon = new FeishuSourceDaemon({
      client: new BusClient(environment.socketPath),
      config: FeishuSourceConfigSchema.parse({ ownerOpenId: 'ou_owner', topicPollIntervalMs: 0 }),
      famlrHome: environment.directory,
      runner,
      outboxPollMs: 50,
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
    })

    const messageConsume = runner.spawnCalls.find(c => c.eventKey === 'im.message.receive_v1')!
    const nowMs = String(Date.now())
    messageConsume.handle.emitEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_media_small',
          chat_id: 'oc_dm_1',
          chat_type: 'p2p',
          message_type: 'image',
          content: JSON.stringify({ image_key: 'img_media_small' }),
          create_time: nowMs,
        },
      },
    })
    messageConsume.handle.emitEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_media_large',
          chat_id: 'oc_dm_1',
          chat_type: 'p2p',
          message_type: 'file',
          content: JSON.stringify({
            file_key: 'file_media_large',
            file_name: 'big.zip',
            file_size: 25 * 1024 * 1024,
          }),
          create_time: nowMs,
        },
      },
    })

    await new Promise(r => setTimeout(r, 120))

    const smallTrigger = environment.store.triggers.get(key('feishu', 'om_media_small'))
    const largeTrigger = environment.store.triggers.get(key('feishu', 'om_media_large'))
    const smallAttachments = smallTrigger?.meta.attachments as Array<{ localPath?: string }>
    const largeAttachments = largeTrigger?.meta.attachments as Array<{ localPath?: string, pendingDownload?: boolean }>

    expect(downloadCwds).toHaveLength(1)
    expect(smallAttachments?.[0]?.localPath).toBe(path.join(downloadCwds[0], 'img_media_small.png'))
    expect(fs.existsSync(smallAttachments[0].localPath!)).toBe(true)
    expect(largeAttachments?.[0]?.localPath).toBeUndefined()
    expect(largeAttachments?.[0]?.pendingDownload).toBe(true)
  })

  it('start() brings up WS consumers without blocking on slow startup backfill and bounds --start by cursor.lastBackfillAt', async () => {
    const environment = makeTestEnvironment()
    const server = new BusServer({
      engine: environment.engine,
      store: environment.store,
      outbox: environment.outbox,
      policyView: environment.getPolicyView,
    })
    await server.listen(environment.socketPath)
    cleanups.push(async () => {
      await server.close()
      environment.store.close()
      fs.rmSync(environment.directory, { recursive: true, force: true })
    })

    const runner = new MockLarkRunner()
    const seenStartFlags: string[] = []
    const { promise: backfillGate, resolve: releaseBackfill } = Promise.withResolvers<void>()

    const lastBackfillAt = new Date(Date.now() - 3_600_000).toISOString()
    environment.store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: 'famlr internal source-feishu',
      mode: 'auto',
      config: {},
      enabled: true,
    })
    environment.store.sources.updateCursor('feishu', { lastBackfillAt })

    runner.exec = async (arguments_: string[]): Promise<LarkCommandResult> => {
      runner.execCalls.push(arguments_)
      if (arguments_[0] === 'im' && arguments_[1] === '+chat-messages-list') {
        const startIndex = arguments_.indexOf('--start')
        if (startIndex !== -1) {
          seenStartFlags.push(arguments_[startIndex + 1])
        }
        await backfillGate
        return { exitCode: 0, stdout: JSON.stringify({ messages: [] }), stderr: '' }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }

    const daemon = new FeishuSourceDaemon({
      client: new BusClient(environment.socketPath),
      config: FeishuSourceConfigSchema.parse({
        ownerOpenId: 'ou_owner',
        allowedChats: ['oc_chat_1'],
        backfillWindowHours: 24,
        topicPollIntervalMs: 0,
      }),
      famlrHome: environment.directory,
      runner,
      outboxPollMs: 50,
    })
    cleanups.push(async () => {
      releaseBackfill()
      await daemon.stop()
    })

    // start() must resolve even while backfillGate is still pending
    await daemon.start()
    expect(runner.spawnCalls.map(c => c.eventKey)).toEqual([
      'im.message.receive_v1',
      'card.action.trigger',
    ])

    releaseBackfill()
    await new Promise(r => setTimeout(r, 60))
    expect(seenStartFlags).toEqual([lastBackfillAt])
  })

  it('pollSubscribedTopicsOnce uses per-topic watermark --start and survives malformed JSON on one topic', async () => {
    const environment = makeTestEnvironment()
    const server = new BusServer({
      engine: environment.engine,
      store: environment.store,
      outbox: environment.outbox,
      policyView: environment.getPolicyView,
    })
    await server.listen(environment.socketPath)
    cleanups.push(async () => {
      await server.close()
      environment.store.close()
      fs.rmSync(environment.directory, { recursive: true, force: true })
    })

    const runner = new MockLarkRunner()
    const startFlagsByChat = new Map<string, string[]>()
    environment.store.sources.save({
      id: 'feishu',
      title: 'Feishu',
      kind: 'daemon',
      command: 'famlr internal source-feishu',
      mode: 'auto',
      config: {},
      enabled: true,
    })

    const nowIso = new Date().toISOString()
    environment.store.threads.save({
      key: 'thread_bad',
      ref: { source: 'feishu', id: 'oc_bad:om_root_bad' },
      createdAt: nowIso,
      subscriptions: ['tk_bad'],
      pending: [],
      meta: {},
    })
    environment.store.threads.save({
      key: 'thread_good',
      ref: { source: 'feishu', id: 'oc_good:om_root_good' },
      createdAt: nowIso,
      subscriptions: ['tk_good'],
      pending: [],
      meta: {},
    })
    for (const [id, threadKey] of [['tk_bad', 'thread_bad'], ['tk_good', 'thread_good']] as const) {
      environment.store.tickets.save({
        id,
        slug: id,
        title: id,
        scope: 'direct',
        origin: { triggerId: 'tr_1', triggerIds: ['tr_1'] },
        channels: [{ source: 'feishu', thread: { source: 'feishu', id: threadKey } }],
        inputs: [],
        undelivered: [],
        assignments: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      })
    }

    runner.exec = async (arguments_: string[]): Promise<LarkCommandResult> => {
      runner.execCalls.push(arguments_)
      if (arguments_[0] === 'im' && arguments_[1] === '+chat-messages-list') {
        const chatId = arguments_[arguments_.indexOf('--chat-id') + 1]
        const startValue = arguments_[arguments_.indexOf('--start') + 1]
        const list = startFlagsByChat.get(chatId) ?? []
        list.push(startValue)
        startFlagsByChat.set(chatId, list)
        if (chatId === 'oc_bad') {
          return { exitCode: 0, stdout: '{not-valid-json', stderr: '' }
        }
        return { exitCode: 0, stdout: JSON.stringify({ messages: [] }), stderr: '' }
      }
      return { exitCode: 0, stdout: '{}', stderr: '' }
    }

    const daemon = new FeishuSourceDaemon({
      client: new BusClient(environment.socketPath),
      config: FeishuSourceConfigSchema.parse({ ownerOpenId: 'ou_owner', topicPollIntervalMs: 0 }),
      famlrHome: environment.directory,
      runner,
      outboxPollMs: 50,
    })

    await daemon.pollSubscribedTopicsOnce()
    await daemon.pollSubscribedTopicsOnce()

    const goodStarts = startFlagsByChat.get('oc_good') ?? []
    expect(goodStarts).toHaveLength(2)
    expect(goodStarts[0]).toBe(nowIso)
    expect(goodStarts[1]).not.toBe(nowIso)
    const cursor = environment.store.sources.get('feishu')?.cursor as { topicPollWatermarks?: Record<string, string> }
    expect(cursor.topicPollWatermarks?.thread_good).toBeDefined()
    expect(Date.parse(cursor.topicPollWatermarks!.thread_good)).toBeGreaterThanOrEqual(Date.parse(goodStarts[1]))
    expect(cursor.topicPollWatermarks?.thread_bad).toBeUndefined()
  })

  it('extractMessageText returns [messageType] for unsupported JSON payloads and extracts @mentions in post', () => {
    const config = FeishuSourceConfigSchema.parse({ ownerOpenId: 'ou_owner' })
    const stickerTrigger = normalizeFeishuMessageEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_sticker_1',
          chat_id: 'oc_dm_1',
          chat_type: 'p2p',
          message_type: 'sticker',
          content: JSON.stringify({ file_key_unused: 'stk_123' }),
          create_time: String(Date.now()),
        },
      },
    }, config)
    expect(stickerTrigger?.text).toBe('[sticker]')

    const postTrigger = normalizeFeishuMessageEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_post_at_1',
          chat_id: 'oc_dm_1',
          chat_type: 'p2p',
          message_type: 'post',
          content: JSON.stringify({
            zh_cn: {
              content: [[
                { tag: 'at', user_id: 'ou_alice', user_name: 'Alice' },
                { tag: 'text', text: ' please check' },
              ]],
            },
          }),
          create_time: String(Date.now()),
        },
      },
    }, config)
    expect(postTrigger?.text).toBe('@Alice please check')
  })

  it('fetches raw message JSON for pre-rendered lark-cli attachments, downloads them, and includes --profile in downloadHint', async () => {
    const environment = makeTestEnvironment()
    const server = new BusServer({
      engine: environment.engine,
      store: environment.store,
      outbox: environment.outbox,
      policyView: environment.getPolicyView,
    })
    await server.listen(environment.socketPath)
    cleanups.push(async () => {
      await server.close()
      environment.store.close()
      fs.rmSync(environment.directory, { recursive: true, force: true })
    })

    const rawApiCalls: string[][] = []
    const downloadCalls: string[][] = []
    const mockRawMessageLookup = (urlPath: string): LarkCommandResult => {
      if (urlPath.endsWith('om_prerendered_post')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [{
                message_id: 'om_prerendered_post',
                msg_type: 'post',
                body: {
                  content: JSON.stringify({
                    title: '',
                    content: [
                      [{ tag: 'img', image_key: 'img_v3_from_raw' }],
                      [{ tag: 'media', file_key: 'file_v3_media', file_name: 'clip.mp4', file_size: 1024 }],
                      [{ tag: 'text', text: 'check this image' }],
                    ],
                  }),
                },
              }],
            },
          }),
          stderr: '',
        }
      }
      if (urlPath.endsWith('om_prerendered_image')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [{
                message_id: 'om_prerendered_image',
                msg_type: 'image',
                body: { content: JSON.stringify({ image_key: 'img_v3_single_raw' }) },
              }],
            },
          }),
          stderr: '',
        }
      }
      if (urlPath.endsWith('om_raw_fail')) {
        return { exitCode: 1, stdout: '', stderr: 'permission denied' }
      }
      return { exitCode: 0, stdout: JSON.stringify({ data: { items: [] } }), stderr: '' }
    }

    const runner: LarkRunner = {
      larkCliProfile: 'cli_bot_profile',
      async exec(arguments_: string[], options?: { cwd?: string }): Promise<LarkCommandResult> {
        if (arguments_[0] === 'api' && arguments_[1] === 'GET' && arguments_[2].startsWith('/open-apis/im/v1/messages/')) {
          rawApiCalls.push(arguments_)
          return mockRawMessageLookup(arguments_[2])
        }
        if (arguments_[0] === 'im' && arguments_[1] === '+messages-resources-download' && options?.cwd !== undefined) {
          downloadCalls.push(arguments_)
          const outIndex = arguments_.indexOf('--output')
          if (outIndex !== -1) {
            fs.writeFileSync(path.join(options.cwd, arguments_[outIndex + 1]), 'raw-img-bytes')
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ messages: [] }), stderr: '' }
      },
      spawnConsume(eventKey: string): LarkConsumeHandle {
        const handle = new FakeConsumeHandle()
        queueMicrotask(() => handle.emitReady(eventKey))
        return handle
      },
    }

    const daemon = new FeishuSourceDaemon({
      client: new BusClient(environment.socketPath),
      config: FeishuSourceConfigSchema.parse({
        ownerOpenId: 'ou_owner',
        larkCliProfile: 'cli_bot_profile',
        topicPollIntervalMs: 0,
      }),
      famlrHome: environment.directory,
      runner,
      outboxPollMs: 50,
    })
    await daemon.start()
    cleanups.push(async () => {
      await daemon.stop()
    })

    // Access private WS consumers via spy? Instead test through normalizeFeishuMessageEvent + enrichTriggerAttachments
    // and also verify WS stream via spawnConsume capture.
    const config = FeishuSourceConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      larkCliProfile: 'cli_bot_profile',
    })
    const nowMs = String(Date.now())

    const postNorm = normalizeFeishuMessageEvent({
      chat_id: 'oc_dm_1',
      chat_type: 'p2p',
      message_id: 'om_prerendered_post',
      message_type: 'post',
      content: '![Image](img_v3_from_raw)\ncheck this image',
      create_time: nowMs,
      sender_id: 'ou_owner',
      sender_type: 'user',
    }, config)!
    expect(postNorm.meta._rawAttachmentLookup).toBe(true)

    const { enrichTriggerAttachments } = await import('../../src/sources/feishu/lark-cli.ts')
    const enrichedPost = await enrichTriggerAttachments(runner, environment.directory, postNorm)
    expect(enrichedPost.meta._rawAttachmentLookup).toBeUndefined()
    const postAttachments = enrichedPost.meta.attachments as Array<{ kind?: string, fileName?: string, localPath?: string }>
    expect(postAttachments).toHaveLength(2)
    expect(postAttachments[0]?.kind).toBe('image')
    expect(postAttachments[0]?.localPath).toContain('img_v3_from_raw.png')
    expect(fs.existsSync(postAttachments[0].localPath!)).toBe(true)
    expect(postAttachments[1]?.kind).toBe('file')
    expect(postAttachments[1]?.fileName).toBe('clip.mp4')
    expect(downloadCalls).toHaveLength(2)

    const imgNorm = normalizeFeishuMessageEvent({
      chat_id: 'oc_dm_1',
      chat_type: 'p2p',
      message_id: 'om_prerendered_image',
      message_type: 'image',
      content: '![Image](img_v3_single_raw)',
      create_time: nowMs,
      sender_id: 'ou_owner',
      sender_type: 'user',
    }, config)!
    const enrichedImg = await enrichTriggerAttachments(runner, environment.directory, imgNorm)
    const imgAttachments = enrichedImg.meta.attachments as Array<{ localPath?: string }>
    expect(imgAttachments[0]?.localPath).toContain('img_v3_single_raw.png')

    // Fail-open when raw OpenAPI GET fails or returns empty items
    const failNorm = normalizeFeishuMessageEvent({
      chat_id: 'oc_dm_1',
      chat_type: 'p2p',
      message_id: 'om_raw_fail',
      message_type: 'file',
      content: '<file key="file_1"/>',
      create_time: nowMs,
      sender_id: 'ou_owner',
      sender_type: 'user',
    }, config)!
    const enrichedFail = await enrichTriggerAttachments(runner, environment.directory, failNorm)
    expect(enrichedFail.meta._rawAttachmentLookup).toBeUndefined()
    expect(enrichedFail.meta.attachments).toBeUndefined()

    const emptyNorm = normalizeFeishuMessageEvent({
      chat_id: 'oc_dm_1',
      chat_type: 'p2p',
      message_id: 'om_raw_empty',
      message_type: 'image',
      content: '![Image](img_missing)',
      create_time: nowMs,
      sender_id: 'ou_owner',
      sender_type: 'user',
    }, config)!
    const enrichedEmpty = await enrichTriggerAttachments(runner, environment.directory, emptyNorm)
    expect(enrichedEmpty.meta._rawAttachmentLookup).toBeUndefined()
    expect(enrichedEmpty.meta.attachments).toBeUndefined()

    // Plain text post should NOT trigger raw OpenAPI lookup
    const textOnlyPost = normalizeFeishuMessageEvent({
      chat_id: 'oc_dm_1',
      chat_type: 'p2p',
      message_id: 'om_plain_post',
      message_type: 'post',
      content: 'hello world without images',
      create_time: nowMs,
      sender_id: 'ou_owner',
      sender_type: 'user',
    }, config)!
    expect(textOnlyPost.meta._rawAttachmentLookup).toBeUndefined()
    const enrichedPlain = await enrichTriggerAttachments(runner, environment.directory, textOnlyPost)
    expect(enrichedPlain).toBe(textOnlyPost)
    expect(rawApiCalls).toHaveLength(4)

    // downloadHint includes --profile when larkCliProfile is set
    const largeNorm = normalizeFeishuMessageEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_owner' }, sender_type: 'user' },
        message: {
          message_id: 'om_large_with_profile',
          chat_id: 'oc_dm_1',
          chat_type: 'p2p',
          message_type: 'file',
          content: JSON.stringify({
            file_key: 'file_big_1',
            file_name: 'big.zip',
            file_size: FEISHU_MEDIA_PRE_DOWNLOAD_LIMIT_BYTES + 1,
          }),
          create_time: nowMs,
        },
      },
    }, config)!
    const enrichedLarge = await enrichTriggerAttachments(runner, environment.directory, largeNorm)
    const largeAttachments = enrichedLarge.meta.attachments as Array<{ downloadHint?: string }>
    expect(largeAttachments[0]?.downloadHint).toContain('lark-cli --profile cli_bot_profile im +messages-resources-download')
  })
})
