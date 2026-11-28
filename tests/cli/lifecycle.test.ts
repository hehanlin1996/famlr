import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { stopAll } from '../../src/cli/commands/lifecycle.ts'
import { initFamlrHome } from '../../src/cli/init.ts'
import { readWebLock, resolveWebLockPath, webStatus } from '../../src/web/index.ts'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')
const CLI_ENTRY_PATH = path.join(REPO_ROOT, 'src', 'cli', 'main.ts')

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate free port')))
        return
      }
      const { port } = address
      server.close(error => (error ? reject(error) : resolve(port)))
    })
  })
}

async function runCliProcess(
  arguments_: string[],
  options: { famlrHome: string, herdrSession: string, cwd: string },
): Promise<{ code: number, stdout: string, stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [CLI_ENTRY_PATH, '--home', options.famlrHome, ...arguments_],
      {
        cwd: options.cwd,
        env: {
          ...process.env,
          FAMLR_HOME: options.famlrHome,
          FAMLR_HERDR_SESSION: options.herdrSession,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => (stdout += String(chunk)))
    child.stderr.on('data', chunk => (stderr += String(chunk)))
    child.once('error', reject)
    child.once('exit', code => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

describe('unified service lifecycle & web daemon', () => {
  let temporaryDirectory: string
  let famlrHome: string
  let fallbackCwd: string
  let herdrSession: string

  beforeEach(async () => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-lifecycle-'))
    famlrHome = path.join(temporaryDirectory, 'home')
    fallbackCwd = path.join(temporaryDirectory, 'cwd')
    herdrSession = `famlr-test-${process.pid}-${Date.now()}`
    fs.mkdirSync(path.join(fallbackCwd, 'dist', 'web'), { recursive: true })
    fs.writeFileSync(path.join(fallbackCwd, 'dist', 'web', 'index.html'), '<!doctype html><html></html>\n', 'utf8')
    await initFamlrHome(famlrHome, { ownerOpenId: 'ou_test_lifecycle' })
  })

  afterEach(async () => {
    try {
      await stopAll(famlrHome)
    }
    catch {
      // ignore cleanup errors
    }
    fs.rmSync(temporaryDirectory, { recursive: true, force: true })
  })

  it('manages web start, status, and stop in background', async () => {
    const port = await getFreePort()
    const runOptions = { famlrHome, herdrSession, cwd: fallbackCwd }

    const startResult = await runCliProcess(['web', 'start', '--host', '127.0.0.1', '--port', String(port)], runOptions)
    expect(startResult.code, startResult.stderr).toBe(0)
    const started = JSON.parse(startResult.stdout) as { running: boolean, pid: number, port: number, reachable: boolean }
    expect(started.running).toBe(true)
    expect(started.port).toBe(port)
    expect(started.reachable).toBe(true)
    expect(readWebLock(famlrHome)?.pid).toBe(started.pid)

    const statusResult = await runCliProcess(['web', 'status'], runOptions)
    expect(statusResult.code, statusResult.stderr).toBe(0)
    const status = JSON.parse(statusResult.stdout) as { running: boolean, port: number }
    expect(status.running).toBe(true)
    expect(status.port).toBe(port)

    const stopResult = await runCliProcess(['web', 'stop'], runOptions)
    expect(stopResult.code, stopResult.stderr).toBe(0)
    const stopped = JSON.parse(stopResult.stdout) as { stopped: boolean, pid: number }
    expect(stopped.stopped).toBe(true)
    expect(stopped.pid).toBe(started.pid)
    expect(fs.existsSync(resolveWebLockPath(famlrHome))).toBe(false)
  }, 20_000)

  it('starts, reports status, restarts preserving port, and stops daemon + web together', async () => {
    const port = await getFreePort()
    const runOptions = { famlrHome, herdrSession, cwd: fallbackCwd }

    const initialStatusResult = await runCliProcess(['status'], runOptions)
    expect(initialStatusResult.code, initialStatusResult.stderr).toBe(0)
    const initialStatus = JSON.parse(initialStatusResult.stdout) as {
      daemon: { running: boolean }
      web: { running: boolean }
    }
    expect(initialStatus.daemon.running).toBe(false)
    expect(initialStatus.web.running).toBe(false)

    const startResult = await runCliProcess(['start', '--host', '127.0.0.1', '--port', String(port)], runOptions)
    expect(startResult.code, startResult.stderr).toBe(0)
    const started = JSON.parse(startResult.stdout) as {
      daemon: { running: boolean, pid: number }
      web: { running: boolean, pid: number, port: number, reachable: boolean }
    }
    expect(started.daemon.running).toBe(true)
    expect(started.web.running).toBe(true)
    expect(started.web.port).toBe(port)
    expect(started.web.reachable).toBe(true)

    const restartResult = await runCliProcess(['restart'], runOptions)
    expect(restartResult.code, restartResult.stderr).toBe(0)
    const restarted = JSON.parse(restartResult.stdout) as {
      daemon: { running: boolean, pid: number }
      web: { running: boolean, pid: number, port: number }
    }
    expect(restarted.daemon.running).toBe(true)
    expect(restarted.web.running).toBe(true)
    expect(restarted.web.port).toBe(port)
    expect(restarted.web.pid).not.toBe(started.web.pid)

    const stopResult = await runCliProcess(['stop'], runOptions)
    expect(stopResult.code, stopResult.stderr).toBe(0)
    const stopped = JSON.parse(stopResult.stdout) as {
      web: { stopped: boolean }
      daemon: { stopped: boolean }
    }
    expect(stopped.web.stopped).toBe(true)
    expect(stopped.daemon.stopped).toBe(true)

    const finalStatusResult = await runCliProcess(['status'], runOptions)
    expect(finalStatusResult.code, finalStatusResult.stderr).toBe(0)
    const finalStatus = JSON.parse(finalStatusResult.stdout) as {
      daemon: { running: boolean }
      web: { running: boolean }
    }
    expect(finalStatus.daemon.running).toBe(false)
    expect(finalStatus.web.running).toBe(false)
  }, 30_000)

  it('supports --no-web on famlr start and cleans stale web.lock', async () => {
    const runOptions = { famlrHome, herdrSession, cwd: fallbackCwd }
    fs.writeFileSync(
      resolveWebLockPath(famlrHome),
      JSON.stringify({ pid: 999_999, host: '127.0.0.1', port: 4310, url: 'http://127.0.0.1:4310' }),
      'utf8',
    )
    const staleStatus = await webStatus(famlrHome)
    expect(staleStatus.running).toBe(false)
    expect(fs.existsSync(resolveWebLockPath(famlrHome))).toBe(false)

    const startResult = await runCliProcess(['start', '--no-web'], runOptions)
    expect(startResult.code, startResult.stderr).toBe(0)
    const started = JSON.parse(startResult.stdout) as {
      daemon: { running: boolean }
      web: null
    }
    expect(started.daemon.running).toBe(true)
    expect(started.web).toBeNull()

    const stopResult = await runCliProcess(['stop'], runOptions)
    expect(stopResult.code, stopResult.stderr).toBe(0)
    const stopped = JSON.parse(stopResult.stdout) as {
      web: { stopped: boolean }
      daemon: { stopped: boolean }
    }
    expect(stopped.web.stopped).toBe(false)
    expect(stopped.daemon.stopped).toBe(true)
  }, 20_000)
})
