import type { HookEvent } from '../agent/session/types.ts'
import type { BusAuthTokens } from '../bus/server.ts'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const MIN_TOKEN_LENGTH = 16

function parseBusAuthTokens(raw: string): BusAuthTokens | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  }
  catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined
  }
  const record = parsed as Record<string, unknown>
  const { admin, executor } = record
  if (typeof admin !== 'string' || typeof executor !== 'string') {
    return undefined
  }
  if (admin === executor || admin.length < MIN_TOKEN_LENGTH || executor.length < MIN_TOKEN_LENGTH) {
    return undefined
  }
  return { admin, executor }
}

function readExistingBusAuthTokens(busAuthPath: string): BusAuthTokens | undefined {
  let raw: string
  try {
    raw = fs.readFileSync(busAuthPath, 'utf8')
  }
  catch {
    return undefined
  }
  const tokens = parseBusAuthTokens(raw)
  if (!tokens) {
    return undefined
  }
  fs.chmodSync(busAuthPath, 0o600)
  return tokens
}

/**
 * Loads persisted admin/executor bus tokens from disk, or generates and persists
 * a new pair with 0o600 permissions so surviving agent panes keep valid auth across restarts.
 */
export function loadOrCreateBusAuthTokens(busAuthPath: string): BusAuthTokens {
  const existing = readExistingBusAuthTokens(busAuthPath)
  if (existing) {
    return existing
  }
  const tokens: BusAuthTokens = {
    admin: randomBytes(24).toString('hex'),
    executor: randomBytes(24).toString('hex'),
  }
  fs.mkdirSync(path.dirname(busAuthPath), { recursive: true })
  fs.writeFileSync(busAuthPath, `${JSON.stringify(tokens, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  fs.chmodSync(busAuthPath, 0o600)
  return tokens
}

export function toHookEvent(raw: Record<string, unknown>): HookEvent {
  return {
    agentName: typeof raw.agentName === 'string' ? raw.agentName : '',
    event: typeof raw.event === 'string' ? raw.event : '',
    ...(typeof raw.sessionId === 'string' && { sessionId: raw.sessionId }),
    ...(typeof raw.at === 'string' && { at: raw.at }),
  }
}

export function resolveSocketSidecarTokenPath(famlrHome: string, socketPath: string): string | undefined {
  const resolvedHome = path.resolve(famlrHome)
  return path.dirname(path.resolve(socketPath)) === resolvedHome
    ? undefined
    : `${socketPath}.token`
}

export function writeAdminBusTokenFiles(options: {
  busTokenPath: string
  famlrHome: string
  socketPath: string
  adminToken: string
}): void {
  const { busTokenPath, famlrHome, socketPath, adminToken } = options
  fs.mkdirSync(path.dirname(busTokenPath), { recursive: true })
  fs.writeFileSync(busTokenPath, `${adminToken}\n`, { encoding: 'utf8', mode: 0o600 })
  fs.chmodSync(busTokenPath, 0o600)
  const sidecarPath = resolveSocketSidecarTokenPath(famlrHome, socketPath)
  const sidecarParent = sidecarPath === undefined ? undefined : path.dirname(sidecarPath)
  if (
    sidecarPath !== undefined
    && sidecarParent !== undefined
    && fs.existsSync(sidecarParent)
    && fs.statSync(sidecarParent).isDirectory()
  ) {
    fs.writeFileSync(sidecarPath, `${adminToken}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.chmodSync(sidecarPath, 0o600)
  }
}

export function removeAdminBusTokenFiles(busTokenPath: string, famlrHome: string, socketPath: string): void {
  for (const candidate of [busTokenPath, resolveSocketSidecarTokenPath(famlrHome, socketPath)]) {
    if (candidate === undefined) {
      continue
    }
    try {
      fs.rmSync(candidate, { force: true })
    }
    catch {
      // ignore cleanup errors
    }
  }
}
