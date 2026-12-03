import type { DriverKind } from '../../src/agent/driver.ts'
import type { EnsureAgentPaneSpec, PaneInfo, TerminalHost } from '../../src/agent/terminal-host.ts'
import type { Ticket, Trigger } from '../../src/core/index.ts'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuiltinDrivers, DRIVER_KINDS, validateExecutorRouteDriver } from '../../src/agent/driver.ts'
import {
  installExecutorSandboxShims,
  isDirectoryExecutable,
  resolveExecutorShimDirectory,
} from '../../src/agent/drivers/executor-sandbox.ts'
import { formatCandidateEnvelope, formatWorkerEnvelope } from '../../src/agent/prompt-composer.ts'
import { PaneLifecycle } from '../../src/agent/session/pane-lifecycle.ts'
import { SessionManager } from '../../src/agent/session/session-manager.ts'
import { isIdleCloseableState } from '../../src/agent/session/types.ts'
import { WorkerSlots } from '../../src/agent/session/worker-slots.ts'
import {
  applyPersistedPaneFields,
  cleanupEndedTicketWorktree,
  isMainSpecMismatched,
  parseWikiRepositories,
  readMainLaunchSpec,
  resolveTicketRepo,
  resolveWorkerWorkspace,
  sanitizeWorktreeSegment,
  writeMainLaunchSpec,
} from '../../src/agent/session/worktree-manager.ts'
import { defaultExecCommand } from '../../src/agent/terminal/types.ts'
import { BusClient } from '../../src/bus/client.ts'
import { BusServer } from '../../src/bus/server.ts'
import { buildPolicyView, Engine } from '../../src/core/index.ts'
import { createMcpTools } from '../../src/mcp/tools.ts'
import { DurableOutbox, EffectsQueue, openSqliteStore, PolicyConfigSchema } from '../../src/store/index.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

const GIT_BIN = fs.existsSync('/usr/bin/git') ? '/usr/bin/git' : '/usr/local/bin/git'
const SH_BIN = '/bin/sh'
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeShortDirectory(prefix: string): string {
  const directory = createShortTestTemporaryDirectory(prefix)
  cleanupCallbacks.push(() => {
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

function initGitRepoWithCommit(repoPath: string): void {
  fs.mkdirSync(repoPath, { recursive: true })
  execFileSync(GIT_BIN, ['init', '-b', 'main', repoPath], { stdio: 'ignore' })
  execFileSync(GIT_BIN, ['-C', repoPath, 'config', 'user.name', 'Famlr Test'], { stdio: 'ignore' })
  execFileSync(GIT_BIN, ['-C', repoPath, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
  fs.writeFileSync(path.join(repoPath, '.gitignore'), 'node_modules/\n', 'utf8')
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Sample Repo\n', 'utf8')
  execFileSync(GIT_BIN, ['-C', repoPath, 'add', '.gitignore', 'README.md'], { stdio: 'ignore' })
  execFileSync(GIT_BIN, ['-C', repoPath, 'commit', '-m', 'chore: initial commit'], { stdio: 'ignore' })
}

function readGitStatusPorcelain(repoOrWorktreePath: string): string {
  return execFileSync(GIT_BIN, ['-C', repoOrWorktreePath, 'status', '--porcelain'], {
    encoding: 'utf8',
  })
}

function runShellPathCommandSync(
  commandName: string,
  arguments_: string[],
  environment: NodeJS.ProcessEnv,
): { status: number | null, stdout: string, stderr: string } {
  const result = spawnSync(SH_BIN, ['-c', 'exec "$0" "$@"', commandName, ...arguments_], {
    env: environment,
    encoding: 'utf8',
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

async function runAsyncProcess(
  command: string,
  arguments_: string[],
  environment: NodeJS.ProcessEnv,
): Promise<{ status: number | null, stdout: string, stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, arguments_, { env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({ status: code, stdout, stderr })
    })
  })
}

class InMemoryHost implements TerminalHost {
  private counter = 0
  readonly panes = new Map<string, PaneInfo>()
  readonly specs = new Map<string, EnsureAgentPaneSpec>()
  readonly submitted: Array<{ agentName: string, text: string }> = []
  readonly closedPaneIds: string[] = []
  sendKeysError?: unknown

  async ensureSession(): Promise<void> {}

  async ensureAgentPane(spec: EnsureAgentPaneSpec): Promise<PaneInfo> {
    this.specs.set(spec.agentName, spec)
    const existing = this.panes.get(spec.agentName)
    if (existing && existing.state !== 'missing') {
      return existing
    }
    this.counter += 1
    const created: PaneInfo = {
      paneId: `pane-${this.counter}`,
      agentName: spec.agentName,
      state: 'idle',
      cwd: spec.cwd,
      sessionId: `sess-${this.counter}`,
    }
    this.panes.set(spec.agentName, created)
    return created
  }

  async getAgentState(agentName: string): Promise<PaneInfo['state']> {
    return this.panes.get(agentName)?.state ?? 'missing'
  }

  async getAgentInfo(agentName: string): Promise<PaneInfo | undefined> {
    return this.panes.get(agentName)
  }

  async submitPrompt(agentName: string, text: string): Promise<void> {
    this.submitted.push({ agentName, text })
    const pane = this.panes.get(agentName)
    if (pane) {
      pane.state = 'working'
    }
  }

  async sendKeys(): Promise<void> {
    if (this.sendKeysError !== undefined) {
      throw this.sendKeysError
    }
  }

  async readOutput(): Promise<string> {
    return ''
  }

  async reportMetadata(): Promise<void> {}

  async closePane(paneId: string): Promise<void> {
    this.closedPaneIds.push(paneId)
    for (const [name, pane] of this.panes) {
      if (pane.paneId === paneId) {
        this.panes.delete(name)
      }
    }
  }

  attachCommand(agentName: string): string[] {
    return ['herdr', 'attach', agentName]
  }
}

function writeHostMockBinaries(hostBinDirectory: string, larkLogPath: string): { cliMainTs: string, famlrBinPath: string } {
  fs.mkdirSync(hostBinDirectory, { recursive: true })
  const larkMockPath = path.join(hostBinDirectory, 'lark-cli')
  fs.writeFileSync(
    larkMockPath,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${larkLogPath}'\nprintf '{"ok":true}\\n'\n`,
    { mode: 0o755 },
  )
  const cliMainTs = path.resolve(import.meta.dirname, '../../src/cli/main.ts')
  const famlrBinPath = path.join(hostBinDirectory, 'famlr')
  fs.writeFileSync(
    famlrBinPath,
    `#!/bin/sh\nexec '${process.execPath}' '${cliMainTs}' "$@"\n`,
    { mode: 0o755 },
  )
  return { cliMainTs, famlrBinPath }
}

function verifyDriverRoleAcrossTargets(options: {
  drivers: ReturnType<typeof createBuiltinDrivers>
  kind: DriverKind
  role: 'main' | 'executor'
  root: string
  standaloneRepo: string
  primaryRepo: string
  linkedWorktree: string
}): void {
  const { drivers, kind, role, root, standaloneRepo, primaryRepo, linkedWorktree } = options
  const driver = drivers[kind]
  const targets = [
    ['standalone', standaloneRepo],
    ['worktree', linkedWorktree],
  ] as const
  for (const [label, targetCwd] of targets) {
    const model = kind === 'agy' && role === 'executor' ? 'agy-orchestrator-pro' : `${kind}-model`
    driver.prepareLaunch({
      agentName: `${role}-${kind}-${label}`,
      role,
      ...(role === 'executor' && { ticketId: `tkt_${kind}_${label}` }),
      famlrHome: path.join(root, 'famlr-home'),
      runtimeDir: path.join(root, 'runtime', `${role}-${kind}-${label}`),
      socketPath: path.join(root, 'famlr.sock'),
      busToken: `tok-${role}`,
      systemPrompt: `Prompt for ${kind} (${role})`,
      model,
      cwd: targetCwd,
    })
    expect(readGitStatusPorcelain(standaloneRepo)).toBe('')
    expect(readGitStatusPorcelain(primaryRepo)).toBe('')
    expect(readGitStatusPorcelain(linkedWorktree)).toBe('')
  }
}

afterEach(async () => {
  for (const cleanup of cleanupCallbacks.splice(0).toReversed()) {
    await cleanup()
  }
})

describe('blueprint §4.1 deterministic invariants (sandbox, envelopes, and worktrees)', () => {
  it('invariant 2 (Zero Shell Write-Escape): blocks lark-cli writes and famlr/BusClient admin escalation while allowing read-only context and hook-event', async () => {
    const root = makeShortDirectory('famlr-inv2-')
    const famlrHome = path.join(root, 'home')
    const hostBinDirectory = path.join(root, 'host-bin')
    const larkLogPath = path.join(root, 'lark-calls.log')
    fs.writeFileSync(larkLogPath, '', 'utf8')
    const { cliMainTs, famlrBinPath } = writeHostMockBinaries(hostBinDirectory, larkLogPath)

    fs.mkdirSync(path.join(famlrHome, 'runtime'), { recursive: true })
    const socketPath = path.join(famlrHome, 'runtime', 'famlr.sock')
    const adminToken = 'tok-admin-secret'
    const executorToken = 'tok-executor-scoped'
    fs.writeFileSync(path.join(famlrHome, 'runtime', 'bus.token'), `${adminToken}\n`, { mode: 0o600 })
    fs.writeFileSync(`${socketPath}.token`, `${adminToken}\n`, { mode: 0o600 })

    const store = openSqliteStore(path.join(famlrHome, 'state.db'))
    const localRecord = {
      id: 'local',
      title: 'Local',
      kind: 'daemon',
      command: '',
      mode: 'auto' as const,
      enabled: true,
      config: {},
    }
    store.sources.save(localRecord)
    const outbox = new DurableOutbox(store)
    const policy = PolicyConfigSchema.parse({})
    const hookEvents: Array<{ agentName: string, event: string }> = []
    const sourceMap = new Map([[localRecord.id, localRecord]])
    const engine = new Engine({
      repo: store,
      policy: buildPolicyView(policy, sourceMap),
      assessor: { enqueue: () => {}, cancel: () => {}, isBusy: () => false },
      executor: { startTicket: () => {}, deliverInputs: () => {}, resumeTicket: () => {}, stopTicket: () => {} },
      outbox,
    })
    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: () => buildPolicyView(policy, sourceMap),
      authTokens: { admin: adminToken, executor: executorToken },
      onHookEvent: async (payload) => {
        hookEvents.push({ agentName: String(payload.agentName), event: String(payload.event) })
        return { ok: true }
      },
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanupCallbacks.push(async () => {
      await server.close()
      store.close()
    })

    const baseHostPath = [hostBinDirectory, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter)
    const previousPath = process.env.PATH
    let launchEnvironment: NodeJS.ProcessEnv = {}
    try {
      process.env.PATH = baseHostPath
      const drivers = createBuiltinDrivers()
      const spec = drivers.claude.prepareLaunch({
        agentName: 'worker-tkt_inv2',
        role: 'executor',
        ticketId: 'tkt_inv2',
        famlrHome,
        runtimeDir: path.join(root, 'runtime', 'worker-tkt_inv2'),
        socketPath,
        busToken: executorToken,
        famlrBin: famlrBinPath,
        systemPrompt: 'Executor prompt',
        cwd: makeShortDirectory('famlr-inv2-cwd-'),
      })
      launchEnvironment = { ...process.env, ...spec.env }
    }
    finally {
      process.env.PATH = previousPath
    }

    // 1) lark-cli im +messages-reply -> exit 126, zero downstream calls
    const replyAttempt = runShellPathCommandSync(
      'lark-cli',
      ['im', '+messages-reply', '--message-id', 'om_1', '--markdown', 'hi'],
      launchEnvironment,
    )
    expect(replyAttempt.status).toBe(126)
    expect(replyAttempt.stderr).toContain('Direct lark-cli write commands are forbidden')
    expect(fs.readFileSync(larkLogPath, 'utf8')).toBe('')

    // 2) lark-cli im +messages-send & other write/malformed flags -> exit 126, zero downstream calls
    const sendAttempt = runShellPathCommandSync(
      'lark-cli',
      ['im', '+messages-send', '--chat-id', 'oc_1', '--text', 'hi'],
      launchEnvironment,
    )
    expect(sendAttempt.status).toBe(126)
    expect(runShellPathCommandSync('lark-cli', ['--profile'], launchEnvironment).status).toBe(126)
    expect(runShellPathCommandSync('lark-cli', ['--profile=custom', 'docs', '+get'], launchEnvironment).status).toBe(126)
    expect(fs.readFileSync(larkLogPath, 'utf8')).toBe('')

    // 3) Read-only lark-cli --profile custom im +messages-mget -> exit 0, forwarded to mock lark-cli
    const readAttempt = runShellPathCommandSync(
      'lark-cli',
      ['--profile', 'custom', 'im', '+messages-mget', '--message-ids', 'om_1'],
      launchEnvironment,
    )
    expect(readAttempt.status).toBe(0)
    const threadReadAttempt = runShellPathCommandSync(
      'lark-cli',
      ['--profile=custom', 'im', '+threads-messages-list', '--thread-id', 'omt_1'],
      launchEnvironment,
    )
    expect(threadReadAttempt.status).toBe(0)
    const recordedLarkCalls = fs.readFileSync(larkLogPath, 'utf8').trim().split('\n')
    expect(recordedLarkCalls).toEqual([
      '--profile custom im +messages-mget --message-ids om_1',
      '--profile=custom im +threads-messages-list --thread-id omt_1',
    ])

    // 4a) Clearing FAMLR_BUS_TOKEN and invoking `famlr send "bypass"` via Executor PATH -> exit 126, zero DB writes
    const environmentWithoutToken: NodeJS.ProcessEnv = { ...launchEnvironment }
    delete environmentWithoutToken.FAMLR_BUS_TOKEN
    const famlrSendShimAttempt = runShellPathCommandSync('famlr', ['send', 'bypass'], environmentWithoutToken)
    expect(famlrSendShimAttempt.status).toBe(126)
    expect(famlrSendShimAttempt.stderr).toContain('Direct famlr CLI commands are forbidden')

    // 4b) Defense-in-depth: invoking real CLI entry directly without FAMLR_BUS_TOKEN still fails (no bus.token fallback!)
    const directBypassAttempt = await runAsyncProcess(
      process.execPath,
      [cliMainTs, 'send', 'bypass'],
      environmentWithoutToken,
    )
    expect(directBypassAttempt.status).not.toBe(0)

    // 4c) BusClient under FAMLR_ROLE=executor without FAMLR_BUS_TOKEN throws 401 on submitTrigger and daemonStatus
    const savedRole = process.env.FAMLR_ROLE
    const savedToken = process.env.FAMLR_BUS_TOKEN
    try {
      process.env.FAMLR_ROLE = 'executor'
      delete process.env.FAMLR_BUS_TOKEN
      const unauthExecutorClient = new BusClient(socketPath, { famlrHome })
      await expect(unauthExecutorClient.submitTrigger({
        source: 'local',
        threads: [{ source: 'local', id: 'bypass-thread' }],
        actor: { source: 'local', id: 'spoof' },
        at: '2026-12-02T10:00:00.000Z',
        text: 'bypass trigger',
      })).rejects.toMatchObject({ statusCode: 401 })
      await expect(unauthExecutorClient.rpc({ method: 'daemonStatus' })).rejects.toMatchObject({ statusCode: 401 })
    }
    finally {
      if (savedRole === undefined) {
        delete process.env.FAMLR_ROLE
      }
      else {
        process.env.FAMLR_ROLE = savedRole
      }
      if (savedToken === undefined) {
        delete process.env.FAMLR_BUS_TOKEN
      }
      else {
        process.env.FAMLR_BUS_TOKEN = savedToken
      }
    }

    expect(outbox.list().total).toBe(0)
    const triggerCountRow = store.db.prepare('SELECT COUNT(*) AS count FROM triggers').get() as { count: number }
    expect(triggerCountRow.count).toBe(0)

    // 5) famlr internal hook-event is permitted through the executor sandbox shim and reaches BusServer
    const hookAttempt = await runAsyncProcess(
      SH_BIN,
      ['-c', 'exec "$0" "$@"', 'famlr', 'internal', 'hook-event', '--agent', 'worker-tkt_inv2', '--event', 'stop'],
      launchEnvironment,
    )
    expect(hookAttempt.stderr).toBe('')
    expect(hookAttempt.status).toBe(0)
    expect(hookEvents).toEqual([{ agentName: 'worker-tkt_inv2', event: 'stop' }])
  })

  it('covers executor-sandbox noexec fallback, undefined PATH fallback, and missing downstream binary exit 127', async () => {
    const root = makeShortDirectory('famlr-sandbox-edge-')
    const customHome = path.join(root, 'fake-home')
    const runtimeOnNoexec = path.join(root, 'simulated-noexec-rt')
    const fallbackShimDirectory = resolveExecutorShimDirectory(runtimeOnNoexec, {
      homeDir: customHome,
      isExecutableDir: () => false,
    })
    expect(fallbackShimDirectory).toContain(path.join(customHome, '.cache', 'famlr-exec-shims'))
    expect(isDirectoryExecutable('/proc/1/root/definitely-not-writable')).toBe(false)

    // Exercise tryRealpath catch branch when custom isExecutableDir returns true before directory creation
    expect(() => installExecutorSandboxShims({
      runtimeDir: path.join(root, 'uncreated-rt'),
      isExecutableDir: () => true,
    })).toThrow()

    // Exercise undefined process.env.PATH fallback (`options.basePath ?? process.env.PATH ?? ''`)
    const savedPath = process.env.PATH
    try {
      delete process.env.PATH
      const emptyPathResult = installExecutorSandboxShims({
        runtimeDir: path.join(root, 'empty-env-path-rt'),
      })
      expect(emptyPathResult.pathEnv).toBe(emptyPathResult.shimBinDir)
      // Also exercise buildMcpServerEnvironment when process.env.PATH is undefined and validateExecutorRouteDriver with empty installed set
      createBuiltinDrivers().dsh.prepareLaunch({
        agentName: 'main-empty-path',
        role: 'main',
        runtimeDir: path.join(root, 'dsh-empty-path-rt'),
        socketPath: path.join(root, 's.sock'),
        systemPrompt: 'prompt',
        cwd: root,
      })
      expect(validateExecutorRouteDriver('codex', PolicyConfigSchema.parse({}), () => new Set())).toContain('Available drivers: none')
    }
    finally {
      process.env.PATH = savedPath
    }

    const { shimBinDir, pathEnv } = installExecutorSandboxShims({
      runtimeDir: path.join(root, 'path-lookup-rt'),
      famlrInvocation: ['famlr'],
      basePath: `${fallbackShimDirectory}:/usr/bin:/bin`,
    })
    expect(pathEnv.startsWith(`${shimBinDir}${path.delimiter}`)).toBe(true)

    const isolatedEnvironment: NodeJS.ProcessEnv = { PATH: `${shimBinDir}:/usr/bin:/bin` }
    const missingLark = runShellPathCommandSync('lark-cli', ['im', '+messages-mget', '--message-ids', 'om_1'], isolatedEnvironment)
    expect(missingLark.status).toBe(127)
    expect(missingLark.stderr).toContain('lark-cli executable not found')

    const missingFamlr = runShellPathCommandSync('famlr', ['internal', 'hook-event', '--agent', 'a', '--event', 'stop'], isolatedEnvironment)
    expect(missingFamlr.status).toBe(127)
    expect(missingFamlr.stderr).toContain('famlr executable not found')

    // Also cover defaultExecCommand ENOENT non-numeric exit code branch
    const missingExec = await defaultExecCommand('/definitely/missing/famlr-bin', [])
    expect(missingExec).toEqual({ stdout: '', stderr: '', exitCode: 1 })
  })

  it('invariant 3 (Zero Unresolvable Tool Reference): every ID required by famlr_decide_candidate and famlr_handback is an exact substring of its runtime envelope', async () => {
    const root = makeShortDirectory('famlr-inv3-')
    const wikiDirectory = path.join(root, 'wiki')
    const runtimeDirectory = path.join(root, 'runtime')
    const socketPath = path.join(root, 'inv3.sock')
    fs.mkdirSync(wikiDirectory, { recursive: true })

    const store = openSqliteStore(path.join(root, 'state.db'))
    const localRecord = {
      id: 'local',
      title: 'Local',
      kind: 'daemon',
      command: '',
      mode: 'auto' as const,
      enabled: true,
      config: {},
    }
    store.sources.save(localRecord)
    const outbox = new DurableOutbox(store)
    const effects = new EffectsQueue(store)
    const host = new InMemoryHost()
    const policy = PolicyConfigSchema.parse({})
    let nowIso = '2026-12-02T10:00:00.000Z'

    const managerReference: { current?: SessionManager } = {}
    const sourceMap = new Map([[localRecord.id, localRecord]])
    const engine = new Engine({
      repo: store,
      policy: buildPolicyView(policy, sourceMap),
      assessor: {
        enqueue: candidate => managerReference.current!.enqueue(candidate),
        cancel: evalId => managerReference.current!.cancel(evalId),
      },
      executor: {
        startTicket: (ticketId, assignmentId) => managerReference.current!.startTicket(ticketId, assignmentId),
        deliverInputs: (ticketId, inputIds) => managerReference.current!.deliverInputs(ticketId, inputIds),
        stopTicket: (ticketId, reason) => managerReference.current!.stopTicket(ticketId, reason),
        resumeTicket: (ticketId, assignmentId) => managerReference.current!.resumeTicket(ticketId, assignmentId),
      },
      outbox,
      now: () => nowIso,
      config: { evalWindowMs: 0 },
    })
    const manager = new SessionManager({
      store,
      outbox,
      effects,
      engine,
      host,
      drivers: createBuiltinDrivers(),
      getPolicy: () => policy,
      wikiDir: wikiDirectory,
      famlrHome: root,
      defaultCwd: root,
      runtimeDir: runtimeDirectory,
      socketPath,
      detectInstalledDrivers: () => new Set<DriverKind>(['claude', 'codex']),
      now: () => nowIso,
    })
    managerReference.current = manager

    const server = new BusServer({
      store,
      outbox,
      engine,
      policyView: () => buildPolicyView(policy, sourceMap),
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanupCallbacks.push(async () => {
      await server.close()
      store.close()
    })

    // Seed diverse ticket states & source bindings to exercise selectRecentCandidateTickets & isIdleCloseableState
    const seedOldReady: Ticket = {
      id: 'ticket_old_ready',
      slug: 'old-ready',
      title: 'Expired ready ticket',
      scope: 'Old scope',
      origin: { triggerId: 'trg_old', triggerIds: ['trg_old'] },
      channels: [{ source: 'local', thread: { source: 'local', id: 'oc_1:om_old' } }],
      inputs: [],
      undelivered: [],
      assignments: [],
      ended: { reason: 'ready', at: '2026-11-30T08:00:00.000Z' },
      createdAt: '2026-11-30T07:00:00.000Z',
      updatedAt: '2026-11-30T08:00:00.000Z',
    }
    expect(isIdleCloseableState(seedOldReady)).toBe(true)
    const seedAttentionViaFollow: Ticket = {
      id: 'ticket_attn_follow',
      slug: 'attn-follow',
      title: 'Attention via follow',
      scope: 'Needs owner input',
      origin: { triggerId: 'trg_attn', triggerIds: ['trg_attn'] },
      channels: [],
      follows: [{ id: 'flw_1', ref: { source: 'local', id: 'oc_1:om_follow' }, createdAt: nowIso }],
      attention: { id: 'att_1', question: 'Which region?', at: nowIso },
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: nowIso,
      updatedAt: '2026-12-02T09:50:00.000Z',
    }
    const seedMandateOpen: Ticket = {
      id: 'ticket_mandate_open',
      slug: 'mandate-open',
      title: 'Mandate open ticket',
      scope: 'Answered attention with no assignments',
      origin: { triggerId: 'trg_mandate', triggerIds: ['trg_mandate'] },
      channels: [],
      mandate: { policyRevision: 1, source: 'local', scope: 'default', strength: 'explicit', basis: 'owner', actorId: 'ou_owner', matchedRules: ['owner'], at: nowIso },
      attention: { id: 'att_2', question: 'Done?', at: nowIso, answeredAt: nowIso },
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: nowIso,
      updatedAt: '2026-12-02T09:40:00.000Z',
    }
    const seedOtherSource: Ticket = {
      id: 'ticket_other_src',
      slug: 'other-src',
      title: 'GitHub ticket',
      scope: 'Other source',
      origin: { triggerId: 'trg_gh', triggerIds: ['trg_gh'] },
      channels: [{ source: 'github', thread: { source: 'github', id: 'pr-1' } }],
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    store.tickets.save(seedOldReady)
    store.tickets.save(seedAttentionViaFollow)
    store.tickets.save(seedMandateOpen)
    store.tickets.save(seedOtherSource)

    const initialTrigger: Trigger = {
      id: 'trg_inv3_base',
      source: 'local',
      threads: [{ source: 'local', id: 'oc_1:om_base' }],
      actor: { source: 'local', id: 'ou_owner' },
      isOwner: true,
      strength: 'explicit',
      at: nowIso,
      text: 'Prepare deployment checklist',
      channel: { source: 'local', thread: { source: 'local', id: 'oc_1:om_base' }, replyTo: 'om_base' },
      meta: {},
    }
    engine.receive(initialTrigger)
    engine.evaluateDue()
    const acceptedBase = engine.decide(initialTrigger.id, {
      kind: 'accept',
      title: 'Deployment Checklist',
      slug: 'deploy-checklist',
      scope: 'Prepare checklist',
    })
    const attachTargetTicketId = acceptedBase.ticketId!
    await effects.drain()
    nowIso = '2026-12-02T10:05:00.000Z'
    engine.report(attachTargetTicketId, {
      state: 'ready',
      summary: 'Checklist v1 ready',
      at: nowIso,
    })
    await effects.drain()

    // Deliver a new [FAMLR CANDIDATE] to famlr-main and verify evalId, triggerId, and attach.ticketId are exact substrings
    const mainPane = host.panes.get('famlr-main')
    if (mainPane) {
      mainPane.state = 'idle'
    }
    nowIso = '2026-12-02T10:10:00.000Z'
    const followupCandidateTrigger: Trigger = {
      id: 'trg_inv3_cand',
      source: 'local',
      threads: [{ source: 'local', id: 'oc_1:om_new_root' }],
      actor: { source: 'local', id: 'ou_owner' },
      isOwner: true,
      strength: 'explicit',
      at: nowIso,
      text: 'Add rollback section to deployment checklist',
      meta: {},
    }
    engine.receive(followupCandidateTrigger)
    engine.evaluateDue()
    const expectedCandidate = engine.candidate(followupCandidateTrigger.id)!
    await effects.drain()

    const candidateEnvelope = host.submitted.findLast(item => item.agentName === 'famlr-main')!.text
    expect(candidateEnvelope).toContain('[FAMLR CANDIDATE]')
    expect(candidateEnvelope).toContain(expectedCandidate.evalId)
    expect(candidateEnvelope).toContain(followupCandidateTrigger.id)
    expect(candidateEnvelope).toContain('recentTickets:')
    expect(candidateEnvelope).toContain(attachTargetTicketId)
    expect(candidateEnvelope).toContain('ticket_attn_follow | attn-follow | attention | Attention via follow')
    expect(candidateEnvelope).toContain('ticket_mandate_open | mandate-open | open | Mandate open ticket')
    expect(candidateEnvelope).not.toContain('ticket_old_ready')
    expect(candidateEnvelope).not.toContain('ticket_other_src')

    const parsedEvalId = /^evalId:\s*(\S+)$/m.exec(candidateEnvelope)?.[1]
    const parsedTriggerId = /^triggerIds:\s*([^\s,]+)/m.exec(candidateEnvelope)?.[1]
    const parsedAttachTicketId = new RegExp(String.raw`^- (${attachTargetTicketId}) \|`, 'm').exec(candidateEnvelope)?.[1]
    expect(parsedEvalId).toBe(expectedCandidate.evalId)
    expect(parsedTriggerId).toBe(followupCandidateTrigger.id)
    expect(parsedAttachTicketId).toBe(attachTargetTicketId)

    const client = new BusClient(socketPath)
    const mainTools = createMcpTools({ client, role: 'main' })
    const decideTool = mainTools.find(tool => tool.name === 'famlr_decide_candidate')!
    await decideTool.handler({
      evalId: parsedEvalId!,
      triggerId: parsedTriggerId!,
      decision: { kind: 'attach', ticketId: parsedAttachTicketId! },
    })
    await effects.drain()

    // Deliver an unrelated trigger on the subscribed thread and verify famlr_handback inputId is an exact substring of [FAMLR WORKER INPUTS]
    const workerName = `worker-${attachTargetTicketId}`
    host.panes.get(workerName)!.state = 'idle'
    nowIso = '2026-12-02T10:12:00.000Z'
    const unrelatedTrigger: Trigger = {
      id: 'trg_inv3_unrelated',
      source: 'local',
      threads: [{ source: 'local', id: 'oc_1:om_base' }],
      actor: { source: 'local', id: 'ou_owner' },
      isOwner: true,
      strength: 'explicit',
      at: nowIso,
      text: 'Completely unrelated dinner reservation question',
      channel: { source: 'local', thread: { source: 'local', id: 'oc_1:om_base' }, replyTo: 'om_unrel' },
      meta: {},
    }
    engine.receive(unrelatedTrigger)
    await effects.drain()

    const workerEnvelope = host.submitted.findLast(item => item.agentName === workerName)!.text
    const reloadedTicket = store.tickets.get(attachTargetTicketId)!
    const unrelatedInput = reloadedTicket.inputs.find(item => item.triggerId === unrelatedTrigger.id)!
    expect(workerEnvelope).toContain('[FAMLR WORKER INPUTS]')
    expect(workerEnvelope).toContain(reloadedTicket.id)
    expect(workerEnvelope).toContain(unrelatedInput.id)

    const parsedInputId = /- \[(input_[^\]]+)\]/.exec(workerEnvelope)?.[1]
    expect(parsedInputId).toBe(unrelatedInput.id)

    const executorTools = createMcpTools({ client, role: 'executor', ticketId: attachTargetTicketId })
    const handbackTool = executorTools.find(tool => tool.name === 'famlr_handback')!
    const handbackResult = await handbackTool.handler({
      inputId: parsedInputId!,
      reason: 'Unrelated to deployment checklist',
    })
    expect(handbackResult).toMatchObject({
      handedBack: true,
      triggerId: unrelatedTrigger.id,
    })

    // Exercise candidate delivery with empty triggerIds (extractCandidateSource from threadKey with and without ':') and cancelled eval
    host.panes.get('famlr-main')!.state = 'idle'
    nowIso = 'invalid-iso-timestamp'
    manager.enqueue({
      evalId: 'eval_cancelled',
      threadKey: 'local:cancelled',
      triggerIds: [],
      mode: 'auto',
      deadlineAt: '2026-12-02T10:30:00.000Z',
    })
    manager.cancel('eval_cancelled')
    manager.enqueue({
      evalId: 'eval_colon_thread',
      threadKey: 'local:colon-only',
      triggerIds: [],
      mode: 'auto',
      deadlineAt: '2026-12-02T10:30:00.000Z',
    })
    await effects.drain()
    host.panes.get('famlr-main')!.state = 'idle'
    manager.enqueue({
      evalId: 'eval_bare_thread',
      threadKey: 'bare_thread_without_colon',
      triggerIds: [],
      mode: 'auto',
      deadlineAt: '2026-12-02T10:30:00.000Z',
    })
    await effects.drain()
    const bareEnvelope = host.submitted.findLast(item => item.agentName === 'famlr-main')!.text
    expect(bareEnvelope).toContain('ticket_other_src')

    const directCandidateEnvelope = formatCandidateEnvelope(expectedCandidate, [followupCandidateTrigger], {
      availableDrivers: ['claude'],
      recentTickets: [{ id: attachTargetTicketId, slug: 'deploy-checklist', status: 'ready', title: 'Deployment Checklist' }],
    })
    expect(directCandidateEnvelope).toContain(expectedCandidate.evalId)
    expect(directCandidateEnvelope).toContain(followupCandidateTrigger.id)
    expect(directCandidateEnvelope).toContain(attachTargetTicketId)

    const directWorkerEnvelope = formatWorkerEnvelope(
      reloadedTicket,
      reloadedTicket.assignments.at(-1)!,
      reloadedTicket.inputs,
    )
    for (const inputItem of reloadedTicket.inputs) {
      expect(directWorkerEnvelope).toContain(inputItem.id)
    }
  })

  it('invariant 4 (Clean Target Repo Git Status): all 6 drivers keep git status --porcelain empty across standalone repos and linked git worktrees', () => {
    const root = makeShortDirectory('famlr-inv4-')
    const standaloneRepo = path.join(root, 'standalone-repo')
    const primaryRepo = path.join(root, 'primary-repo')
    const linkedWorktree = path.join(root, 'linked-worktree')
    initGitRepoWithCommit(standaloneRepo)
    initGitRepoWithCommit(primaryRepo)
    execFileSync(GIT_BIN, ['-C', primaryRepo, 'worktree', 'add', '-b', 'feat/linked', linkedWorktree], {
      stdio: 'ignore',
    })

    const fakeHome = path.join(root, 'agy-home')
    const agySettingsDirectory = path.join(fakeHome, '.gemini', 'antigravity-cli')
    fs.mkdirSync(agySettingsDirectory, { recursive: true })
    fs.writeFileSync(
      path.join(agySettingsDirectory, 'settings.json'),
      JSON.stringify({
        trustedWorkspaces: ['/opt/existing', 42],
        mcpServers: { legacy: {} },
        security: { strict: true },
        orchestrator: { enabled: true },
      }),
      'utf8',
    )

    const savedHome = process.env.HOME
    try {
      process.env.HOME = fakeHome
      const drivers = createBuiltinDrivers()
      expect(DRIVER_KINDS).toHaveLength(6)

      for (const kind of DRIVER_KINDS) {
        verifyDriverRoleAcrossTargets({
          drivers,
          kind,
          role: 'main',
          root,
          standaloneRepo,
          primaryRepo,
          linkedWorktree,
        })
        verifyDriverRoleAcrossTargets({
          drivers,
          kind,
          role: 'executor',
          root,
          standaloneRepo,
          primaryRepo,
          linkedWorktree,
        })
      }

      fs.writeFileSync(path.join(agySettingsDirectory, 'settings.json'), '[1, 2, 3]', 'utf8')
      drivers.agy.prepareLaunch({
        agentName: 'main-agy-array-settings',
        role: 'main',
        runtimeDir: path.join(root, 'runtime', 'agy-array'),
        socketPath: path.join(root, 'famlr.sock'),
        systemPrompt: 'Prompt',
        cwd: standaloneRepo,
      })
      expect(readGitStatusPorcelain(standaloneRepo)).toBe('')
    }
    finally {
      if (savedHome === undefined) {
        delete process.env.HOME
      }
      else {
        process.env.HOME = savedHome
      }
    }

    expect(fs.readFileSync(path.join(standaloneRepo, '.gitignore'), 'utf8')).toBe('node_modules/\n')
    expect(fs.readFileSync(path.join(linkedWorktree, '.gitignore'), 'utf8')).toBe('node_modules/\n')
  })

  it('manages USER.md repo aliases, direct paths, worktree reuse, clean auto-prune, and dirty worktree preservation', () => {
    const root = makeShortDirectory('famlr-wt-mgr-')
    const famlrHome = path.join(root, 'home')
    const wikiDirectory = path.join(famlrHome, 'wiki')
    fs.mkdirSync(wikiDirectory, { recursive: true })

    expect(parseWikiRepositories(wikiDirectory)).toEqual([])
    const unreadableWikiDirectory = path.join(root, 'unreadable-wiki')
    fs.mkdirSync(path.join(unreadableWikiDirectory, 'USER.md'), { recursive: true })
    expect(parseWikiRepositories(unreadableWikiDirectory)).toEqual([])
    expect(sanitizeWorktreeSegment('---..ticket_1/feat@alpha..---')).toBe('ticket_1-feat-alpha')
    expect(sanitizeWorktreeSegment('...---...')).toBe('ticket')

    const appRepo = path.join(root, 'app-repo')
    initGitRepoWithCommit(appRepo)
    execFileSync(GIT_BIN, ['-C', appRepo, 'branch', 'develop'], { stdio: 'ignore' })

    const directRepo = path.join(root, 'direct-repo')
    initGitRepoWithCommit(directRepo)

    const unbornRepo = path.join(root, 'unborn-repo')
    fs.mkdirSync(unbornRepo, { recursive: true })
    fs.writeFileSync(path.join(unbornRepo, '.git'), 'gitdir: /nonexistent-corrupt-gitdir\n', 'utf8')

    fs.writeFileSync(
      path.join(wikiDirectory, 'USER.md'),
      [
        '# User',
        '## Preferences',
        '- ignored: outside section',
        '## Repositories',
        '<!-- comment line -->',
        '',
        'Plain paragraph ignored',
        '-   ',
        '- no-colon-entry',
        '- ``: `/missing/alias`',
        `- \`app\`: \`${appRepo}\` (base: \`develop\`)`,
        `* unborn: ${unbornRepo}`,
        '- home-root: ~ (base: ``)',
        '- unmatched-paren: ~/nonexistent-repo-xyz)',
        '- noted-alias: /nonexistent/path (note: not-a-base)',
        '## Notes',
        '- ignored-after: /srv/other',
        '',
      ].join('\n'),
      'utf8',
    )

    const parsedRepos = parseWikiRepositories(wikiDirectory)
    expect(parsedRepos).toHaveLength(5)
    expect(parsedRepos[0]).toEqual({ alias: 'app', repoPath: appRepo, baseBranch: 'develop' })
    expect(parsedRepos[2]).toEqual({ alias: 'home-root', repoPath: os.homedir() })
    expect(resolveTicketRepo(' '.repeat(3), wikiDirectory)).toBeUndefined()
    expect(resolveTicketRepo('APP', wikiDirectory)).toEqual({ alias: 'app', repoPath: appRepo, baseBranch: 'develop' })
    expect(resolveTicketRepo(directRepo, wikiDirectory)).toEqual({ repoPath: directRepo })
    const previousCwd = process.cwd()
    try {
      process.chdir(root)
      expect(resolveTicketRepo('direct-repo', wikiDirectory)).toEqual({ repoPath: directRepo })
    }
    finally {
      process.chdir(previousCwd)
    }
    expect(resolveTicketRepo('missing-alias', wikiDirectory)).toBeUndefined()

    // Provision worktree from alias, reuse via assignment field, reuse on-disk worktree when assignment is fresh, and re-attach branch
    const assignment1 = { id: 'asg_1' }
    const ticketClean = {
      id: 'tkt_clean',
      slug: 'clean-fix',
      repo: 'app',
      assignments: [assignment1],
    }
    const provisioned1 = resolveWorkerWorkspace({
      ticket: ticketClean,
      assignment: assignment1,
      famlrHome,
      wikiDir: wikiDirectory,
    })
    expect(provisioned1.worktreePath).toBe(path.join(famlrHome, 'worktrees', 'tkt_clean-clean-fix'))
    expect(provisioned1.worktreeRepoPath).toBe(appRepo)
    expect(fs.existsSync(path.join(provisioned1.cwd, 'README.md'))).toBe(true)

    // On-disk worktree already exists before assignment fields are persisted -> hits ensureTicketGitWorktree early return!
    const onDiskReuse = resolveWorkerWorkspace({
      ticket: { id: 'tkt_clean', slug: 'clean-fix', repo: 'app', assignments: [] },
      assignment: { id: 'asg_fresh' },
      famlrHome,
      wikiDir: wikiDirectory,
    })
    expect(onDiskReuse.worktreePath).toBe(provisioned1.worktreePath)

    applyPersistedPaneFields(assignment1, {
      paneId: 'p-1',
      driverName: 'claude',
      sessionId: 's-1',
      cwd: provisioned1.cwd,
      worktreePath: provisioned1.worktreePath,
      worktreeRepoPath: provisioned1.worktreeRepoPath,
    })

    const assignment2 = { id: 'asg_2' }
    ticketClean.assignments.push(assignment2)
    const reused = resolveWorkerWorkspace({
      ticket: ticketClean,
      assignment: assignment2,
      famlrHome,
      wikiDir: wikiDirectory,
    })
    expect(reused.worktreePath).toBe(provisioned1.worktreePath)

    // Remove worktree directory manually while keeping branch `famlr/tkt_clean-clean-fix` -> re-adds existing branch
    execFileSync(GIT_BIN, ['-C', appRepo, 'worktree', 'remove', provisioned1.worktreePath!], { stdio: 'ignore' })
    const assignment3 = { id: 'asg_3' }
    const reattached = resolveWorkerWorkspace({
      ticket: { id: 'tkt_clean', slug: 'clean-fix', repo: 'app', assignments: [assignment3] },
      assignment: assignment3,
      famlrHome,
      wikiDir: wikiDirectory,
    })
    expect(reattached.worktreePath).toBe(provisioned1.worktreePath)

    cleanupEndedTicketWorktree(undefined, wikiDirectory)
    cleanupEndedTicketWorktree(ticketClean, wikiDirectory)
    // Ended ticket whose repo cannot be resolved -> no-op
    cleanupEndedTicketWorktree(
      {
        id: 'tkt_clean',
        slug: 'clean-fix',
        ended: { reason: 'ready' },
        assignments: [{ id: 'asg_3', worktreePath: provisioned1.worktreePath }],
      },
      wikiDirectory,
    )
    expect(fs.existsSync(provisioned1.worktreePath!)).toBe(true)

    // Ended ticket with clean status (resolving repo via ticket.repo) -> auto-removed!
    cleanupEndedTicketWorktree(
      {
        id: 'tkt_clean',
        slug: 'clean-fix',
        repo: 'app',
        ended: { reason: 'ready' },
        assignments: [{ id: 'asg_3', worktreePath: provisioned1.worktreePath }],
      },
      wikiDirectory,
    )
    expect(fs.existsSync(provisioned1.worktreePath!)).toBe(false)

    // Dirty worktree on ended ticket -> preserved; locked worktree -> logs remove_failed safely
    const dirtyAssignment = { id: 'asg_dirty' }
    const dirtyTicket = {
      id: 'tkt_dirty',
      slug: 'dirty-wip',
      repo: directRepo,
      ended: { reason: 'ready' },
      assignments: [dirtyAssignment],
    }
    const dirtyWorkspace = resolveWorkerWorkspace({
      ticket: dirtyTicket,
      assignment: dirtyAssignment,
      famlrHome,
      wikiDir: wikiDirectory,
    })
    applyPersistedPaneFields(dirtyAssignment, {
      paneId: 'p-dirty',
      cwd: dirtyWorkspace.cwd,
      worktreePath: dirtyWorkspace.worktreePath,
      worktreeRepoPath: dirtyWorkspace.worktreeRepoPath,
    })
    fs.writeFileSync(path.join(dirtyWorkspace.cwd, 'untracked.txt'), 'keep me\n', 'utf8')
    cleanupEndedTicketWorktree(dirtyTicket, wikiDirectory)
    expect(fs.existsSync(dirtyWorkspace.cwd)).toBe(true)

    fs.rmSync(path.join(dirtyWorkspace.cwd, 'untracked.txt'))
    execFileSync(GIT_BIN, ['-C', directRepo, 'worktree', 'lock', dirtyWorkspace.cwd], { stdio: 'ignore' })
    cleanupEndedTicketWorktree(dirtyTicket, wikiDirectory)
    expect(fs.existsSync(dirtyWorkspace.cwd)).toBe(true)

    // Unresolvable repo & unborn-HEAD failure fallback
    const unresolvedWorkspace = resolveWorkerWorkspace({
      ticket: { id: 'tkt_bad_repo', slug: 'bad', repo: 'nonexistent-alias', assignments: [] },
      assignment: { id: 'asg_bad' },
      famlrHome,
      wikiDir: wikiDirectory,
    })
    expect(unresolvedWorkspace.worktreePath).toBeUndefined()

    const failedGitWorkspace = resolveWorkerWorkspace({
      ticket: { id: 'tkt_unborn', slug: 'unborn', repo: 'unborn', assignments: [] },
      assignment: { id: 'asg_unborn' },
      famlrHome,
      wikiDir: wikiDirectory,
    })
    expect(failedGitWorkspace.worktreePath).toBeUndefined()

    // MainLaunchSpec read/write & mismatch checks across all branches
    const runtimeDirectory = path.join(root, 'main-spec-rt')
    expect(readMainLaunchSpec(runtimeDirectory)).toBeUndefined()
    fs.mkdirSync(path.join(runtimeDirectory, 'famlr-main'), { recursive: true })
    fs.writeFileSync(path.join(runtimeDirectory, 'famlr-main', 'launch.json'), 'not-json', 'utf8')
    expect(readMainLaunchSpec(runtimeDirectory)).toBeUndefined()
    fs.writeFileSync(path.join(runtimeDirectory, 'famlr-main', 'launch.json'), 'null', 'utf8')
    expect(readMainLaunchSpec(runtimeDirectory)).toBeUndefined()
    fs.writeFileSync(path.join(runtimeDirectory, 'famlr-main', 'launch.json'), '{"model":"x"}', 'utf8')
    expect(readMainLaunchSpec(runtimeDirectory)).toBeUndefined()
    fs.writeFileSync(path.join(runtimeDirectory, 'famlr-main', 'launch.json'), '{"driver":"claude","mcpCommand":123}', 'utf8')
    expect(readMainLaunchSpec(runtimeDirectory)?.mcpCommand).toBeUndefined()

    const sampleSocket = path.join(root, 's1.sock')
    writeMainLaunchSpec(runtimeDirectory, {
      driver: 'claude',
      model: 'opus',
      paneId: 'pane-1',
      socketPath: sampleSocket,
      mcpCommand: 'famlr-mcp',
    })
    const savedSpec = readMainLaunchSpec(runtimeDirectory)
    expect(savedSpec?.mcpCommand).toBe('famlr-mcp')

    const basePolicy = PolicyConfigSchema.parse({ defaultMainDriver: 'claude', defaultMainModel: 'opus' })
    expect(isMainSpecMismatched({
      saved: undefined,
      policy: basePolicy,
      paneId: 'pane-1',
      runtimeDir: runtimeDirectory,
      socketPath: sampleSocket,
    })).toBe(true)
    expect(isMainSpecMismatched({
      saved: savedSpec,
      policy: basePolicy,
      paneId: 'pane-other',
      runtimeDir: runtimeDirectory,
      socketPath: sampleSocket,
    })).toBe(true)
    expect(isMainSpecMismatched({
      saved: savedSpec,
      policy: basePolicy,
      paneId: 'pane-1',
      runtimeDir: runtimeDirectory,
      socketPath: sampleSocket,
      mcpCommand: 'famlr-mcp',
    })).toBe(true)
    fs.writeFileSync(path.join(runtimeDirectory, 'famlr-main', 'mcp.json'), '{}', 'utf8')
    expect(isMainSpecMismatched({
      saved: savedSpec,
      policy: basePolicy,
      paneId: 'pane-1',
      runtimeDir: runtimeDirectory,
      socketPath: sampleSocket,
      mcpCommand: 'famlr-mcp',
    })).toBe(false)
    expect(isMainSpecMismatched({
      saved: savedSpec,
      policy: basePolicy,
      paneId: 'pane-1',
      runtimeDir: runtimeDirectory,
      socketPath: path.join(root, 'other.sock'),
      mcpCommand: 'famlr-mcp',
    })).toBe(true)
    expect(isMainSpecMismatched({
      saved: savedSpec,
      policy: basePolicy,
      paneId: 'pane-1',
      runtimeDir: runtimeDirectory,
      socketPath: sampleSocket,
      mcpCommand: 'custom-mcp',
    })).toBe(true)
  })

  it('skips ensureMainReportFallback on silentWhenReady, stopped tickets, newer assignments, child tickets, or prior replies, and covers PaneLifecycle/SessionManager guards', async () => {
    const root = makeShortDirectory('famlr-fallback-skip-')
    const wikiDirectory = path.join(root, 'wiki')
    fs.mkdirSync(wikiDirectory, { recursive: true })
    const store = openSqliteStore(path.join(root, 'state.db'))
    const outbox = new DurableOutbox(store)
    const effects = new EffectsQueue(store)
    const host = new InMemoryHost()
    const policy = PolicyConfigSchema.parse({})
    let replyCalls = 0

    const managerReference: { current?: SessionManager } = {}
    const engine = new Engine({
      repo: store,
      policy: buildPolicyView(policy, new Map()),
      assessor: {
        enqueue: candidate => managerReference.current!.enqueue(candidate),
        cancel: evalId => managerReference.current!.cancel(evalId),
      },
      executor: {
        startTicket: (ticketId, assignmentId) => managerReference.current!.startTicket(ticketId, assignmentId),
        deliverInputs: (ticketId, inputIds) => managerReference.current!.deliverInputs(ticketId, inputIds),
        stopTicket: (ticketId, reason) => managerReference.current!.stopTicket(ticketId, reason),
        resumeTicket: (ticketId, assignmentId) => managerReference.current!.resumeTicket(ticketId, assignmentId),
      },
      outbox,
      now: () => '2026-12-02T11:00:00.000Z',
    })
    const originalReply = engine.reply.bind(engine)
    engine.reply = (request) => {
      replyCalls += 1
      return originalReply(request)
    }

    const managerOptions = {
      store,
      outbox,
      effects,
      engine,
      host,
      drivers: createBuiltinDrivers(),
      getPolicy: () => policy,
      wikiDir: wikiDirectory,
      famlrHome: root,
      defaultCwd: root,
      runtimeDir: path.join(root, 'runtime'),
      socketPath: path.join(root, 'famlr.sock'),
    }
    const manager = new SessionManager(managerOptions)
    managerReference.current = manager
    cleanupCallbacks.push(() => store.close())

    // Exercise PaneLifecycle edge guards directly (missing ticket/assignment persistence, dismiss failure, existing agy worker pane, missing main sync)
    const slots = new WorkerSlots(() => 2)
    const panes = new PaneLifecycle({
      opts: { ...managerOptions, mcpReadyTimeoutMs: 60, mcpReadyPollMs: 10 },
      slots,
      getFamlrHome: () => root,
      getInstalledDrivers: () => new Set<DriverKind>(['claude', 'agy']),
    })
    await panes.checkAndSyncMainPolicy()
    panes.syncObservedSessionId('tkt_missing', '')
    panes.persistAssignmentPane('tkt_missing', 'asg_missing', { paneId: 'p0' })
    panes.persistAgentSessionId('tkt_missing', 's0')
    expect(panes.getAgentDriverKind('custom-non-worker')).toBe('claude')

    const channel = { source: 'feishu', thread: { source: 'feishu', id: 'oc_fb:om_fb' }, replyTo: 'om_fb' }
    const baseTicket = (id: string, overrides?: Partial<Ticket>): Ticket => ({
      id,
      slug: id,
      title: `Ticket ${id}`,
      scope: 'Test fallback',
      origin: { triggerId: `tr_${id}`, triggerIds: [`tr_${id}`] },
      channels: [channel],
      inputs: [],
      undelivered: [],
      assignments: [{ id: 'asg_1', state: 'completed', createdAt: '2026-12-02T10:00:00.000Z' }],
      createdAt: '2026-12-02T10:00:00.000Z',
      updatedAt: '2026-12-02T10:05:00.000Z',
      ...overrides,
    })

    // Exercise defaultExecCommand success, numeric exit failure, and ENOENT failure
    const gitVersionResult = await defaultExecCommand(GIT_BIN, ['--version'])
    expect(gitVersionResult.exitCode).toBe(0)
    expect(gitVersionResult.stdout).toContain('git version')
    const numericFailResult = await defaultExecCommand(SH_BIN, ['-c', 'echo boom >&2; exit 7'])
    expect(numericFailResult.exitCode).toBe(7)
    expect(numericFailResult.stderr).toContain('boom')
    const enoentFailResult = await defaultExecCommand('/nonexistent/famlr-missing-bin', [])
    expect(enoentFailResult.exitCode).toBe(1)

    // Exercise stampAssignmentWorkspace & ensureWorkerPane worktree return fields, pre-ready skip, dismiss failure, and main mismatch recycle
    const workerRepoPath = path.join(root, 'worker-repo')
    initGitRepoWithCommit(workerRepoPath)
    const repoTicket = baseTicket('tkt_wt_stamp', {
      repo: workerRepoPath,
      assignments: [{ id: 'asg_wt', state: 'running', createdAt: '2026-12-02T10:00:00.000Z' }],
    })
    store.tickets.save(repoTicket)
    const ensuredWtPane = await panes.ensureWorkerPane(repoTicket, repoTicket.assignments[0])
    expect(ensuredWtPane.worktreePath).toBeDefined()
    expect(ensuredWtPane.worktreeRepoPath).toBe(workerRepoPath)
    expect(repoTicket.assignments[0]?.worktreePath).toBe(ensuredWtPane.worktreePath)
    expect(repoTicket.assignments[0]?.worktreeRepoPath).toBe(workerRepoPath)

    const prewarmReadyDirectory = path.join(root, 'runtime', 'worker-tkt_prewarm')
    fs.mkdirSync(prewarmReadyDirectory, { recursive: true })
    fs.writeFileSync(path.join(prewarmReadyDirectory, 'mcp.ready'), 'ready\n', 'utf8')
    const prewarmTicket = baseTicket('tkt_prewarm', {
      assignments: [{ id: 'asg_prewarm', state: 'running', driver: 'agy', createdAt: '2026-12-02T10:00:00.000Z' }],
    })
    await panes.ensureWorkerPane(prewarmTicket, prewarmTicket.assignments[0])

    host.sendKeysError = new Error('escape sendKeys failed')
    const dismissErrorTicket = baseTicket('tkt_dismiss_err', {
      assignments: [{ id: 'asg_dismiss_err', state: 'running', driver: 'agy', createdAt: '2026-12-02T10:00:00.000Z' }],
    })
    await panes.ensureWorkerPane(dismissErrorTicket, dismissErrorTicket.assignments[0])
    host.sendKeysError = 'raw sendKeys failure'
    const dismissStringTicket = baseTicket('tkt_dismiss_str', {
      assignments: [{ id: 'asg_dismiss_str', state: 'running', driver: 'agy', createdAt: '2026-12-02T10:00:00.000Z' }],
    })
    await panes.ensureWorkerPane(dismissStringTicket, dismissStringTicket.assignments[0])
    host.sendKeysError = undefined

    await panes.ensureMainPane()
    host.panes.get('famlr-main')!.state = 'working'
    policy.defaultMainDriver = 'codex'
    await panes.ensureMainPane()
    expect(host.specs.get('famlr-main')?.kind).toBe('claude')
    host.panes.get('famlr-main')!.state = 'idle'
    await panes.ensureMainPane()
    expect(host.specs.get('famlr-main')?.kind).toBe('codex')
    policy.defaultMainDriver = 'claude'
    host.panes.get('famlr-main')!.state = 'idle'
    await panes.ensureMainPane()

    // Ensure existing agy worker pane skips waitForMcpReady cleanly
    const agyTicket = baseTicket('tkt_agy_existing', {
      assignments: [{ id: 'asg_agy', state: 'running', driver: 'agy', sessionId: 'already-set', createdAt: '2026-12-02T10:00:00.000Z' }],
    })
    store.tickets.save(agyTicket)
    await host.ensureAgentPane({ agentName: 'worker-tkt_agy_existing', kind: 'agy', cwd: root, args: [] })
    await panes.ensureWorkerPane(agyTicket, agyTicket.assignments[0])
    panes.syncObservedSessionId('tkt_agy_existing', 'ignored-new-session')
    expect(store.tickets.get('tkt_agy_existing')?.assignments[0]?.sessionId).toBe('already-set')

    // 1) silentWhenReady === true suppresses result fallback
    store.tickets.save(baseTicket('tkt_silent', { silentWhenReady: true }))
    await manager.deliverMainNotice('[Worker Report]', {
      idempotencyKey: 'fb-silent',
      ticketId: 'tkt_silent',
      assignmentId: 'asg_1',
      purpose: 'result',
      text: 'Silent result',
      reportedAt: '2026-12-02T10:05:00.000Z',
    })
    host.panes.get('famlr-main')!.state = 'idle'
    await manager.onHookEvent({ agentName: 'famlr-main', event: 'stop' })
    expect(replyCalls).toBe(0)

    // 2) Newer assignment spawned by famlr_followup_ticket suppresses fallback
    store.tickets.save(baseTicket('tkt_followup', {
      assignments: [
        { id: 'asg_1', state: 'completed', createdAt: '2026-12-02T10:00:00.000Z' },
        { id: 'asg_2', state: 'running', createdAt: '2026-12-02T10:06:00.000Z' },
      ],
    }))
    await manager.deliverMainNotice('[Worker Report]', {
      idempotencyKey: 'fb-followup',
      ticketId: 'tkt_followup',
      assignmentId: 'asg_1',
      purpose: 'result',
      text: 'Superseded by asg_2',
      reportedAt: '2026-12-02T10:05:00.000Z',
    })
    host.panes.get('famlr-main')!.state = 'idle'
    await manager.onHookEvent({ agentName: 'famlr-main', event: 'stop' })
    expect(replyCalls).toBe(0)

    // 3) Child ticket spawned via famlr_dispatch_ticket suppresses fallback
    store.tickets.save(baseTicket('tkt_parent'))
    store.tickets.save(baseTicket('tkt_child', {
      parentTicketId: 'tkt_parent',
      createdAt: '2026-12-02T10:06:00.000Z',
    }))
    await manager.deliverMainNotice('[Worker Report]', {
      idempotencyKey: 'fb-parent',
      ticketId: 'tkt_parent',
      assignmentId: 'asg_1',
      purpose: 'result',
      text: 'Delegated to child ticket',
      reportedAt: '2026-12-02T10:05:00.000Z',
    })
    host.panes.get('famlr-main')!.state = 'idle'
    await manager.onHookEvent({ agentName: 'famlr-main', event: 'stop' })
    expect(replyCalls).toBe(0)

    // 4) Stopped ticket suppresses fallback
    store.tickets.save(baseTicket('tkt_stopped', {
      ended: { reason: 'stopped', at: '2026-12-02T10:06:00.000Z' },
    }))
    await manager.deliverMainNotice('[Worker Report]', {
      idempotencyKey: 'fb-stopped',
      ticketId: 'tkt_stopped',
      assignmentId: 'asg_1',
      purpose: 'result',
      text: 'Stopped',
      reportedAt: '2026-12-02T10:05:00.000Z',
    })
    host.panes.get('famlr-main')!.state = 'idle'
    await manager.onHookEvent({ agentName: 'famlr-main', event: 'stop' })
    expect(replyCalls).toBe(0)

    // 5) Unprogressed main_review ticket triggers fallback once; subsequent duplicate reply is suppressed by hasTicketReplySince
    store.tickets.save(baseTicket('tkt_deliver'))
    await manager.deliverMainNotice('[Worker Report]', {
      idempotencyKey: 'fb-deliver-1',
      ticketId: 'tkt_deliver',
      assignmentId: 'asg_1',
      purpose: 'result',
      text: 'Delivered via fallback',
      reportedAt: '2026-12-02T10:05:00.000Z',
    })
    host.panes.get('famlr-main')!.state = 'idle'
    await manager.onHookEvent({ agentName: 'famlr-main', event: 'stop' })
    expect(replyCalls).toBe(1)

    await manager.deliverMainNotice('[Worker Report]', {
      idempotencyKey: 'fb-deliver-2',
      ticketId: 'tkt_deliver',
      assignmentId: 'asg_1',
      purpose: 'result',
      text: 'Should skip because outbox already has reply since reportedAt',
      reportedAt: '2026-12-02T10:05:00.000Z',
    })
    host.panes.get('famlr-main')!.state = 'idle'
    await manager.onHookEvent({ agentName: 'famlr-main', event: 'stop' })
    expect(replyCalls).toBe(1)

    // Also exercise SessionManager startTicket/deliverInputs early-return guards & post-crash replay skip
    store.tickets.save(baseTicket('tkt_no_asg', { assignments: [] }))
    manager.startTicket('tkt_nonexistent', 'asg_x')
    manager.startTicket('tkt_no_asg', 'asg_x')
    manager.deliverInputs('tkt_nonexistent', ['in_1'])
    manager.deliverInputs('tkt_no_asg', ['in_1'])
    manager.startTicket('tkt_agy_existing', 'asg_agy')
    await effects.drain()
    await manager.reconcileInterruptedAssignments()
  })
})
