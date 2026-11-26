import type { AssessorPort, ExecutorPort } from '../../src/core/index.ts'
import type { LarkCommandResult, LarkConsumeHandle, LarkRunner } from '../../src/sources/feishu.ts'
import type { SourceRecord } from '../../src/store/index.ts'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { BusServer } from '../../src/bus/server.ts'
import { Engine, key } from '../../src/core/index.ts'
import {
  FeishuSourceConfigSchema,
  FeishuSourceDaemon,

  normalizeFeishuCardAction,
  normalizeFeishuMessageEvent,
} from '../../src/sources/feishu.ts'
import {
  buildPolicyView,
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
      isOwner: a => getPolicyView().isOwner(a),
      gate: t => getPolicyView().gate(t),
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

    // 1. sender_type === 'bot' is dropped
    expect(
      normalizeFeishuMessageEvent(
        {
          event: {
            sender: { sender_id: { open_id: 'ou_someone' }, sender_type: 'bot' },
            message: {
              message_id: 'om_1',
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

  it('normalizeFeishuCardAction rejects non-owner clicks and translates owner actions', () => {
    const config = FeishuSourceConfigSchema.parse({
      larkCliProfile: 'cli_a96cb1466af89cc4',
      ownerOpenId: 'ou_owner',
      allowedChats: ['oc_chat_1'],
    })
    expect(config.larkCliProfile).toBe('cli_a96cb1466af89cc4')

    // Non-owner click rejected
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
    ).toBeUndefined()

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
    ).toEqual({ kind: 'stop_ticket', ticketId: 'tkt_1' })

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
    ).toEqual({ kind: 'retry_ticket', ticketId: 'tkt_2' })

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

    // Backfill recovered om_missed_1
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

    const cursor = (await client.getCursor('feishu')) as { notices?: Array<{ subtype?: string }> } | null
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
})
