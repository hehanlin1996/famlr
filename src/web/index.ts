import process from 'node:process'
import {
  runWebForeground,
  webRestartBackground,
  webStartBackground,
  webStatus,
  webStop,
} from './daemon.ts'

export {
  readWebLock,
  resolveWebLockPath,
  runWebForeground,
  type WebDaemonOptions,
  type WebLockData,
  webRestartBackground,
  webStartBackground,
  webStatus,
  type WebStatusResult,
  webStop,
} from './daemon.ts'
export { resolveConfiguredWebAuthToken, startWebServer, type WebServerHandle, type WebServerOptions } from './server.ts'

interface ParsedWebFlags {
  host?: string
  port?: number
  authToken?: string
  foreground: boolean
}

function parseRequiredOption(raw: string | undefined, usage: string): string {
  if (raw === undefined || raw === '') {
    throw new Error(usage)
  }
  return raw
}

function parsePortNumber(raw: string | undefined): number {
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new Error(`Invalid --port value: ${raw ?? ''}`)
  }
  return parsed
}

const WEB_USAGE = 'Usage: famlr web [start [--foreground] | stop | restart | status] [--host <addr>] [--port <port>] [--auth-token <token>]'

function parseWebFlags(arguments_: string[]): ParsedWebFlags {
  let host: string | undefined
  let port: number | undefined
  let authToken: string | undefined
  let isForeground = false

  for (let index = 0; index < arguments_.length; index += 1) {
    const token = arguments_[index]
    if (token === '--foreground') {
      isForeground = true
      continue
    }
    if (token === '--host') {
      host = parseRequiredOption(arguments_.at(index + 1), WEB_USAGE)
      index += 1
      continue
    }
    if (token === '--port') {
      port = parsePortNumber(arguments_.at(index + 1))
      index += 1
      continue
    }
    if (token === '--auth-token') {
      authToken = parseRequiredOption(arguments_.at(index + 1), WEB_USAGE)
      index += 1
      continue
    }
    throw new Error(`Unknown web option: ${token}`)
  }

  return { host, port, authToken, foreground: isForeground }
}

function writeJson(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
}

export async function runWebCommand(
  famlrHome: string,
  arguments_: string[],
  cliEntryPath = process.argv[1],
): Promise<number> {
  const [sub, ...rest] = arguments_
  if (sub === 'status') {
    if (rest.length > 0) {
      throw new Error(`Unknown web option: ${rest[0]}`)
    }
    writeJson(await webStatus(famlrHome))
    return 0
  }
  if (sub === 'stop') {
    if (rest.length > 0) {
      throw new Error(`Unknown web option: ${rest[0]}`)
    }
    writeJson(await webStop(famlrHome))
    return 0
  }
  if (sub === 'start') {
    const flags = parseWebFlags(rest)
    const webOptions = { host: flags.host, port: flags.port, authToken: flags.authToken }
    if (flags.foreground) {
      return runWebForeground(famlrHome, webOptions)
    }
    writeJson(await webStartBackground(famlrHome, cliEntryPath, webOptions))
    return 0
  }
  if (sub === 'restart') {
    const flags = parseWebFlags(rest)
    writeJson(await webRestartBackground(famlrHome, cliEntryPath, {
      host: flags.host,
      port: flags.port,
      authToken: flags.authToken,
    }))
    return 0
  }

  const flags = parseWebFlags(arguments_)
  return runWebForeground(famlrHome, { host: flags.host, port: flags.port, authToken: flags.authToken })
}
