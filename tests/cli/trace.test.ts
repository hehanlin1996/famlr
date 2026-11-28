import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  followLogFile,
  parseLogsArguments,
  readLastLogLines,
  resolveLogPath,
  runLogsCommand,
} from '../../src/cli/commands/index.ts'
import { formatTraceReport, queryTrace, runTraceCommand } from '../../src/cli/trace.ts'
import { key, threadKey } from '../../src/core/index.ts'
import { DurableOutbox, EffectsQueue, openSqliteStore } from '../../src/store/index.ts'

const temporaryDirectories: string[] = []

function makeTemporaryHome(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-trace-test-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  vi.restoreAllMocks()
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop()!
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('famlr trace', () => {
  it('returns cleanly without creating state.db when database is missing', () => {
    const famlrHome = makeTemporaryHome()
    const databasePath = path.join(famlrHome, 'state.db')
    const chunks: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk))
      return true
    })

    const report = queryTrace({ famlrHome })
    expect(report).toEqual({ exists: false, dbPath: databasePath, traces: [] })
    expect(formatTraceReport(report)).toContain('No state database found')

    const exitCode = runTraceCommand({ famlrHome })
    expect(exitCode).toBe(0)
    expect(chunks.join('')).toContain('No state database found')
    expect(fs.existsSync(databasePath)).toBe(false)
  })

  it('correlates trigger -> eval -> direct_reply and computes latency', () => {
    const famlrHome = makeTemporaryHome()
    const databasePath = path.join(famlrHome, 'state.db')
    const store = openSqliteStore(databasePath)
    try {
      const t0 = '2026-11-28T00:00:00.000Z'
      const tDecision = '2026-11-28T00:00:01.250Z'
      const tOutboxCreate = Date.parse('2026-11-28T00:00:01.300Z')
      const tOutboxSent = Date.parse('2026-11-28T00:00:01.800Z')
      const reference = { source: 'feishu', id: 'chat_1' }
      const tKey = threadKey(reference)

      store.triggers.save({
        id: 'trig_1',
        source: 'feishu',
        externalId: 'om_msg_1',
        threads: [reference],
        actor: { source: 'feishu', id: 'ou_1', name: 'Alice' },
        isOwner: true,
        strength: 'explicit',
        human: true,
        at: t0,
        text: 'hello',
        channel: { source: 'feishu', thread: reference, replyTo: 'om_msg_1' },
        meta: { messageId: 'om_msg_1', chatId: 'chat_1' },
      })
      store.triggers.saveDisposition('trig_1', {
        evalId: 'eval_1',
        decisionId: 'dec_1',
        at: tDecision,
      })
      store.decisions.save({
        id: 'dec_1',
        evalId: 'eval_1',
        threadKey: tKey,
        kind: 'direct_reply',
        matchedRules: [],
        reasons: [{ code: 'direct_reply' }],
        replyText: 'hi there',
        at: tDecision,
      })

      let currentNow = tOutboxCreate
      const outbox = new DurableOutbox(store, { now: () => currentNow })
      const directReplyKey = key('direct_reply', 'eval_1')
      outbox.send({
        idempotencyKey: directReplyKey,
        channel: { source: 'feishu', thread: reference, replyTo: 'om_msg_1' },
        kind: 'direct_reply',
        text: 'hi there',
        at: new Date(tOutboxCreate).toISOString(),
      })
      currentNow = tOutboxSent
      outbox.settle(directReplyKey, { status: 'sent' })
    }
    finally {
      store.close()
    }

    for (const lookupId of ['trig_1', 'eval_1', 'om_msg_1']) {
      const report = queryTrace({ famlrHome, id: lookupId })
      expect(report.exists).toBe(true)
      expect(report.traces).toHaveLength(1)
      const entry = report.traces[0]
      expect(entry.trigger.id).toBe('trig_1')
      expect(entry.trigger.messageId).toBe('om_msg_1')
      expect(entry.decision?.kind).toBe('direct_reply')
      expect(entry.outbox).toHaveLength(1)
      expect(entry.outbox[0].id).toBe(key('direct_reply', 'eval_1'))
      expect(entry.outbox[0].status).toBe('sent')
      expect(entry.latency.triggerToDecisionMs).toBe(1250)
      expect(entry.latency.triggerToOutboxMs).toBe(1300)
      expect(entry.latency.outboxDeliveryMs).toBe(500)
      expect(entry.latency.triggerToDeliveryMs).toBe(1800)
    }
  })

  it('correlates ticket, ack/result outbox, effects, main.notice, and outputs JSON', () => {
    const famlrHome = makeTemporaryHome()
    const databasePath = path.join(famlrHome, 'state.db')
    const store = openSqliteStore(databasePath)
    try {
      const t0 = '2026-11-28T01:00:00.000Z'
      const tDecision = '2026-11-28T01:00:02.000Z'
      const reference = { source: 'local', id: 'thread_1' }
      const tKey = threadKey(reference)

      store.triggers.save({
        id: 'trig_tkt',
        source: 'local',
        threads: [reference],
        actor: { source: 'local', id: 'owner' },
        isOwner: true,
        strength: 'explicit',
        human: true,
        at: t0,
        text: 'deploy service',
        channel: { source: 'local', thread: reference },
        meta: {},
      })
      store.triggers.saveDisposition('trig_tkt', {
        evalId: 'eval_tkt',
        decisionId: 'dec_tkt',
        acked: true,
        at: tDecision,
      })
      store.decisions.save({
        id: 'dec_tkt',
        evalId: 'eval_tkt',
        threadKey: tKey,
        kind: 'accept',
        matchedRules: [],
        reasons: [{ code: 'accepted' }],
        ticketId: 'tkt_1',
        at: tDecision,
      })
      store.tickets.save({
        id: 'tkt_1',
        slug: 'deploy-service',
        title: 'Deploy service',
        scope: 'work',
        origin: { triggerId: 'trig_tkt', triggerIds: ['trig_tkt'] },
        channels: [{ source: 'local', thread: reference }],
        inputs: [],
        undelivered: [],
        assignments: [
          {
            id: 'asg_1',
            state: 'completed',
            createdAt: tDecision,
            report: {
              state: 'ready',
              summary: 'Deployed cleanly',
              at: '2026-11-28T01:00:10.000Z',
            },
          },
        ],
        ended: { reason: 'ready', at: '2026-11-28T01:00:11.000Z' },
        createdAt: tDecision,
        updatedAt: '2026-11-28T01:00:11.000Z',
      })

      const outbox = new DurableOutbox(store, { now: () => Date.parse(tDecision) })
      outbox.send({
        idempotencyKey: key('ack', 'tkt_1', 'trig_tkt'),
        ticketId: 'tkt_1',
        channel: { source: 'local', thread: reference },
        kind: 'ack',
        text: 'Working on it',
        at: tDecision,
      })
      outbox.send({
        idempotencyKey: key('reply', 'tkt_1', 'result'),
        ticketId: 'tkt_1',
        channel: { source: 'local', thread: reference },
        kind: 'result',
        text: 'Done!',
        at: '2026-11-28T01:00:11.000Z',
      })

      const effects = new EffectsQueue(store, { now: () => Date.parse('2026-11-28T01:00:02.100Z') })
      effects.enqueue('executor.start', 'tkt_1', { ticketId: 'tkt_1', assignmentId: 'asg_1' })
      effects.enqueue('main.notice', key('report', 'tkt_1', 'asg_1', 'ready', '2026-11-28T01:00:10.000Z'), {
        text: '[Worker Report] Ticket tkt_1 (deploy-service) — state: ready',
      })
    }
    finally {
      store.close()
    }

    const chunks: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk))
      return true
    })

    const exitCode = runTraceCommand({ famlrHome, id: 'tkt_1', json: true })
    expect(exitCode).toBe(0)

    const parsed = JSON.parse(chunks.join('')) as ReturnType<typeof queryTrace>
    expect(parsed.exists).toBe(true)
    expect(parsed.traces).toHaveLength(1)
    const trace = parsed.traces[0]
    expect(trace.tickets).toHaveLength(1)
    expect(trace.tickets[0]).toMatchObject({
      id: 'tkt_1',
      slug: 'deploy-service',
      status: 'ready',
      summary: 'Deployed cleanly',
    })
    expect(trace.outbox.map(item => item.kind)).toEqual(['ack', 'result'])
    expect(trace.effects.map(effect => effect.kind)).toContain('executor.start')
    expect(trace.effects[0].createdAt).toBe('2026-11-28T01:00:02.100Z')
    expect(trace.mainNotices).toHaveLength(1)
    expect(trace.mainNotices[0].text).toContain('Ticket tkt_1')
  })

  it('exposes driver and model from latest assignment in text and JSON trace output', () => {
    const famlrHome = makeTemporaryHome()
    const databasePath = path.join(famlrHome, 'state.db')
    const store = openSqliteStore(databasePath)
    try {
      const t0 = '2026-11-28T02:00:00.000Z'
      const reference = { source: 'local', id: 'thread_drv' }
      const tKey = threadKey(reference)

      store.triggers.save({
        id: 'trig_drv',
        source: 'local',
        threads: [reference],
        actor: { source: 'local', id: 'owner' },
        isOwner: true,
        strength: 'explicit',
        human: true,
        at: t0,
        text: 'write unit tests',
        channel: { source: 'local', thread: reference },
        meta: {},
      })
      store.triggers.saveDisposition('trig_drv', {
        evalId: 'eval_drv',
        decisionId: 'dec_drv',
        acked: true,
        at: t0,
      })
      store.decisions.save({
        id: 'dec_drv',
        evalId: 'eval_drv',
        threadKey: tKey,
        kind: 'accept',
        matchedRules: [],
        reasons: [{ code: 'accepted' }],
        ticketId: 'tkt_drv',
        at: t0,
      })
      store.tickets.save({
        id: 'tkt_drv',
        slug: 'unit-tests',
        title: 'Write unit tests',
        scope: 'tests',
        origin: { triggerId: 'trig_drv', triggerIds: ['trig_drv'] },
        channels: [{ source: 'local', thread: reference }],
        inputs: [],
        undelivered: [],
        assignments: [
          {
            id: 'asg_1',
            state: 'interrupted',
            driver: 'claude',
            createdAt: t0,
          },
          {
            id: 'asg_2',
            state: 'running',
            driver: 'codex',
            model: 'o3',
            createdAt: '2026-11-28T02:01:00.000Z',
          },
        ],
        createdAt: t0,
        updatedAt: '2026-11-28T02:01:00.000Z',
      })
    }
    finally {
      store.close()
    }

    const report = queryTrace({ famlrHome, id: 'tkt_drv' })
    expect(report.traces[0]?.tickets[0]).toMatchObject({
      id: 'tkt_drv',
      driver: 'codex',
      model: 'o3',
    })

    const text = formatTraceReport(report)
    expect(text).toContain('driver=codex model=o3')

    const chunks: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk))
      return true
    })
    runTraceCommand({ famlrHome, id: 'tkt_drv', json: true })
    const parsed = JSON.parse(chunks.join('')) as ReturnType<typeof queryTrace>
    expect(parsed.traces[0]?.tickets[0]?.driver).toBe('codex')
    expect(parsed.traces[0]?.tickets[0]?.model).toBe('o3')
  })
})

describe('famlr logs', () => {
  it('parses flag-first arguments with daemon as default target', () => {
    expect(parseLogsArguments([])).toEqual({ target: 'daemon', lines: 100, follow: false })
    expect(parseLogsArguments(['-f'])).toEqual({ target: 'daemon', lines: 100, follow: true })
    expect(parseLogsArguments(['--lines', '20'])).toEqual({ target: 'daemon', lines: 20, follow: false })
    expect(parseLogsArguments(['feishu', '--lines', '5', '--follow'])).toEqual({
      target: 'feishu',
      lines: 5,
      follow: true,
    })
  })

  it('resolves target log paths and trims trailing empty newline cleanly', async () => {
    const famlrHome = makeTemporaryHome()
    expect(resolveLogPath(famlrHome, 'daemon')).toBe(path.join(famlrHome, 'logs', 'daemon.log'))
    expect(resolveLogPath(famlrHome, 'feishu')).toBe(path.join(famlrHome, 'logs', 'sources', 'feishu.log'))
    expect(resolveLogPath(famlrHome, 'cron')).toBe(path.join(famlrHome, 'logs', 'sources', 'cron.log'))

    const daemonLog = resolveLogPath(famlrHome, 'daemon')
    fs.mkdirSync(path.dirname(daemonLog), { recursive: true })
    fs.writeFileSync(daemonLog, 'line1\nline2\nline3\n', 'utf8')

    expect(readLastLogLines(daemonLog, 2)).toBe('line2\nline3')
    expect(readLastLogLines(daemonLog, 1)).toBe('line3')

    const chunks: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk))
      return true
    })
    await runLogsCommand(famlrHome, ['--lines', '2'])
    expect(chunks.join('')).toBe('line2\nline3\n')
  })

  it('follows appended log lines and stops cleanly on abort', async () => {
    const famlrHome = makeTemporaryHome()
    const daemonLog = resolveLogPath(famlrHome, 'daemon')
    fs.mkdirSync(path.dirname(daemonLog), { recursive: true })
    fs.writeFileSync(daemonLog, 'boot\n', 'utf8')

    const controller = new AbortController()
    const chunks: string[] = []
    const followPromise = followLogFile(daemonLog, {
      lines: 5,
      signal: controller.signal,
      write: (text) => {
        chunks.push(text)
      },
    })

    setTimeout(() => {
      fs.appendFileSync(daemonLog, 'next-line\n', 'utf8')
    }, 30)
    setTimeout(() => {
      controller.abort()
    }, 120)

    await followPromise
    expect(chunks.join('')).toBe('boot\nnext-line\n')
  })
})
