import type { DriverKind } from '../../src/agent/driver.ts'
import type { SessionManagerOptions } from '../../src/agent/session/types.ts'
import type { BusRpcContext } from '../../src/bus/rpc-handlers.ts'
import type { DomainEvent, Ticket } from '../../src/core/index.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuiltinDrivers } from '../../src/agent/driver.ts'
import { projectRuntimeSkills } from '../../src/agent/drivers/skill-injection.ts'
import { PaneLifecycle } from '../../src/agent/session/pane-lifecycle.ts'
import { WorkerSlots } from '../../src/agent/session/worker-slots.ts'
import { dispatchBusRpc } from '../../src/bus/rpc-handlers.ts'
import {
  buildPolicyView,
  Engine,
  MemoryRepositories,
} from '../../src/core/index.ts'
import { noticeFromDomainEvent } from '../../src/daemon/notices.ts'
import { createMcpTools } from '../../src/mcp/tools.ts'
import { openSqliteStore, PolicyConfigSchema } from '../../src/store/index.ts'
import {
  listHostSessions,
  sendHostSessionInput,
  subscribeHostSessionStream,
} from '../../src/web/api-hosts.ts'
import { getTicketDetail } from '../../src/web/api-tickets.ts'
import { createHerdrHostBridge, createTmuxHostBridge, resolveHostBridge } from '../../src/web/host-bridge.ts'

const temporaryDirectories: string[] = []

function makeTemporaryDirectory(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

function mockTmuxExec(arguments_: string[]): { stdout: string, stderr: string, exitCode: number } {
  const command = arguments_[0]
  if (command === 'list-panes') {
    return arguments_.includes('bad-sess')
      ? { stdout: '', stderr: 'no server', exitCode: 1 }
      : { stdout: '%0\tagent-main\t/tmp/wiki\tcodex\t0\n%1\t\t\t\t1\n%2\n\tignored\t\t\t0\n\n', stderr: '', exitCode: 0 }
  }
  if (command === 'capture-pane') {
    return arguments_.includes('%missing')
      ? { stdout: '', stderr: 'no pane', exitCode: 1 }
      : { stdout: 'ansi output', stderr: '', exitCode: 0 }
  }
  if (command === 'send-keys' && arguments_.includes('%fail-enter') && arguments_.includes('Enter')) {
    return { stdout: '', stderr: 'err', exitCode: 1 }
  }
  if (command === 'send-keys' && arguments_.includes('fail-text')) {
    return { stdout: '', stderr: 'err', exitCode: 1 }
  }
  return { stdout: '', stderr: '', exitCode: 0 }
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('e2e worker progress/ticket-request, host bridges, skill injection, and driver dispatch', () => {
  it('relays worker progress notify:true directly and wakes main on structured requestTicket', () => {
    const directory = makeTemporaryDirectory('famlr-e2e-worker-relays-')
    const store = openSqliteStore(path.join(directory, 'state.db'))
    try {
      const repo = new MemoryRepositories()
      const enqueuedOutbox: Array<{ purpose: string, text: string }> = []
      const emittedEvents: DomainEvent[] = []
      const sourceId = 'local'
      const policy = PolicyConfigSchema.parse({})
      const engine = new Engine({
        repo,
        policy: buildPolicyView(policy, new Map([[sourceId, {
          id: sourceId,
          title: 'Local',
          kind: 'builtin',
          command: '',
          enabled: true,
          mode: 'auto',
          config: {},
        }]])),
        assessor: { enqueue: () => {}, cancel: () => {}, isBusy: () => false },
        executor: { startTicket: () => {}, deliverInputs: () => {}, resumeTicket: () => {}, stopTicket: () => {} },
        outbox: {
          enqueue: (item) => {
            enqueuedOutbox.push({ purpose: item.kind, text: item.text })
          },
        },
        events: (event) => {
          emittedEvents.push(event)
        },
        now: () => '2026-11-29T06:00:00.000Z',
        config: { evalWindowMs: 0 },
      })

      const threadReference = { source: sourceId, id: 'thread-progress' }
      engine.receive({
        id: 'trig_prog_1',
        source: sourceId,
        threads: [threadReference],
        actor: { source: sourceId, id: 'owner' },
        isOwner: true,
        strength: 'explicit',
        at: '2026-11-29T06:00:00.000Z',
        text: 'monitor rollout',
        channel: { source: sourceId, thread: threadReference },
        meta: {},
      })
      engine.evaluateDue()
      const decision = engine.decide('trig_prog_1', {
        kind: 'accept',
        title: 'Monitor Rollout',
        scope: 'rollout',
      })
      const ticketId = decision.ticketId!
      const savedTicket = repo.tickets.get(ticketId)!
      store.tickets.save(savedTicket)

      engine.report(ticketId, {
        state: 'progress',
        notify: true,
        summary: 'Milestone 1 passed',
        at: '2026-11-29T06:01:00.000Z',
      })
      engine.report(ticketId, {
        state: 'progress',
        notify: true,
        summary: ' '.repeat(3),
        at: '2026-11-29T06:01:30.000Z',
      })
      engine.report(ticketId, {
        state: 'waiting',
        summary: 'Followup minimal',
        requestTicket: { title: 'Minimal', scope: 'Run' },
        at: '2026-11-29T06:01:45.000Z',
      })
      store.tickets.save(repo.tickets.get(ticketId)!)
      const minimalRequestEvent = emittedEvents.findLast(event => event.type === 'assignment.reported')!
      expect(noticeFromDomainEvent(minimalRequestEvent, store)?.text).toContain('[Worker Ticket Request] title: Minimal')
      expect(enqueuedOutbox).toEqual([{ purpose: 'proactive', text: 'Milestone 1 passed' }])

      engine.report(ticketId, {
        state: 'progress',
        notify: true,
        summary: ' '.repeat(3),
        at: '2026-11-29T06:01:30.000Z',
      })
      expect(enqueuedOutbox).toHaveLength(1)

      const ticketAfterFirst = repo.tickets.get(ticketId)!
      store.tickets.save(ticketAfterFirst)
      const silentProgressEvent = emittedEvents.at(-2)!
      expect(noticeFromDomainEvent(silentProgressEvent, store)).toBeUndefined()

      engine.report(ticketId, {
        state: 'progress',
        summary: 'Need child ticket for PPE E2E',
        requestTicket: {
          title: 'PPE E2E Validation',
          scope: 'flow.event.gateway',
          driver: 'codex',
          model: 'gpt-5',
          reason: 'decouple from monitor ticket',
        },
        at: '2026-11-29T06:02:00.000Z',
      })
      const updatedTicket = repo.tickets.get(ticketId)!
      store.tickets.save(updatedTicket)
      const requestEvent = emittedEvents.at(-1)!
      const mainNotice = noticeFromDomainEvent(requestEvent, store)
      expect(mainNotice?.text).toContain('[Worker Ticket Request] title: PPE E2E Validation')
      expect(mainNotice?.text).toContain('Requested Driver: codex')
    }
    finally {
      store.close()
    }
  })

  it('projects bundled and home skills into native agent directories and preserves git cleanliness', async () => {
    const tools = createMcpTools({
      client: {
        rpc: async (payload: Record<string, unknown>) => {
          await Promise.resolve()
          return { id: String(payload.ticketId ?? 't1') }
        },
      } as unknown as Parameters<typeof createMcpTools>[0]['client'],
      role: 'executor',
      ticketId: 't1',
    })
    const reportTool = tools.find(tool => tool.name === 'famlr_report')
    expect(reportTool).toBeDefined()
    const toolResult = await reportTool?.handler({
      ticketId: 't1',
      state: 'progress',
      summary: 'step',
      notify: true,
      requestTicket: { title: 'Followup', scope: 'Run' },
    })
    expect(toolResult).toMatchObject({ ok: true, state: 'progress' })

    const root = makeTemporaryDirectory('famlr-e2e-skills-')
    const bundled = path.join(root, 'pkg-skills')
    const famlrHome = path.join(root, 'home')
    const homeSkills = path.join(famlrHome, 'skills')
    const cwd = path.join(root, 'repo')

    fs.mkdirSync(path.join(bundled, 'alpha'), { recursive: true })
    fs.writeFileSync(path.join(bundled, 'alpha', 'SKILL.md'), '# alpha\n', 'utf8')
    fs.writeFileSync(path.join(bundled, 'README.md'), '# ignored file\n', 'utf8')
    fs.mkdirSync(path.join(bundled, 'user-custom'), { recursive: true })
    fs.writeFileSync(path.join(bundled, 'user-custom', 'SKILL.md'), '# user-custom\n', 'utf8')
    fs.mkdirSync(path.join(homeSkills, 'beta'), { recursive: true })
    fs.writeFileSync(path.join(homeSkills, 'beta', 'SKILL.md'), '# beta\n', 'utf8')
    fs.mkdirSync(path.join(cwd, '.git', 'info'), { recursive: true })
    fs.writeFileSync(path.join(cwd, '.git', 'info', 'exclude'), '*.log', 'utf8')
    fs.mkdirSync(path.join(cwd, '.agents', 'skills', 'user-custom'), { recursive: true })
    fs.symlinkSync(path.join(root, 'nonexistent-target'), path.join(cwd, '.agents', 'skills', 'stale-link'), 'dir')
    const otherTarget = path.join(root, 'other-target')
    fs.mkdirSync(otherTarget, { recursive: true })
    fs.symlinkSync(otherTarget, path.join(cwd, '.agents', 'skills', 'alpha'), 'dir')

    projectRuntimeSkills({ cwd, famlrHome, driverKind: 'claude', bundledSkillsDir: bundled })
    expect(fs.lstatSync(path.join(cwd, '.agents', 'skills', 'alpha')).isSymbolicLink()).toBe(true)
    expect(fs.lstatSync(path.join(cwd, '.claude', 'skills', 'beta')).isSymbolicLink()).toBe(true)
    expect(fs.existsSync(path.join(cwd, '.agents', 'skills', 'stale-link'))).toBe(false)
    expect(fs.existsSync(path.join(cwd, '.agents', 'skills', 'user-custom'))).toBe(true)

    projectRuntimeSkills({ cwd, famlrHome, driverKind: 'agy', bundledSkillsDir: bundled })
    const agySkillsManifest = JSON.parse(fs.readFileSync(path.join(cwd, '.agents', 'skills.json'), 'utf8')) as { entries: Array<{ path: string }> }
    expect(agySkillsManifest.entries.map(entry => entry.path)).toEqual([fs.realpathSync(bundled), fs.realpathSync(homeSkills)])

    const excludeContent = fs.readFileSync(path.join(cwd, '.git', 'info', 'exclude'), 'utf8')
    expect(excludeContent).toContain('.agents/skills/')
    expect(excludeContent).toContain('.agents/skills.json')
    expect(excludeContent).toContain('.claude/skills/')

    projectRuntimeSkills({ cwd, famlrHome, driverKind: 'claude', bundledSkillsDir: bundled })
    const worktreeCwd = path.join(root, 'wt')
    const worktreeGitDirectory = path.join(root, 'wt-git')
    fs.mkdirSync(worktreeCwd, { recursive: true })
    fs.mkdirSync(worktreeGitDirectory, { recursive: true })
    fs.writeFileSync(path.join(worktreeCwd, '.git'), `gitdir: ${worktreeGitDirectory}\n`, 'utf8')
    projectRuntimeSkills({ cwd: worktreeCwd, bundledSkillsDir: bundled, driverKind: 'codex' })
    expect(fs.existsSync(path.join(worktreeGitDirectory, 'info', 'exclude'))).toBe(true)
    expect(fs.existsSync(path.join(worktreeCwd, '.claude', 'skills'))).toBe(false)

    const emptySkills = path.join(root, 'empty-skills')
    fs.mkdirSync(emptySkills, { recursive: true })
    projectRuntimeSkills({ cwd: worktreeCwd, bundledSkillsDir: emptySkills, driverKind: 'codex' })

    const badGitCwd = path.join(root, 'bad-git')
    fs.mkdirSync(badGitCwd, { recursive: true })
    fs.writeFileSync(path.join(badGitCwd, '.git'), 'not-a-gitdir', 'utf8')
    projectRuntimeSkills({ cwd: badGitCwd, bundledSkillsDir: bundled, driverKind: 'codex' })
    expect(fs.lstatSync(path.join(badGitCwd, '.agents', 'skills', 'alpha')).isSymbolicLink()).toBe(true)
  })

  it('covers generic HostSessionBridge, TmuxHostBridge, resolveHostBridge, online replace rollback, and traex/pi/dsh dispatch', async () => {
    const tmuxBridge = createTmuxHostBridge({
      exec: async (_bin, arguments_) => {
        await Promise.resolve()
        return mockTmuxExec(arguments_)
      },
    })

    expect(tmuxBridge.backend).toBe('tmux')
    const badList = await tmuxBridge.listSessions('bad-sess')
    expect(badList.available).toBe(false)
    const listed = await tmuxBridge.listSessions()
    expect(listed.available).toBe(true)
    expect(listed.sessions).toHaveLength(3)
    expect(listed.sessions[1]?.state).toBe('done')
    expect(await tmuxBridge.captureSession('%0')).toBe('ansi output')
    expect(await tmuxBridge.captureSession('%missing')).toBeNull()
    expect(await tmuxBridge.sendInput('%0', 'ls')).toBe(true)
    expect(await tmuxBridge.sendInput('%0', 'fail-text')).toBe(false)
    expect(await tmuxBridge.sendInput('%fail-enter', 'ls')).toBe(false)
    expect(await tmuxBridge.sendKeys('%0', [])).toBe(true)
    expect(await tmuxBridge.sendKeys('%0', ['C-c'])).toBe(true)

    const famlrHome = makeTemporaryDirectory('famlr-e2e-host-config-')
    fs.writeFileSync(path.join(famlrHome, 'famlr.config.json'), JSON.stringify({
      terminalHost: 'tmux',
      web: { allowTerminalInput: false },
    }), 'utf8')
    expect(resolveHostBridge(famlrHome).backend).toBe('tmux')

    const sessionsPayload = await listHostSessions(famlrHome, undefined, tmuxBridge)
    expect(sessionsPayload.backend).toBe('tmux')
    expect(sessionsPayload.allowTerminalInput).toBe(false)
    await expect(sendHostSessionInput({
      famlrHome,
      sessionId: '%0',
      body: { text: 'blocked' },
      hostBridge: tmuxBridge,
    })).rejects.toThrow('disabled')

    fs.writeFileSync(path.join(famlrHome, 'famlr.config.json'), JSON.stringify({
      terminalHost: 'herdr',
      web: { allowTerminalInput: true },
    }), 'utf8')
    expect(resolveHostBridge(famlrHome).backend).toBe('herdr')
    expect(await sendHostSessionInput({
      famlrHome,
      sessionId: '%0',
      body: { text: 'hello' },
      hostBridge: tmuxBridge,
    })).toEqual({ ok: true })
    await expect(sendHostSessionInput({
      famlrHome,
      sessionId: '%0',
      body: { text: 'fail-text' },
      hostBridge: tmuxBridge,
    })).rejects.toThrow('Failed to send input')
    await expect(sendHostSessionInput({
      famlrHome,
      sessionId: '%0',
      body: {},
      hostBridge: tmuxBridge,
    })).rejects.toThrow('text or keys is required')
    expect(await sendHostSessionInput({
      famlrHome,
      sessionId: '%0',
      body: { keys: ['C-c'] },
      hostBridge: tmuxBridge,
    })).toEqual({ ok: true })

    const fakeHerdrBridge = createHerdrHostBridge({
      listPanes: async () => ({ available: true, panes: [{ paneId: 'w1:p0', title: 'main', state: 'idle' }] }),
      readPaneAnsi: async () => 'herdr-out',
      sendInput: async () => true,
      sendKeys: async () => true,
    })
    const herdrListed = await listHostSessions(famlrHome, undefined, fakeHerdrBridge)
    expect(herdrListed.sessions).toHaveLength(1)
    expect(await sendHostSessionInput({
      famlrHome,
      sessionId: 'w1:p0',
      body: { text: 'hi' },
      hostBridge: fakeHerdrBridge,
    })).toEqual({ ok: true })

    const chunks: string[] = []
    const closeListeners: Array<() => void> = []
    const fakeRequest = {
      on: (_event: string, listener: () => void) => {
        closeListeners.push(listener)
      },
    }
    const fakeResponse = {
      writeHead: () => fakeResponse,
      write: (chunk: string) => {
        chunks.push(chunk)
        return true
      },
    }
    subscribeHostSessionStream({
      sessionId: 'w1:p0',
      request: fakeRequest as unknown as Parameters<typeof subscribeHostSessionStream>[0]['request'],
      response: fakeResponse as unknown as Parameters<typeof subscribeHostSessionStream>[0]['response'],
      hostBridge: fakeHerdrBridge,
      pollIntervalMs: 60_000,
    })
    subscribeHostSessionStream({
      famlrHome,
      sessionId: '%0',
      request: fakeRequest as unknown as Parameters<typeof subscribeHostSessionStream>[0]['request'],
      response: fakeResponse as unknown as Parameters<typeof subscribeHostSessionStream>[0]['response'],
      hostBridge: tmuxBridge,
      pollIntervalMs: 60_000,
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    for (const listener of closeListeners) {
      listener()
    }
    expect(chunks.some(chunk => chunk.includes('herdr-out'))).toBe(true)

    const store = openSqliteStore(path.join(famlrHome, 'state.db'))
    try {
      const basePolicy = PolicyConfigSchema.parse({})
      store.policyVersions.save(basePolicy, 'init')
      store.policyVersions.save({ ...basePolicy, defaultMainModel: 'temp-model' }, 'edit')
      const rpcContext: BusRpcContext = {
        store,
        engine: {} as BusRpcContext['engine'],
        outbox: {} as BusRpcContext['outbox'],
        resolvePolicyView: () => buildPolicyView(basePolicy, new Map()),
      }
      await dispatchBusRpc(rpcContext, {
        method: 'configure',
        target: 'policy',
        policy: basePolicy,
        replace: true,
        actor: 'cli:rollback:1',
      })
      expect(store.policyVersions.current()?.value.defaultMainModel).toBeUndefined()

      const launchedDrivers: DriverKind[] = []
      const slots = new WorkerSlots(() => 2)
      const drivers = createBuiltinDrivers()
      const wrappedDrivers = { ...drivers }
      for (const kindName of ['claude', 'codex', 'agy', 'traex', 'pi', 'dsh'] as const) {
        const driver = drivers[kindName]
        wrappedDrivers[kindName] = {
          ...driver,
          prepareLaunch: (context) => {
            launchedDrivers.push(kindName)
            return driver.prepareLaunch(context)
          },
        }
      }
      const panes = new PaneLifecycle({
        opts: {
          engine: {} as SessionManagerOptions['engine'],
          store,
          effects: {} as SessionManagerOptions['effects'],
          outbox: {} as SessionManagerOptions['outbox'],
          host: {
            ensureSession: async () => {},
            getAgentState: async () => 'missing',
            ensureAgentPane: async spec => ({ paneId: `p-${spec.agentName}`, agentName: spec.agentName, state: 'idle' }),
            submitPrompt: async () => {},
            sendKeys: async () => {},
            readOutput: async () => '',
            reportMetadata: async () => {},
            closePane: async () => {},
            attachCommand: agentName => ['herdr', 'attach', agentName],
          },
          drivers: wrappedDrivers,
          wikiDir: path.join(famlrHome, 'wiki'),
          runtimeDir: path.join(famlrHome, 'runtime'),
          socketPath: path.join(famlrHome, 'famlr.sock'),
          defaultCwd: famlrHome,
          getPolicy: () => basePolicy,
        },
        slots,
        getFamlrHome: () => famlrHome,
        getInstalledDrivers: () => new Set(['claude', 'codex', 'agy', 'traex', 'pi', 'dsh']),
      })

      for (const driverName of ['traex', 'pi', 'dsh'] as const) {
        const fakeTicket: Ticket = {
          id: `tkt_drv_${driverName}`,
          slug: `drv-${driverName}`,
          title: 'Driver test',
          scope: 'scope',
          origin: { triggerId: 'tr', triggerIds: ['tr'] },
          channels: [],
          inputs: [],
          undelivered: [],
          assignments: [],
          createdAt: '2026-11-29T06:00:00.000Z',
          updatedAt: '2026-11-29T06:00:00.000Z',
        }
        await panes.ensureWorkerPane(fakeTicket, {
          id: `asg_${driverName}`,
          state: 'queued',
          driver: driverName,
          createdAt: '2026-11-29T06:00:00.000Z',
        })
      }
      expect(launchedDrivers).toEqual(['traex', 'pi', 'dsh'])

      const tmuxBinDirectory = makeTemporaryDirectory('famlr-e2e-tmux-bin-')
      const fakeTmuxPath = path.join(tmuxBinDirectory, 'tmux')
      fs.writeFileSync(
        fakeTmuxPath,
        [
          '#!/usr/bin/env sh',
          'if [ "$1" = "list-panes" ]; then',
          String.raw`  printf "%s\t%s\t%s\t%s\t0\n" "%9" "worker-tkt_tmux_1" "/tmp" "tmux"`,
          '  exit 0',
          'fi',
          'if [ "$1" = "capture-pane" ]; then',
          String.raw`  printf "tmux-snapshot\n"`,
          '  exit 0',
          'fi',
          'exit 0',
        ].join('\n'),
        { mode: 0o755 },
      )
      const previousPath = process.env.PATH ?? ''
      process.env.PATH = `${tmuxBinDirectory}:${previousPath}`
      try {
        fs.writeFileSync(path.join(famlrHome, 'famlr.config.json'), JSON.stringify({ terminalHost: 'tmux' }), 'utf8')
        const tmuxTicketDetail = await getTicketDetail({
          client: {
            rpc: async (payload: { target?: string }) => {
              await Promise.resolve()
              if (payload.target === 'trace') {
                return { traces: [] }
              }
              return {
                id: 'tkt_tmux_1',
                slug: 'tmux-1',
                title: 'Tmux ticket',
                scope: 'scope',
                origin: { triggerId: 'tr', triggerIds: ['tr'] },
                channels: [],
                inputs: [],
                undelivered: [],
                assignments: [],
                createdAt: '2026-11-29T06:00:00.000Z',
                updatedAt: '2026-11-29T06:00:00.000Z',
              }
            },
          } as unknown as Parameters<typeof getTicketDetail>[0]['client'],
          famlrHome,
        }, 'tkt_tmux_1')
        expect(tmuxTicketDetail.terminal).toBe('tmux-snapshot\n')
      }
      finally {
        process.env.PATH = previousPath
      }
    }
    finally {
      store.close()
    }
  })
})
