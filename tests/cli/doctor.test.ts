import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatDoctorReport, runDoctor, runDoctorCommand } from '../../src/cli/commands/index.ts'

const temporaryDirectories: string[] = []

function makeTemporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-doctor-test-'))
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

describe('famlr doctor', () => {
  it('passes when all core dependencies are available', async () => {
    const famlrHome = makeTemporaryDirectory()
    fs.writeFileSync(path.join(famlrHome, 'state.db'), '', 'utf8')
    fs.mkdirSync(path.join(famlrHome, 'wiki'), { recursive: true })

    const report = await runDoctor(famlrHome, {
      nodeVersion: '24.16.0',
      nodeExecPath: '/usr/local/bin/node',
      hasNodeSqlite: () => true,
      resolveExecutable: (command) => {
        const map: Record<string, string> = {
          'git': '/usr/bin/git',
          'herdr': '/usr/local/bin/herdr',
          'famlr-mcp': '/usr/local/bin/famlr-mcp',
          'codex': '/usr/local/bin/codex',
        }
        return map[command]
      },
      readCommandVersion: (exe) => {
        if (exe.endsWith('git'))
          return 'git version 2.43.0'
        if (exe.endsWith('herdr'))
          return 'herdr 0.9.5'
      },
      daemonStatusFn: async home => ({
        running: true,
        pid: 12_345,
        socketPath: path.join(home, 'famlr.sock'),
      }),
    })

    expect(report.ok).toBe(true)
    expect(report.core.every(item => item.status === 'ok')).toBe(true)
    expect(report.optional.drivers.find(d => d.name === 'codex')?.available).toBe(true)
    expect(report.optional.drivers.find(d => d.name === 'claude')?.available).toBe(false)
    expect(report.optional.larkCli.available).toBe(false)
    expect(report.optional.home.initialized).toBe(true)
    expect(report.optional.daemon.running).toBe(true)
    expect(formatDoctorReport(report)).toContain('Doctor result: PASS')
  })

  it('fails with actionable hints when core dependencies are missing or node is too old', async () => {
    const famlrHome = makeTemporaryDirectory()
    const chunks: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk))
      return true
    })

    const exitCode = await runDoctorCommand({
      famlrHome,
      json: true,
      env: {
        nodeVersion: '20.11.0',
        nodeExecPath: '/usr/bin/node',
        hasNodeSqlite: () => false,
        resolveExecutable: () => {},
        cliEntryPath: path.join(famlrHome, 'nonexistent', 'main.js'),
        daemonStatusFn: async home => ({
          running: false,
          pid: null,
          socketPath: path.join(home, 'famlr.sock'),
        }),
      },
    })

    expect(exitCode).toBe(1)
    const parsed = JSON.parse(chunks.join('')) as {
      ok: boolean
      core: Array<{ id: string, status: string, hint?: string }>
    }
    expect(parsed.ok).toBe(false)
    expect(parsed.core.map(item => [item.id, item.status])).toEqual([
      ['node', 'fail'],
      ['git', 'fail'],
      ['herdr', 'fail'],
      ['famlr-mcp', 'fail'],
    ])
    for (const item of parsed.core) {
      expect(item.hint).toBeTruthy()
    }
  })

  it('accepts sibling dist/mcp/bin.js when famlr-mcp is not on PATH', async () => {
    const root = makeTemporaryDirectory()
    const cliEntry = path.join(root, 'dist', 'cli', 'main.js')
    const mcpEntry = path.join(root, 'dist', 'mcp', 'bin.js')
    fs.mkdirSync(path.dirname(cliEntry), { recursive: true })
    fs.mkdirSync(path.dirname(mcpEntry), { recursive: true })
    fs.writeFileSync(cliEntry, '#!/usr/bin/env node\n', 'utf8')
    fs.writeFileSync(mcpEntry, '#!/usr/bin/env node\n', 'utf8')

    const report = await runDoctor(path.join(root, 'home'), {
      nodeVersion: '24.0.0',
      hasNodeSqlite: () => true,
      cliEntryPath: cliEntry,
      resolveExecutable: (command) => {
        if (command === 'git')
          return '/usr/bin/git'
        if (command === 'herdr')
          return '/usr/bin/herdr'
      },
      readCommandVersion: exe => (exe.endsWith('herdr') ? 'herdr 0.9.5' : 'git version 2.43.0'),
      daemonStatusFn: async home => ({
        running: false,
        pid: null,
        socketPath: path.join(home, 'famlr.sock'),
      }),
    })

    expect(report.ok).toBe(true)
    const mcpCheck = report.core.find(item => item.id === 'famlr-mcp')
    expect(mcpCheck?.status).toBe('ok')
    expect(mcpCheck?.path).toBe(mcpEntry)
  })
})
