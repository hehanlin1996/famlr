import type { RpcRequest } from '../../src/bus/protocol.ts'
import type { OutboundMessage, Ticket } from '../../src/core/index.ts'
import type { FeishuNotice, LarkCommandResult } from '../../src/sources/feishu/types.ts'
import type { OutboxOutcome, OutboxRow } from '../../src/store/index.ts'
import { describe, expect, it } from 'vitest'
import { key } from '../../src/core/index.ts'
import { FeishuOutbox } from '../../src/sources/feishu/outbox.ts'

interface SettledRecord {
  id: string
  outcome: OutboxOutcome
}

interface OutboxHarness {
  outbox: FeishuOutbox
  rows: OutboxRow[]
  commands: string[][]
  settled: SettledRecord[]
  notices: FeishuNotice[]
  setStopped: (isNextStopped: boolean) => void
}

function makeOutboxRow(options: {
  id: string
  kind?: OutboundMessage['kind']
  ticketId?: string
  replyTo?: string
  threadId?: string
  text?: string
  card?: Record<string, unknown>
  cardJsonMeta?: string
  attachments?: Array<{ path: string, kind?: 'image' | 'file', name?: string }>
}): OutboxRow {
  const channelMeta: Record<string, unknown> = {}
  if (options.cardJsonMeta !== undefined) {
    channelMeta.cardJson = options.cardJsonMeta
  }
  return {
    id: options.id,
    ticketId: options.ticketId,
    source: 'feishu',
    channelKey: 'feishu:oc_rich_1',
    kind: options.kind ?? 'result',
    status: 'sending',
    attempts: 1,
    nextAttemptAt: 0,
    createdAt: '2026-12-02T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
    message: {
      idempotencyKey: options.id,
      ticketId: options.ticketId,
      channel: {
        source: 'feishu',
        thread: { source: 'feishu', id: options.threadId ?? 'oc_rich_1:om_thread_fallback' },
        ...(options.replyTo !== undefined && { replyTo: options.replyTo }),
        ...(Object.keys(channelMeta).length > 0 && { meta: channelMeta }),
      },
      kind: options.kind ?? 'result',
      text: options.text ?? '',
      ...(options.card !== undefined && { card: options.card }),
      ...(options.attachments !== undefined && { attachments: options.attachments }),
      at: '2026-12-02T10:00:00.000Z',
    },
  }
}

function createOutboxHarness(
  onExec?: (commandArguments: string[], callIndex: number) => LarkCommandResult,
  options?: {
    ticketsById?: ReadonlyMap<string, Ticket>
    onClaim?: () => Promise<OutboxRow[]>
  },
): OutboxHarness {
  const rows: OutboxRow[] = []
  const commands: string[][] = []
  const settled: SettledRecord[] = []
  const notices: FeishuNotice[] = []
  let isStopped = false

  const outbox = new FeishuOutbox({
    client: {
      claimOutbox: async () => {
        if (options?.onClaim) {
          return options.onClaim()
        }
        return rows.splice(0)
      },
      settleOutbox: async (id, outcome) => {
        settled.push({ id, outcome })
      },
      rpc: async <T = unknown>(request: RpcRequest): Promise<T> => {
        if (request.method === 'query' && request.target === 'ticket' && request.id !== undefined) {
          const found = options?.ticketsById?.get(request.id)
          if (found) {
            return found as T
          }
        }
        throw new Error('ticket not found')
      },
    },
    runner: {
      exec: async (commandArguments) => {
        const index = commands.length
        commands.push(commandArguments)
        if (onExec) {
          return onExec(commandArguments, index)
        }
        return { exitCode: 0, stdout: '{"ok":true}', stderr: '' }
      },
      spawnConsume: () => {
        throw new Error('spawnConsume not expected in outbox unit test')
      },
    },
    appendNotice: async (notice) => {
      notices.push(notice)
    },
    isStopped: () => isStopped,
  })

  return {
    outbox,
    rows,
    commands,
    settled,
    notices,
    setStopped: (isNextStopped) => {
      isStopped = isNextStopped
    },
  }
}

describe('feishu rich outbox delivery (cards, attachments, and partial retries)', () => {
  it('delivers interactive card payloads from message.card and channel.meta.cardJson with optional attachments', async () => {
    const harness = createOutboxHarness()
    const cardPayload = {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: 'Release Gate' } },
    }
    harness.rows.push(
      makeOutboxRow({
        id: 'idem-card-obj',
        replyTo: 'om_card_1',
        text: 'ignored when card is set',
        card: cardPayload,
        attachments: [{ path: '/srv/famlr-fixtures/diagram.webp' }],
      }),
      makeOutboxRow({
        id: 'idem-card-meta',
        replyTo: '',
        threadId: 'oc_rich_1:om_from_thread',
        cardJsonMeta: '{"config":{"wide_screen_mode":true}}',
      }),
    )

    await harness.outbox.drainOnce()

    expect(harness.settled).toEqual([
      { id: 'idem-card-obj', outcome: { status: 'sent' } },
      { id: 'idem-card-meta', outcome: { status: 'sent' } },
    ])

    const replyCommands = harness.commands.filter(command => command[1] === '+messages-reply')
    expect(replyCommands).toHaveLength(3)
    expect(replyCommands[0]).toEqual([
      'im',
      '+messages-reply',
      '--as',
      'bot',
      '--message-id',
      'om_card_1',
      '--msg-type',
      'interactive',
      '--content',
      JSON.stringify(cardPayload),
      '--reply-in-thread',
      '--idempotency-key',
      'idem-card-obj',
    ])
    expect(replyCommands[1]).toEqual([
      'im',
      '+messages-reply',
      '--as',
      'bot',
      '--message-id',
      'om_card_1',
      '--image',
      '/srv/famlr-fixtures/diagram.webp',
      '--reply-in-thread',
      '--idempotency-key',
      key('feishu-att', 'idem-card-obj', '0'),
    ])
    expect(replyCommands[2]).toContain('--msg-type')
    expect(replyCommands[2]).toContain('om_from_thread')
    expect(replyCommands[2]).toContain('{"config":{"wide_screen_mode":true}}')
  })

  it('delivers markdown plus multi-attachment sequences and skips blank markdown when attachments exist', async () => {
    const harness = createOutboxHarness()
    harness.rows.push(
      makeOutboxRow({
        id: 'idem-multi-att',
        replyTo: 'om_att_target',
        text: 'Build artifacts attached',
        attachments: [
          { path: '/srv/famlr-fixtures/chart.PNG' },
          { path: '/srv/famlr-fixtures/raw-shot.bin', kind: 'image' },
          { path: '/srv/famlr-fixtures/force-file.png', kind: 'file', name: 'force-file.png' },
          { path: '/srv/famlr-fixtures/bundle.tar.gz' },
          { path: '' },
        ],
      }),
      makeOutboxRow({
        id: 'idem-att-only',
        kind: 'attention',
        replyTo: 'om_att_only',
        text: ' '.repeat(3),
        attachments: [{ path: '/srv/famlr-fixtures/only.jpg' }],
      }),
      makeOutboxRow({
        id: 'idem-empty-both',
        kind: 'proactive',
        replyTo: 'om_empty_both',
        text: '',
        attachments: [],
      }),
    )

    await harness.outbox.drainOnce()

    expect(harness.settled).toEqual([
      { id: 'idem-multi-att', outcome: { status: 'sent' } },
      { id: 'idem-att-only', outcome: { status: 'sent' } },
      { id: 'idem-empty-both', outcome: { status: 'sent' } },
    ])

    const replyCommands = harness.commands.filter(command => command[1] === '+messages-reply')
    expect(replyCommands).toHaveLength(7)
    expect(replyCommands[0]).toContain('--markdown')
    expect(replyCommands[0]).toContain('Build artifacts attached')
    expect(replyCommands[1]).toContain('--image')
    expect(replyCommands[1]).toContain('/srv/famlr-fixtures/chart.PNG')
    expect(replyCommands[2]).toContain('--image')
    expect(replyCommands[2]).toContain('/srv/famlr-fixtures/raw-shot.bin')
    expect(replyCommands[3]).toContain('--file')
    expect(replyCommands[3]).toContain('/srv/famlr-fixtures/force-file.png')
    expect(replyCommands[4]).toContain('--file')
    expect(replyCommands[4]).toContain('/srv/famlr-fixtures/bundle.tar.gz')
    expect(replyCommands[5]).toContain('--image')
    expect(replyCommands[5]).toContain('/srv/famlr-fixtures/only.jpg')
    expect(replyCommands[6]).toContain('--markdown')
    expect(replyCommands[6]).toContain('om_empty_both')
  })

  it('settles retry or gone on partial attachment failure and preserves deterministic idempotency keys', async () => {
    let shouldFailSecondAttachment = true
    const harness = createOutboxHarness((commandArguments) => {
      if (shouldFailSecondAttachment && commandArguments.includes('/srv/famlr-fixtures/report.pdf')) {
        return { exitCode: 1, stdout: '', stderr: 'upload rate limited' }
      }
      if (commandArguments.includes('/srv/famlr-fixtures/withdrawn.pdf')) {
        return { exitCode: 1, stdout: '', stderr: 'message has been withdrawn' }
      }
      return { exitCode: 0, stdout: '{"ok":true}', stderr: '' }
    })

    const retryRow = makeOutboxRow({
      id: 'idem-partial-retry',
      replyTo: 'om_partial_1',
      text: 'Summary before attachment failure',
      attachments: [
        { path: '/srv/famlr-fixtures/ok.png' },
        { path: '/srv/famlr-fixtures/report.pdf' },
      ],
    })
    const withdrawnRow = makeOutboxRow({
      id: 'idem-partial-gone',
      replyTo: 'om_partial_2',
      text: 'Summary before withdrawn target',
      attachments: [{ path: '/srv/famlr-fixtures/withdrawn.pdf' }],
    })

    harness.rows.push(retryRow, withdrawnRow)
    await harness.outbox.drainOnce()

    expect(harness.settled).toEqual([
      { id: 'idem-partial-retry', outcome: { status: 'retry', error: 'upload rate limited' } },
      { id: 'idem-partial-gone', outcome: { status: 'gone', reason: 'message has been withdrawn' } },
    ])
    expect(harness.commands.some(command => command[1] === 'reactions')).toBe(false)

    const firstAttemptKeys = harness.commands
      .filter(command => command.includes('om_partial_1'))
      .map(command => command.at(-1))
    harness.commands.length = 0
    harness.settled.length = 0
    shouldFailSecondAttachment = false
    harness.rows.push(retryRow)
    await harness.outbox.drainOnce()

    const secondAttemptKeys = harness.commands
      .filter(command => command[1] === '+messages-reply')
      .map(command => command.at(-1))
    expect(secondAttemptKeys).toEqual(firstAttemptKeys)
    expect(harness.settled).toEqual([{ id: 'idem-partial-retry', outcome: { status: 'sent' } }])
    expect(harness.commands.some(command => command[1] === 'reactions')).toBe(true)
  })

  it('handles stop-mid-drain, concurrent drainOnce re-entrancy, stopped claim error, and reaction target fallbacks', async () => {
    let rowCount = 0
    const ticketWithoutFeishuChannel: Ticket = {
      id: 'tkt_local_only',
      slug: 'local-only',
      title: 'Local ticket',
      scope: 'Test ticket lookup fallback',
      origin: { triggerId: 'tr_1', triggerIds: ['tr_1'] },
      channels: [{ source: 'local', thread: { source: 'local', id: 'th_1' } }],
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: '2026-12-02T10:00:00.000Z',
      updatedAt: '2026-12-02T10:00:00.000Z',
    }
    const harness = createOutboxHarness(
      (commandArguments) => {
        if (commandArguments[1] === 'reactions') {
          return { exitCode: 1, stdout: '', stderr: '99991672 permission denied' }
        }
        rowCount += 1
        if (rowCount === 1) {
          harness.setStopped(true)
        }
        return { exitCode: 0, stdout: '{"ok":true}', stderr: '' }
      },
      { ticketsById: new Map([['tkt_local_only', ticketWithoutFeishuChannel]]) },
    )

    // Lookup fallback when ticket has no feishu channel -> falls back to row replyTo and hits permission_denied notice
    harness.rows.push(
      makeOutboxRow({
        id: 'idem-ticket-fallback',
        ticketId: 'tkt_local_only',
        replyTo: 'om_fb_target',
        text: 'first',
      }),
      makeOutboxRow({ id: 'idem-stop-2', replyTo: 'om_s2', text: 'second' }),
    )
    await harness.outbox.drainOnce()
    expect(harness.settled).toEqual([{ id: 'idem-ticket-fallback', outcome: { status: 'sent' } }])
    expect(harness.notices[0]?.subtype).toBe('permission_denied')

    await harness.outbox.maybeReactInbound('', true)
    await harness.outbox.maybeReactInbound(undefined, true)
    await harness.outbox.maybeReactInbound('om_skip', false)
    await harness.outbox.maybeReactInbound('om_after_disabled', true)
    await harness.outbox.drainOnce()
    expect(harness.settled).toHaveLength(1)

    // Concurrent drainOnce re-entrancy guard & claim error when stopped
    const claimGate = Promise.withResolvers<void>()
    const reentrantHarness = createOutboxHarness(undefined, {
      onClaim: async () => {
        await claimGate.promise
        reentrantHarness.setStopped(true)
        throw new Error('stopped during claim')
      },
    })
    const firstDrain = reentrantHarness.outbox.drainOnce()
    const secondDrain = reentrantHarness.outbox.drainOnce()
    claimGate.resolve()
    await Promise.all([firstDrain, secondDrain])
    expect(reentrantHarness.settled).toEqual([])

    // Exercise ticket feishu meta reactToMessageId, empty ticket replyTo fallback, empty attachment path filter, and pending reaction missing_scopes race
    const ticketWithFeishuMeta: Ticket = {
      ...ticketWithoutFeishuChannel,
      id: 'tkt_feishu_meta',
      channels: [{
        source: 'feishu',
        thread: { source: 'feishu', id: 'oc_rich_1:om_root' },
        meta: { reactToMessageId: 'om_from_ticket_meta' },
      }],
    }
    const ticketWithEmptyReplyTo: Ticket = {
      ...ticketWithoutFeishuChannel,
      id: 'tkt_feishu_empty',
      channels: [{
        source: 'feishu',
        thread: { source: 'feishu', id: 'oc_rich_1:om_root' },
        replyTo: '',
      }],
    }
    const reactionGate = Promise.withResolvers<void>()
    let shouldBlockReaction = true
    const raceCommands: string[][] = []
    const raceNotices: FeishuNotice[] = []
    const raceRows: OutboxRow[] = []
    const raceOutbox = new FeishuOutbox({
      client: {
        claimOutbox: async () => raceRows.splice(0),
        settleOutbox: async () => {},
        rpc: async <T = unknown>(request: RpcRequest): Promise<T> => {
          if (request.method === 'query' && request.target === 'ticket' && request.id === 'tkt_feishu_meta') {
            return ticketWithFeishuMeta as T
          }
          if (request.method === 'query' && request.target === 'ticket' && request.id === 'tkt_feishu_empty') {
            return ticketWithFeishuEmpty() as T
          }
          throw new Error('not found')
        },
      },
      runner: {
        exec: async (commandArguments) => {
          raceCommands.push(commandArguments)
          if (shouldBlockReaction && commandArguments[1] === 'reactions') {
            shouldBlockReaction = false
            await reactionGate.promise
            return {
              exitCode: 1,
              stdout: JSON.stringify({
                ok: false,
                error: {
                  subtype: 'missing_scope',
                  message: 'missing_scope',
                  missing_scopes: ['im:message.reaction:write'],
                },
              }),
              stderr: '',
            }
          }
          return { exitCode: 0, stdout: '{"ok":true}', stderr: '' }
        },
        spawnConsume: () => {
          throw new Error('not used')
        },
      },
      appendNotice: async (notice) => {
        raceNotices.push(notice)
      },
      isStopped: () => false,
    })
    function ticketWithFeishuEmpty(): Ticket {
      return ticketWithEmptyReplyTo
    }

    // 1) Hit ticket meta reactToMessageId & empty replyTo fallback + empty attachment path filter BEFORE disabling reactions
    shouldBlockReaction = false
    raceRows.push(
      makeOutboxRow({
        id: 'idem-ticket-meta-react',
        ticketId: 'tkt_feishu_meta',
        replyTo: 'om_reply_direct',
        text: 'hello',
        attachments: [{ path: '' }, { path: '/srv/famlr-fixtures/valid.png' }],
      }),
      makeOutboxRow({
        id: 'idem-ticket-empty-react',
        ticketId: 'tkt_feishu_empty',
        replyTo: 'om_reply_fallback',
        text: 'world',
      }),
    )
    await raceOutbox.drainOnce()
    expect(raceCommands.some(c => c[1] === 'reactions' && c.includes(JSON.stringify({ message_id: 'om_from_ticket_meta' })))).toBe(true)
    expect(raceCommands.some(c => c[1] === 'reactions' && c.includes(JSON.stringify({ message_id: 'om_reply_fallback' })))).toBe(true)

    // 2) Pending OnIt reaction fails with missing_scopes while DONE awaits it -> hits missingScopes notice & addReactionSafe reactionsDisabled early return
    shouldBlockReaction = true
    const pendingInbound = raceOutbox.maybeReactInbound('om_race_msg', true)
    raceRows.push(makeOutboxRow({ id: 'idem-race-done', replyTo: 'om_race_msg', text: 'done' }))
    const pendingDrain = raceOutbox.drainOnce()
    await Promise.resolve()
    reactionGate.resolve()
    await Promise.all([pendingInbound, pendingDrain])
    expect(raceNotices).toEqual([
      expect.objectContaining({
        subtype: 'missing_scope',
        missingScopes: ['im:message.reaction:write'],
      }),
    ])

    // 3) Overlapping maybeReactInbound for same messageId + non-Error rejections in runner/claimOutbox
    const dupReactionGate = Promise.withResolvers<void>()
    let reactionCallNumber = 0
    let shouldRejectClaimString = false
    let shouldRejectDeliveryString = true
    const stringRejectRows: OutboxRow[] = [
      makeOutboxRow({ id: 'idem-str-deliver', replyTo: 'om_str_1', text: 'boom' }),
      makeOutboxRow({ id: 'idem-str-react', replyTo: 'om_str_2', text: 'ok' }),
    ]
    const stringRejectSettled: SettledRecord[] = []
    async function rejectNonError(reason: unknown): Promise<never> {
      const deferred = Promise.withResolvers<never>()
      deferred.reject(reason)
      return deferred.promise
    }
    const edgeOutbox = new FeishuOutbox({
      client: {
        claimOutbox: async () => {
          if (shouldRejectClaimString) {
            return rejectNonError('claim string failure')
          }
          return stringRejectRows.splice(0)
        },
        settleOutbox: async (id, outcome) => {
          stringRejectSettled.push({ id, outcome })
        },
        rpc: async () => {
          throw new Error('unused')
        },
      },
      runner: {
        exec: async (commandArguments) => {
          if (shouldRejectDeliveryString && commandArguments[1] === '+messages-reply') {
            shouldRejectDeliveryString = false
            return rejectNonError('delivery string failure')
          }
          if (commandArguments[1] === 'reactions') {
            reactionCallNumber += 1
            if (reactionCallNumber === 1) {
              return rejectNonError('reaction string failure')
            }
            if (reactionCallNumber === 2) {
              await dupReactionGate.promise
            }
          }
          return { exitCode: 0, stdout: '{"ok":true}', stderr: '' }
        },
        spawnConsume: () => {
          throw new Error('unused')
        },
      },
      appendNotice: async () => {},
      isStopped: () => false,
    })

    await edgeOutbox.drainOnce()
    expect(stringRejectSettled).toEqual([
      { id: 'idem-str-deliver', outcome: { status: 'retry', error: 'delivery string failure' } },
      { id: 'idem-str-react', outcome: { status: 'sent' } },
    ])

    const dupFirst = edgeOutbox.maybeReactInbound('om_dup_same', true)
    const dupSecond = edgeOutbox.maybeReactInbound('om_dup_same', true)
    dupReactionGate.resolve()
    await Promise.all([dupFirst, dupSecond])

    shouldRejectClaimString = true
    await edgeOutbox.drainOnce()
  })
})
