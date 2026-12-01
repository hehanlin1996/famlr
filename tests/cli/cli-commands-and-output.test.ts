import type {
  AgentPaneState,
  EnsureAgentPaneSpec,
  PaneInfo,
  TerminalHost,
} from '../../src/agent/terminal-host.ts'
import type { TraceReport } from '../../src/cli/trace.ts'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BusClient } from '../../src/bus/client.ts'
import { tryBusRpc } from '../../src/cli/commands/helpers.ts'
import {
  attachAgent,
  daemonStartBackground,
  daemonStartForeground,
  daemonStatus,
  daemonStop,
  followLogFile,
  goalsList,
  goalsShow,
  goalsUpdateStatus,
  parseLogsArguments,
  policyPause,
  policyResume,
  policyRollback,
  policyShow,
  restartAll,
  runDoctor,
  runDoctorCommand,
  runInternalCommand,
  runLogsCommand,
  sourcesDisable,
  sourcesEnable,
  sourcesList,
  sourcesLogs,
  sourcesShow,
  startAll,
  statusAll,
  stopAll,
  ticketsList,
  ticketsShow,
} from '../../src/cli/commands/index.ts'
import { initFamlrHome } from '../../src/cli/init.ts'
import { runCli } from '../../src/cli/run.ts'
import { formatTraceReport, queryTrace, runTraceCommand } from '../../src/cli/trace.ts'
import { FamlrDaemon } from '../../src/daemon/daemon.ts'
import { sleep } from '../../src/shared/runtime.ts'
import { openSqliteStore } from '../../src/store/index.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

class MockTerminalHost implements TerminalHost {
  private readonly panes = new Map<string, PaneInfo>()
  private seq = 0

  async ensureSession(): Promise<void> {}

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    const existing = this.panes.get(spec.agentName)
    if (existing) {
      return existing
    }
    this.seq += 1
    const pane: PaneInfo = {
      paneId: `w1:p${this.seq}`,
      agentName: spec.agentName,
      state: 'idle',
      cwd: spec.cwd,
      kind: spec.kind,
      sessionId: `sess-${this.seq}`,
    }
    this.panes.set(spec.agentName, pane)
    return pane
  }

  async getAgentState(agentName: string): Promise<AgentPaneState> {
    return this.panes.get(agentName)?.state ?? 'missing'
  }

  async getAgentInfo(agentName: string): Promise<PaneInfo | undefined> {
    return this.panes.get(agentName)
  }

  async submitPrompt(): Promise<void> {}
  async sendKeys(): Promise<void> {}
  async readOutput(): Promise<string> {
    return ''
  }

  async reportMetadata(): Promise<void> {}
  async closePane(): Promise<void> {}
  attachCommand(agentName: string): string[] {
    return ['herdr', 'agent', 'attach', agentName]
  }
}

const temporaryDirectories: string[] = []
const activeDaemons: FamlrDaemon[] = []
const activeHomesToStop: string[] = []
const originalPath = process.env.PATH
const originalFamlrHome = process.env.FAMLR_HOME

function makeTemporaryDirectory(prefix: string): string {
  const directory = createShortTestTemporaryDirectory(prefix)
  temporaryDirectories.push(directory)
  return directory
}

function writeExecutable(directory: string, name: string, scriptBody: string): string {
  const filePath = path.join(directory, name)
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 })
  return filePath
}

async function captureStdout(callback: () => Promise<number> | number): Promise<{ code: number, stdout: string }> {
  const chunks: string[] = []
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString())
    return true
  })
  try {
    const code = await callback()
    return { code, stdout: chunks.join('') }
  }
  finally {
    spy.mockRestore()
  }
}

function makeFakeLarkCliScript(): string {
  return `
const args = process.argv.slice(2);
const joined = args.join(' ');
if (joined.includes('auth status')) {
  if (process.env.FAKE_LARK_BAD_AUTH === '1') {
    console.log('not-json');
    process.exit(0);
  }
  if (process.env.FAKE_LARK_ARRAY_AUTH === '1') {
    console.log('[]');
    process.exit(0);
  }
  console.log(JSON.stringify({ user: { openId: 'ou_probed_owner' } }));
  process.exit(0);
}
if (joined.includes('/open-apis/bot/v3/info')) {
  console.log(JSON.stringify({ bot: { open_id: 'ou_probed_bot' } }));
  process.exit(0);
}
process.exit(1);
`
}

afterEach(async () => {
  process.env.PATH = originalPath
  if (originalFamlrHome === undefined) {
    delete process.env.FAMLR_HOME
  }
  else {
    process.env.FAMLR_HOME = originalFamlrHome
  }
  delete process.env.FAKE_LARK_BAD_AUTH
  delete process.env.FAKE_LARK_ARRAY_AUTH

  for (const home of activeHomesToStop.splice(0)) {
    try {
      await stopAll(home)
    }
    catch {
      // ignore cleanup errors
    }
  }
  for (const daemon of activeDaemons.splice(0)) {
    await daemon.stop()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('e2e CLI gap coverage: init', () => {
  it('supports default FAMLR_HOME, idempotent re-init, owner update, and probeBins=false', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-gap-init-')
    process.env.FAMLR_HOME = famlrHome
    const first = await initFamlrHome(undefined, { probeBins: false, ownerOpenId: 'ou_1' })
    expect(first.policyRevision).toBe(1)
    expect(first.probes).toEqual({})
    expect(fs.existsSync(path.join(famlrHome, 'wiki', 'USER.md'))).toBe(true)
    expect(fs.existsSync(path.join(famlrHome, 'wiki', 'IDENTITY.md'))).toBe(true)

    const second = await initFamlrHome(famlrHome, { ownerOpenId: 'ou_2' })
    expect(second.policyRevision).toBe(2)
    expect(second.sources).toEqual(expect.arrayContaining(['local', 'cron', 'telemetry', 'feishu']))

    const third = await initFamlrHome(famlrHome)
    expect(third.policyRevision).toBe(2)
  })

  it('probes lark-cli identity when enableFeishu is true and handles missing or invalid lark-cli', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-gap-init-feishu-')
    const binDirectory = makeTemporaryDirectory('famlr-gap-bin-')
    writeExecutable(binDirectory, 'lark-cli', makeFakeLarkCliScript())
    process.env.PATH = `${binDirectory}:${originalPath ?? ''}`

    const okResult = await runCli([
      '--home',
      famlrHome,
      'init',
      '--enable-feishu',
      '--lark-profile',
      'work',
    ])
    expect(okResult).toBe(0)
    const feishu = await sourcesShow(famlrHome, 'feishu')
    expect(feishu.enabled).toBe(true)
    expect(feishu.config).toMatchObject({
      ownerOpenId: 'ou_probed_owner',
      botOpenId: 'ou_probed_bot',
      larkCliProfile: 'work',
    })

    process.env.FAKE_LARK_BAD_AUTH = '1'
    const badHome = makeTemporaryDirectory('famlr-gap-init-feishu-bad-')
    await initFamlrHome(badHome, { enableFeishu: true })

    process.env.FAKE_LARK_ARRAY_AUTH = '1'
    const arrayHome = makeTemporaryDirectory('famlr-gap-init-feishu-arr-')
    await initFamlrHome(arrayHome, { enableFeishu: true })

    process.env.PATH = '/nonexistent-bin-dir'
    const noLarkHome = makeTemporaryDirectory('famlr-gap-init-nolark-')
    const noLarkStore = openSqliteStore(path.join(noLarkHome, 'state.db'))
    noLarkStore.close()
    await expect(initFamlrHome(noLarkHome, { enableFeishu: true })).rejects.toThrow('git executable not found')
  })
})

describe('e2e CLI gap coverage: internal commands', () => {
  it('handles hook-event with Claude, Codex, Agy, stdin JSON, and missing sessionId', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-gap-internal-')
    await initFamlrHome(famlrHome, { probeBins: false })
    const daemon = new FamlrDaemon({ famlrHome, host: new MockTerminalHost(), evalWindowMs: 10, passIntervalMs: 5000 })
    activeDaemons.push(daemon)
    await daemon.start()

    const c1 = await captureStdout(async () => runInternalCommand(famlrHome, 'hook-event', [
      '--agent',
      'famlr-main',
      '--event',
      'stop',
      '--session-id',
      'sess-explicit',
    ]))
    expect(c1.stdout).toBe('{}\n')

    await captureStdout(async () => runInternalCommand(famlrHome, 'hook-event', ['{"session_id":"sess-claude"}']))
    await captureStdout(async () => runInternalCommand(famlrHome, 'hook-event', ['{"thread-id":"sess-codex"}']))
    await captureStdout(async () => runInternalCommand(famlrHome, 'hook-event', ['{"conversationId":"sess-agy"}']))
    await captureStdout(async () => runInternalCommand(famlrHome, 'hook-event', ['not-json', '{bad-json', '{}']))

    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true })
    try {
      const promise = captureStdout(async () => runInternalCommand(famlrHome, 'hook-event', []))
      process.stdin.emit('data', Buffer.from('{"sessionId":"sess-stdin"}'))
      process.stdin.emit('end')
      const stdinResult = await promise
      expect(stdinResult.code).toBe(0)

      const timeoutPromise = captureStdout(async () => runInternalCommand(famlrHome, 'hook-event', []))
      const timeoutResult = await timeoutPromise
      expect(timeoutResult.code).toBe(0)
    }
    finally {
      if (ttyDescriptor) {
        Object.defineProperty(process.stdin, 'isTTY', ttyDescriptor)
      }
    }
  })

  it('handles source-cron, source-feishu, source-telemetry, and --socket override', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-gap-internal-src-')
    await initFamlrHome(famlrHome, { probeBins: false })
    const daemon = new FamlrDaemon({ famlrHome, host: new MockTerminalHost(), evalWindowMs: 10, passIntervalMs: 5000 })
    activeDaemons.push(daemon)
    await daemon.start()

    expect(await runInternalCommand(famlrHome, 'source-cron', [])).toBe(0)
    expect(await runInternalCommand(famlrHome, 'source-feishu', ['--socket', daemon.socketPath])).toBe(0)
    const telemetry = await captureStdout(async () => runInternalCommand(famlrHome, 'source-telemetry', [`--socket=${daemon.socketPath}`]))
    expect(telemetry.code).toBe(0)
    const noHome = await captureStdout(async () => runInternalCommand('', 'source-telemetry', ['--socket', daemon.socketPath]))
    expect(noHome.code).toBe(0)
  })
})

describe('e2e CLI gap coverage: doctor', () => {
  it('covers text, json, missing/available drivers, initialized/uninitialized home, and daemon states', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-gap-doctor-')
    const siblingRoot = makeTemporaryDirectory('famlr-gap-sibling-')
    fs.mkdirSync(path.join(siblingRoot, 'cli'), { recursive: true })
    fs.mkdirSync(path.join(siblingRoot, 'mcp'), { recursive: true })
    fs.writeFileSync(path.join(siblingRoot, 'mcp', 'bin.js'), '', 'utf8')
    const fakeCliEntry = path.join(siblingRoot, 'cli', 'main.js')

    const binDirectory = makeTemporaryDirectory('famlr-gap-docbin-')
    const okBin = writeExecutable(binDirectory, 'ok-tool', 'console.log("1.0.0");')
    const badBin = writeExecutable(binDirectory, 'bad-tool', 'process.exit(1);')

    const failRun = await captureStdout(async () => runDoctorCommand({
      famlrHome,
      json: false,
      env: {
        nodeVersion: '22.0.0',
        resolveExecutable: () => {},
        daemonStatusFn: async () => ({ running: false }),
      },
    }))
    expect(failRun.code).toBe(1)
    expect(failRun.stdout).toContain('Doctor result: FAIL')
    expect(failRun.stdout).toContain('not initialized')

    const sqliteFail = await captureStdout(async () => runDoctorCommand({
      famlrHome,
      json: true,
      env: {
        nodeVersion: '24.0.0',
        hasNodeSqlite: () => false,
        resolveExecutable: command => (command === 'herdr' ? badBin : undefined),
        cliEntryPath: fakeCliEntry,
        daemonStatusFn: async () => ({ running: true }),
      },
    }))
    expect(sqliteFail.code).toBe(1)
    expect(sqliteFail.stdout).toContain('missing built-in node:sqlite')

    await initFamlrHome(famlrHome, { probeBins: false })
    const passRun = await captureStdout(async () => runDoctorCommand({
      famlrHome,
      json: false,
      env: {
        nodeVersion: '24.1.0',
        hasNodeSqlite: () => true,
        resolveExecutable: command => (['git', 'herdr', 'famlr-mcp', 'claude', 'lark-cli'].includes(command) ? okBin : undefined),
        daemonStatusFn: async () => ({ running: true, pid: 4242, socketPath: path.join(famlrHome, 'doc.sock') }),
      },
    }))
    expect(passRun.code).toBe(0)
    expect(passRun.stdout).toContain('Doctor result: PASS')
    expect(passRun.stdout).toContain('running (pid=4242)')
  })
})

describe('e2e CLI gap coverage: policy, daemon, lifecycle, and attach', () => {
  it('covers offline policy, sources, tickets, goals, and error branches', async () => {
    const uninitializedHome = makeTemporaryDirectory('famlr-gap-uninit-')
    await expect(policyShow(uninitializedHome)).rejects.toThrow('Policy has not been initialized')

    const famlrHome = makeTemporaryDirectory('famlr-gap-offline-')
    await initFamlrHome(famlrHome, { probeBins: false })
    const currentPolicy = await policyShow(famlrHome)
    expect(currentPolicy.revision).toBe(1)
    const pausedPolicy = await policyPause(famlrHome)
    expect(pausedPolicy.value.paused).toBe(true)
    const resumedPolicy = await policyResume(famlrHome)
    expect(resumedPolicy.value.paused).toBe(false)
    const rolledBack = await policyRollback(famlrHome, 1)
    expect(rolledBack.revision).toBe(4)
    await expect(policyRollback(famlrHome, 999)).rejects.toThrow('Unknown policy revision')

    const listedSources = await sourcesList(famlrHome)
    expect(listedSources.length).toBeGreaterThanOrEqual(4)
    const disabledCron = await sourcesDisable(famlrHome, 'cron')
    expect(disabledCron.enabled).toBe(false)
    const enabledCron = await sourcesEnable(famlrHome, 'cron')
    expect(enabledCron.enabled).toBe(true)
    await expect(sourcesShow(famlrHome, 'missing')).rejects.toThrow('Unknown source')

    const store = openSqliteStore(path.join(famlrHome, 'state.db'))
    const now = new Date().toISOString()
    const goal = store.goals.create({
      id: 'goal_offline_1',
      slug: 'offline-goal',
      title: 'Offline Goal',
      status: 'active',
      wikiPath: 'goals/offline-goal.md',
      channel: { source: 'local', thread: { source: 'local', id: 'th_offline_1' } },
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
    })
    store.close()
    const listedGoals = await goalsList(famlrHome, 'active')
    expect(listedGoals.items).toHaveLength(1)
    const shownGoal = await goalsShow(famlrHome, goal.id)
    expect(shownGoal.id).toBe(goal.id)
    const updatedGoal = await goalsUpdateStatus(famlrHome, goal.id, 'paused', 'later')
    expect(updatedGoal.goal.status).toBe('paused')
    const listedTickets = await ticketsList(famlrHome)
    expect(listedTickets.items).toEqual([])
    await expect(ticketsShow(famlrHome, 'missing')).rejects.toThrow('Unknown ticket')

    fs.writeFileSync(path.join(famlrHome, 'famlr.sock'), 'not-a-socket', 'utf8')
    expect(await tryBusRpc(famlrHome, { method: 'daemonStatus' })).toBeUndefined()
  })

  it('covers daemon foreground, background, stop, restart, and lifecycle start/stop/restart/status', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-gap-daemon-')
    await initFamlrHome(famlrHome, { probeBins: false })
    activeHomesToStop.push(famlrHome)

    expect(await daemonStop(famlrHome)).toEqual({ stopped: false })
    fs.writeFileSync(path.join(famlrHome, 'famlr.lock'), '99999999\n', 'utf8')
    expect(await daemonStop(famlrHome)).toEqual({ stopped: false })

    fs.writeFileSync(path.join(famlrHome, 'famlr.lock'), `${process.pid}\n`, 'utf8')
    const offlineWithPid = await daemonStatus(famlrHome)
    expect(offlineWithPid.running).toBe(false)
    expect(offlineWithPid.pid).toBe(process.pid)
    fs.unlinkSync(path.join(famlrHome, 'famlr.lock'))

    const fgHome = makeTemporaryDirectory('famlr-gap-daemon-fg-')
    await initFamlrHome(fgHome, { probeBins: false })
    const fgPromise = daemonStartForeground(fgHome)
    let fgStatus = await daemonStatus(fgHome)
    while (fgStatus.running !== true) {
      await sleep(25)
      fgStatus = await daemonStatus(fgHome)
    }
    await sleep(100)
    process.emit('SIGINT')
    process.emit('SIGINT')
    await fgPromise

    const distributionCli = path.resolve('dist/cli/main.js')
    const bg1 = await daemonStartBackground(famlrHome, distributionCli)
    expect(bg1.running).toBe(true)
    const bg2 = await daemonStartBackground(famlrHome, distributionCli)
    expect(bg2.running).toBe(true)
    const stopped = await daemonStop(famlrHome)
    expect(stopped.stopped).toBe(true)

    const started = await startAll(famlrHome, distributionCli, { noWeb: true })
    expect(started.web).toBeNull()
    const st = await statusAll(famlrHome)
    expect(st.daemon.running).toBe(true)
    const stoppedAll = await stopAll(famlrHome)
    expect(stoppedAll.daemon.stopped).toBe(true)
  }, 20_000)

  it('covers attachAgent with fake herdr and missing herdr', async () => {
    const binDirectory = makeTemporaryDirectory('famlr-gap-herdr-')
    writeExecutable(binDirectory, 'herdr', 'process.exit(0);')
    process.env.PATH = `${binDirectory}:${originalPath ?? ''}`

    expect(await attachAgent('main', 's1')).toBe(0)
    expect(await attachAgent('t_1', 's1')).toBe(0)
    expect(await attachAgent('worker-t_1', 's1')).toBe(0)

    process.env.PATH = '/nonexistent-bin-dir'
    await expect(attachAgent('main', 's1')).rejects.toThrow('herdr executable not found')
  })
})

describe('e2e CLI gap coverage: logs, trace, and runCli', () => {
  it('covers parseLogsArguments, runLogsCommand, followLogFile, and sourcesLogs', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-gap-logs-')
    fs.mkdirSync(path.join(famlrHome, 'logs', 'sources'), { recursive: true })
    const daemonLog = path.join(famlrHome, 'logs', 'daemon.log')
    fs.writeFileSync(daemonLog, 'line1\nline2\nline3\n', 'utf8')

    expect(parseLogsArguments(['cron', '--lines', '5', '-f'])).toEqual({ target: 'cron', lines: 5, follow: true })
    expect(() => parseLogsArguments(['--lines', '0'])).toThrow('Invalid --lines value')
    expect(sourcesLogs(famlrHome, 'missing', 5)).toBe('')

    const out = await captureStdout(async () => {
      await runLogsCommand(famlrHome, ['daemon', '-n', '2'])
      await runLogsCommand(famlrHome, ['missing-source'])
      return 0
    })
    expect(out.stdout).toContain('line2')

    const aborted = new AbortController()
    aborted.abort()
    await followLogFile(daemonLog, { signal: aborted.signal, write: () => {} })

    const controller = new AbortController()
    const followed: string[] = []
    const followPromise = followLogFile(daemonLog, {
      lines: 2,
      signal: controller.signal,
      write: (text) => {
        followed.push(text)
      },
    })
    fs.appendFileSync(daemonLog, 'line4\n', 'utf8')
    await sleep(300)
    fs.writeFileSync(daemonLog, 'reset\n', 'utf8')
    await sleep(300)
    controller.abort()
    await followPromise
    expect(followed.join('')).toContain('line4')
    expect(followed.join('')).toContain('reset')
  })

  it('covers trace formatting and runTraceCommand branches', async () => {
    const uninitializedHome = makeTemporaryDirectory('famlr-gap-trace-uninit-')
    const noDatabase = await captureStdout(() => runTraceCommand({ famlrHome: uninitializedHome }))
    expect(noDatabase.stdout).toContain('No state database found')

    const famlrHome = makeTemporaryDirectory('famlr-gap-trace-')
    await initFamlrHome(famlrHome, { probeBins: false })
    const emptyResult = await captureStdout(() => runTraceCommand({ famlrHome }))
    expect(emptyResult.stdout).toContain('No matching triggers found.')

    const report: TraceReport = {
      exists: true,
      dbPath: path.join(famlrHome, 'state.db'),
      traces: [
        {
          trigger: { id: 'tr1', source: 'feishu', at: '2026-01-01T00:00:00.000Z', human: true, messageId: 'om_1', text: 'hello', meta: {} },
          evalId: 'ev1',
          decision: { id: 'd1', evalId: 'ev1', kind: 'accept', at: '2026-01-01T00:00:01.000Z' },
          tickets: [{ id: 'tk1', slug: 's1', title: 'S1', status: 'in_progress', summary: 'work', driver: 'codex', model: 'gpt', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:01.000Z' }],
          outbox: [
            { id: 'ob1', source: 'feishu', channelKey: 'feishu:c1', kind: 'result', status: 'sent', attempts: 1, textPreview: 'ok', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:02.000Z' },
            { id: 'ob2', source: 'feishu', channelKey: 'feishu:c1', kind: 'ack', status: 'pending', attempts: 0, textPreview: 'ack', createdAt: 'bad', updatedAt: '2026-01-01T00:00:02.000Z' },
          ],
          effects: [{ id: 1, kind: 'deliver', state: 'done', key: 'k1', attempts: 1, createdAtMs: 0, updatedAtMs: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
          mainNotices: [{ id: 2, kind: 'main_notice', key: 'mn2', state: 'pending', attempts: 0, createdAtMs: 0, updatedAtMs: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
          latency: { triggerToDecisionMs: 1000 },
        },
        {
          trigger: { id: 'tr2', source: 'local', at: '2026-01-01T00:00:00.000Z', human: true, text: 'hello 2', meta: {} },
          evalId: 'ev2',
          tickets: [{ id: 'tk2', slug: 's2', title: 'S2', status: 'achieved', summary: 'done', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:01.000Z' }],
          outbox: [],
          effects: [],
          mainNotices: [],
          latency: {},
        },
        {
          trigger: { id: 'tr3', source: 'cron', at: '2026-01-01T00:00:00.000Z', human: false, text: 'cron tick', meta: {} },
          tickets: [],
          outbox: [],
          effects: [],
          mainNotices: [],
          latency: {},
        },
      ],
    }
    const formatted = formatTraceReport(report)
    expect(formatted).toContain('Eval: ev1 -> Decision: accept')
    expect(formatted).toContain('Eval: ev2 (pending)')
    expect(formatted).toContain('(+2000ms)')
    expect(formatted).toContain('Effect: #1')
    expect(formatted).toContain('Notice: #2')
  })

  it('covers runCli lifecycle, daemon, web, and attach commands', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-gap-runcli-life-')
    await initFamlrHome(famlrHome, { probeBins: false })
    activeHomesToStop.push(famlrHome)

    const binDirectory = makeTemporaryDirectory('famlr-gap-runbin-')
    writeExecutable(binDirectory, 'herdr', 'process.exit(0);')
    process.env.PATH = `${binDirectory}:${originalPath ?? ''}`

    const originalArgv1 = process.argv[1]
    process.argv[1] = path.resolve('dist/cli/main.js')
    try {
      for (const commandArguments of [
        ['start', '--no-web'],
        ['status'],
        ['restart', '--no-web'],
        ['stop'],
        ['daemon', 'start'],
        ['daemon', 'status'],
        ['daemon', 'restart'],
        ['daemon', 'stop'],
        ['web', 'status'],
        ['attach', 'main'],
      ]) {
        const result = await captureStdout(async () => runCli(['--home', famlrHome, ...commandArguments]))
        expect(result.code).toBe(0)
      }
    }
    finally {
      process.argv[1] = originalArgv1
    }
  }, 20_000)

  it('covers runCli error branches and send wait with direct_reply', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-gap-runcli-err-')
    await initFamlrHome(famlrHome, { probeBins: false })

    await expect(runCli(['--home', famlrHome, 'stop', 'extra'])).rejects.toThrow('Usage: famlr stop')
    await expect(runCli(['--home', famlrHome, 'status', 'extra'])).rejects.toThrow('Usage: famlr status')
    await expect(runCli(['--home', famlrHome, 'daemon', 'bad'])).rejects.toThrow('Unknown daemon action')
    await expect(runCli(['--home', famlrHome, 'send'])).rejects.toThrow('Usage: famlr send')
    await expect(runCli(['--home', famlrHome, 'send', 'hi', '--timeout', '-1'])).rejects.toThrow('Invalid --timeout')
    await expect(runCli(['--home', famlrHome, 'trace', '--limit', '0'])).rejects.toThrow('Invalid --limit')
    await expect(runCli(['--home', famlrHome, 'goals', 'bad', 'g1'])).rejects.toThrow('Unknown goals action')
    await expect(runCli(['--home', famlrHome, 'sources', 'bad', 'cron'])).rejects.toThrow('Unknown sources action')

    const daemon = new FamlrDaemon({ famlrHome, host: new MockTerminalHost(), evalWindowMs: 10, passIntervalMs: 5000 })
    activeDaemons.push(daemon)
    await daemon.start()

    const client = new BusClient(daemon.socketPath)
    const sendPromise = captureStdout(async () => runCli(['--home', famlrHome, 'send', 'Reply me', '--thread', 't-reply', '--wait', '--timeout', '5000']))
    let triggerId: string | undefined
    while (triggerId === undefined) {
      await sleep(25)
      const traceReport = queryTrace({ famlrHome, limit: 10 })
      triggerId = traceReport.traces[0]?.trigger.id
    }
    await client.rpc({ method: 'route', triggerId, outcome: { kind: 'direct_reply', text: 'Pong!' } })
    const sendResult = await sendPromise
    expect(sendResult.stdout.trim()).toBe('Pong!')
  }, 20_000)

  it('covers remaining CLI branch gaps across runCli, sources-logs, doctor, helpers, and init', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-gap-branches-')
    const originalGitGlobal = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = path.join(famlrHome, 'no-such-gitconfig')
    try {
      await initFamlrHome(famlrHome, { probeBins: false })
    }
    finally {
      if (originalGitGlobal === undefined) {
        delete process.env.GIT_CONFIG_GLOBAL
      }
      else {
        process.env.GIT_CONFIG_GLOBAL = originalGitGlobal
      }
    }

    const store = openSqliteStore(path.join(famlrHome, 'state.db'))
    const now = new Date().toISOString()
    const goal = store.goals.create({
      id: 'goal_br_1',
      slug: 'branch-goal',
      title: 'Branch Goal',
      status: 'active',
      wikiPath: 'goals/branch-goal.md',
      channel: { source: 'local', thread: { source: 'local', id: 'th_br_1' } },
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
    })
    store.close()

    const listedGoals = await goalsList(famlrHome)
    expect(listedGoals.items).toHaveLength(1)
    const achievedGoal = await goalsUpdateStatus(famlrHome, goal.id, 'achieved')
    expect(achievedGoal.goal.status).toBe('achieved')
    const endedTickets = await ticketsList(famlrHome, true)
    expect(endedTickets.items).toEqual([])
    const activeTickets = await ticketsList(famlrHome, false)
    expect(activeTickets.items).toEqual([])

    const siblingDoctor = await runDoctor(famlrHome, {
      resolveExecutable: command => (['git', 'herdr'].includes(command) ? process.execPath : undefined),
      cliEntryPath: '',
      daemonStatusFn: async () => ({ running: false }),
    })
    expect(siblingDoctor.famlrHome).toBe(famlrHome)
    const defaultDoctor = await runDoctor(famlrHome)
    expect(defaultDoctor.famlrHome).toBe(famlrHome)
  })

  it('covers remaining runCli, logs follow, and tryBusRpc error branches', async () => {
    const famlrHome = makeTemporaryDirectory('famlr-gap-branches-2-')
    await initFamlrHome(famlrHome, { probeBins: false })
    const store = openSqliteStore(path.join(famlrHome, 'state.db'))
    const now = new Date().toISOString()
    const goal = store.goals.create({
      id: 'goal_br_2',
      slug: 'branch-goal-2',
      title: 'Branch Goal 2',
      status: 'active',
      wikiPath: 'goals/branch-goal-2.md',
      channel: { source: 'local', thread: { source: 'local', id: 'th_br_2' } },
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
    })
    store.close()

    expect(parseLogsArguments(['daemon', 'extra', '--unknown'])).toEqual({ target: 'daemon', lines: 100, follow: false })
    expect(() => parseLogsArguments(['--lines'])).toThrow('Invalid --lines value')

    const missingLog = path.join(famlrHome, 'logs', 'missing.log')
    await followLogFile(missingLog, { signal: AbortSignal.timeout(300), write: () => {} })

    const followOut = await captureStdout(async () => {
      setTimeout(() => process.emit('SIGINT'), 60)
      await runLogsCommand(famlrHome, ['--follow'])
      return 0
    })
    expect(followOut.code).toBe(0)

    const emptyOut = await captureStdout(async () => {
      for (const arguments_ of [
        [],
        ['help'],
        ['-h'],
        ['--home', famlrHome, 'daemon'],
        ['--home', famlrHome, 'tickets'],
        ['--home', famlrHome, 'goals'],
        ['--home', famlrHome, 'goals', 'list', '--status', 'invalid'],
        ['--home', famlrHome, 'goals', 'close', goal.id],
        ['--home', famlrHome, 'sources'],
        ['--home', famlrHome, 'sources', 'logs', 'cron', '--lines', 'bad'],
        ['--home', famlrHome, 'policy'],
        ['--home', famlrHome, 'trace', 'tr1', 'tr2', '--unknown'],
      ]) {
        await runCli(arguments_)
      }
      return 0
    })
    expect(emptyOut.code).toBe(0)
    await expect(runCli(['--home'])).rejects.toThrow('Unknown command: --home')
    await expect(runCli(['--home', famlrHome, 'policy', 'rollback', '0'])).rejects.toThrow('Usage: famlr policy rollback')

    const daemon = new FamlrDaemon({ famlrHome, host: new MockTerminalHost(), evalWindowMs: 10, passIntervalMs: 5000 })
    activeDaemons.push(daemon)
    await daemon.start()
    await expect(tryBusRpc(famlrHome, {
      method: 'policyAction',
      action: 'retryTicket',
      ticketId: 'missing',
      actor: { source: 'local', id: 'cli:owner' },
    })).rejects.toThrow()
  }, 20_000)

  it('covers init missing lark-cli with git present, lifecycle web start/restart, and trace/attach defaults', async () => {
    const gitOnlyBin = makeTemporaryDirectory('famlr-gap-gitonly-')
    fs.symlinkSync('/usr/bin/git', path.join(gitOnlyBin, 'git'))
    process.env.PATH = gitOnlyBin
    const noLarkHome = makeTemporaryDirectory('famlr-gap-nolark-git-')
    const noLarkResult = await initFamlrHome(noLarkHome, { enableFeishu: true })
    expect(noLarkResult.policyRevision).toBe(1)

    process.env.PATH = originalPath
    const lifeHome = makeTemporaryDirectory('famlr-gap-life-web-')
    await initFamlrHome(lifeHome, { probeBins: false })
    activeHomesToStop.push(lifeHome)
    const distributionCli = path.resolve('dist/cli/main.js')
    const started = await startAll(lifeHome, distributionCli, { host: '127.0.0.1', port: 0 })
    expect(started.web?.running).toBe(true)
    const restarted = await restartAll(lifeHome, distributionCli)
    expect(restarted.web?.running).toBe(true)
    await stopAll(lifeHome)

    const traceReport: TraceReport = {
      exists: true,
      dbPath: path.join(lifeHome, 'state.db'),
      traces: [{
        trigger: { id: 'tr_noms', source: 'local', at: '2026-01-01T00:00:00.000Z', human: true, text: 'hi', meta: {} },
        decision: { id: 'd_noms', evalId: 'ev_noms', kind: 'ignore', at: '2026-01-01T00:00:01.000Z' },
        tickets: [],
        outbox: [],
        effects: [],
        mainNotices: [],
        latency: {},
      }],
    }
    expect(formatTraceReport(traceReport)).toContain('Eval: none -> Decision: ignore')

    const herdrBin = makeTemporaryDirectory('famlr-gap-herdr-def-')
    writeExecutable(herdrBin, 'herdr', 'process.exit(0);')
    process.env.PATH = `${herdrBin}:${originalPath ?? ''}`
    expect(await attachAgent()).toBe(0)
    const attachResult = await captureStdout(async () => runCli(['--home', lifeHome, 'attach']))
    expect(attachResult.code).toBe(0)

    await followLogFile(path.join(lifeHome, 'no-such-dir', 'a.log'), { signal: AbortSignal.timeout(50) })
    const emptyHerdr = writeExecutable(herdrBin, 'empty-herdr', '')
    const emptyDoctor = await runDoctor(lifeHome, {
      resolveExecutable: command => (['git', 'herdr'].includes(command) ? emptyHerdr : undefined),
      daemonStatusFn: async () => ({ running: false }),
    })
    expect(emptyDoctor.ok).toBe(false)
  }, 20_000)
})
