import type { PolicyConfig, VersionEntry } from '../../store/index.ts'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { resolveHerdrSessionName } from '../../agent/terminal-host.ts'
import { FamlrDaemon } from '../../daemon/daemon.ts'
import { isProcessAlive, resolveExecutable, resolveSocketPath, sleep, stripAgentEnvironment } from '../../shared/runtime.ts'
import { tryBusRpc, withStore } from './helpers.ts'

export async function policyShow(famlrHome: string): Promise<VersionEntry<PolicyConfig>> {
  const rpcResponse = await tryBusRpc<VersionEntry<PolicyConfig> | null>(famlrHome, {
    method: 'query',
    target: 'policy',
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, (store) => {
    const current = store.policyVersions.current()
    if (!current)
      throw new Error('Policy has not been initialized; run `famlr init` first.')
    return current
  })
}

export function policyHistory(famlrHome: string, limit = 20): VersionEntry<PolicyConfig>[] {
  return withStore(famlrHome, store => store.policyVersions.history(limit))
}

async function updatePolicy(
  famlrHome: string,
  updater: (previous: PolicyConfig) => PolicyConfig,
  actor: string,
): Promise<VersionEntry<PolicyConfig>> {
  const current = await policyShow(famlrHome)
  const next = updater(current.value)
  const rpcResponse = await tryBusRpc<VersionEntry<PolicyConfig>>(famlrHome, {
    method: 'configure',
    target: 'policy',
    policy: next,
    actor,
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, store => store.policyVersions.save(next, actor))
}

export async function policyPause(famlrHome: string): Promise<VersionEntry<PolicyConfig>> {
  return updatePolicy(famlrHome, previous => ({ ...previous, paused: true }), 'cli:pause')
}

export async function policyResume(famlrHome: string): Promise<VersionEntry<PolicyConfig>> {
  return updatePolicy(famlrHome, previous => ({ ...previous, paused: false }), 'cli:resume')
}

export async function policyRollback(famlrHome: string, revision: number): Promise<VersionEntry<PolicyConfig>> {
  const history = policyHistory(famlrHome, 500)
  const target = history.find(entry => entry.revision === revision)
  if (!target) {
    throw new Error(`Unknown policy revision: ${revision}`)
  }
  const rpcResponse = await tryBusRpc<VersionEntry<PolicyConfig>>(famlrHome, {
    method: 'configure',
    target: 'policy',
    policy: target.value,
    replace: true,
    actor: `cli:rollback:${revision}`,
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, store => store.policyVersions.rollback(revision, `cli:rollback:${revision}`))
}

const FAMLR_LOCK_FILENAME = 'famlr.lock'

export async function daemonStatus(famlrHome: string): Promise<Record<string, unknown>> {
  const rpcResponse = await tryBusRpc<Record<string, unknown>>(famlrHome, { method: 'daemonStatus' })
  if (rpcResponse)
    return { running: true, ...rpcResponse }

  const lockPath = path.join(famlrHome, FAMLR_LOCK_FILENAME)
  let pid: number | undefined
  if (fs.existsSync(lockPath)) {
    const raw = Number(fs.readFileSync(lockPath, 'utf8').trim())
    if (isProcessAlive(raw))
      pid = raw
  }
  return {
    running: false,
    pid: pid ?? null,
    famlrHome,
    socketPath: resolveSocketPath(famlrHome),
  }
}

export async function daemonStartForeground(famlrHome: string): Promise<void> {
  const daemon = new FamlrDaemon({ famlrHome })
  await daemon.start()
  await new Promise<void>((resolve) => {
    let isStopping = false
    const shutdown = (): void => {
      if (isStopping)
        return
      isStopping = true
      void daemon.stop().finally(resolve)
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  })
}

export async function daemonStartBackground(famlrHome: string, cliEntryPath: string): Promise<Record<string, unknown>> {
  const current = await daemonStatus(famlrHome)
  if (current.running === true) {
    return current
  }

  fs.mkdirSync(path.join(famlrHome, 'logs'), { recursive: true })
  const logFd = fs.openSync(path.join(famlrHome, 'logs', 'daemon.log'), 'a')
  try {
    const child = spawn(
      process.execPath,
      [cliEntryPath, '--home', famlrHome, 'daemon', 'start', '--foreground'],
      {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: { ...stripAgentEnvironment(process.env), FAMLR_HOME: famlrHome },
      },
    )
    child.unref()
  }
  finally {
    fs.closeSync(logFd)
  }

  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const status = await daemonStatus(famlrHome)
    if (status.running === true) {
      return status
    }
    await sleep(50)
  }
  throw new Error('Timed out waiting for famlr daemon to start')
}

export async function daemonStop(famlrHome: string): Promise<{ stopped: boolean, pid?: number }> {
  const lockPath = path.join(famlrHome, FAMLR_LOCK_FILENAME)
  if (!fs.existsSync(lockPath)) {
    return { stopped: false }
  }
  const pid = Number(fs.readFileSync(lockPath, 'utf8').trim())
  if (!isProcessAlive(pid)) {
    try {
      fs.unlinkSync(lockPath)
    }
    catch {
      // ignore
    }
    return { stopped: false }
  }
  process.kill(pid, 'SIGTERM')
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return { stopped: true, pid }
    }
    await sleep(50)
  }
  throw new Error(`Timed out waiting for daemon pid ${pid} to exit`)
}

export async function attachAgent(target = 'main', sessionName?: string): Promise<number> {
  const resolvedSession = resolveHerdrSessionName(sessionName)
  let agentName = `worker-${target}`
  if (target === 'main') {
    agentName = 'famlr-main'
  }
  else if (target.startsWith('worker-')) {
    agentName = target
  }
  const herdrBin = resolveExecutable('herdr')
  if (herdrBin === undefined) {
    throw new Error('herdr executable not found in PATH')
  }
  return new Promise<number>((resolve, reject) => {
    const child = spawn(herdrBin, ['--session', resolvedSession, 'agent', 'attach', agentName], {
      stdio: 'inherit',
    })
    child.once('error', reject)
    child.once('exit', code => resolve(code ?? 0))
  })
}
