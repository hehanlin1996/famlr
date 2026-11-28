import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBuiltinDrivers, DshDriver, PiDriver, TraexDriver } from '../../src/agent/driver.ts'
import { TmuxHost } from '../../src/agent/terminal-host.ts'

const temporaryDirectories: string[] = []

function makeTemporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-drivers-tmux-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('new agent drivers (traex, pi, dsh)', () => {
  it('registers all 6 builtin drivers', () => {
    const drivers = createBuiltinDrivers()
    expect(Object.keys(drivers).toSorted((a, b) => a.localeCompare(b))).toEqual(['agy', 'claude', 'codex', 'dsh', 'pi', 'traex'])
  })

  it('builds launch spec for traex, pi, and dsh', () => {
    const runtimeDirectory = makeTemporaryDirectory()
    const baseContext = {
      agentName: 'worker-t1',
      role: 'executor' as const,
      ticketId: 't1',
      runtimeDir: runtimeDirectory,
      socketPath: path.join(runtimeDirectory, 'famlr.sock'),
      systemPrompt: 'Execute task',
      model: 'test-model',
      cwd: runtimeDirectory,
    }

    const traexSpec = new TraexDriver().prepareLaunch({ ...baseContext, resumeSessionId: 'sess-1' })
    expect(traexSpec.herdrKind).toBe('traex')
    expect(traexSpec.args.slice(0, 3)).toEqual(['exec', 'resume', 'sess-1'])
    expect(traexSpec.args.some(argument => argument.includes('model="test-model"'))).toBe(true)

    const piSpec = new PiDriver().prepareLaunch({ ...baseContext, sessionId: 'pi-sess-1' })
    expect(piSpec.herdrKind).toBe('pi')
    expect(piSpec.args).toContain('--append-system-prompt')
    expect(piSpec.args).toContain('--session-id')
    expect(piSpec.env.PI_MCP_CONFIG).toBe(piSpec.mcpConfigPath)

    const dshSpec = new DshDriver().prepareLaunch({ ...baseContext, dshProfile: 'custom-profile' })
    expect(dshSpec.herdrKind).toBe('dsh')
    expect(dshSpec.args).toContain('--profile')
    expect(dshSpec.args).toContain('custom-profile')
    expect(dshSpec.args).toContain('--approval-policy')
    expect(dshSpec.env.DSH_MCP_CONFIG).toBe(dshSpec.mcpConfigPath)
  })
})

describe('tmux TerminalHost', () => {
  it('manages tmux panes and detects working vs idle state heuristically', async () => {
    const calls: string[][] = []
    let currentTime = 1000
    let capturedOutput = 'Running tests...\n'
    let hasPane = true
    const cwd = makeTemporaryDirectory()

    const host = new TmuxHost({
      sessionName: 'famlr-test',
      defaultCwd: cwd,
      quiescenceMs: 3000,
      now: () => currentTime,
      exec: async (_command, arguments_) => {
        calls.push(arguments_)
        const subcommand = arguments_[0]
        if (subcommand === 'has-session') {
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        if (subcommand === 'list-panes') {
          return {
            stdout: hasPane ? '%1\tworker-t1\n' : '',
            stderr: '',
            exitCode: 0,
          }
        }
        if (subcommand === 'new-window') {
          return { stdout: '%1\n', stderr: '', exitCode: 0 }
        }
        if (subcommand === 'capture-pane') {
          return { stdout: capturedOutput, stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
    })

    const pane = await host.ensureAgentPane({
      agentName: 'worker-t1',
      kind: 'pi',
      cwd,
      args: ['--model', 'test'],
    })
    expect(pane.paneId).toBe('%1')

    expect(await host.getAgentState('worker-t1')).toBe('working')
    currentTime += 3500
    expect(await host.getAgentState('worker-t1')).toBe('idle')

    capturedOutput = 'Prompt ready\n> '
    expect(await host.getAgentState('worker-t1')).toBe('working')
    capturedOutput = 'Prompt ready\n> '
    expect(await host.getAgentState('worker-t1')).toBe('idle')

    await host.submitPrompt('worker-t1', 'hello')
    expect(calls.some(c => c[0] === 'send-keys' && c.includes('-l') && c.includes('hello'))).toBe(true)

    hasPane = false
    expect(await host.getAgentState('worker-t1')).toBe('missing')
    expect(host.attachCommand('worker-t1')).toEqual(['tmux', 'attach-session', '-t', 'famlr-test'])
  })
})
