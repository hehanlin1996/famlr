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
export { startWebServer, type WebServerHandle, type WebServerOptions } from './server.ts'

interface ParsedWebFlags {
  host?: string
  port?: number
  foreground: boolean
}

function parseRequiredHost(raw: string | undefined): string {
  if (raw === undefined || raw === '') {
    throw new Error('Usage: famlr web [start [--foreground] | stop | restart | status] [--host <addr>] [--port <port>]')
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

function parseWebFlags(arguments_: string[]): ParsedWebFlags {
  let host: string | undefined
  let port: number | undefined
  let isForeground = false

  for (let index = 0; index < arguments_.length; index += 1) {
    const token = arguments_[index]
    if (token === '--foreground') {
      isForeground = true
      continue
    }
    if (token === '--host') {
      host = parseRequiredHost(arguments_.at(index + 1))
      index += 1
      continue
    }
    if (token === '--port') {
      port = parsePortNumber(arguments_.at(index + 1))
      index += 1
      continue
    }
    throw new Error(`Unknown web option: ${token}`)
  }

  return { host, port, foreground: isForeground }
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
    if (flags.foreground) {
      return runWebForeground(famlrHome, { host: flags.host, port: flags.port })
    }
    writeJson(await webStartBackground(famlrHome, cliEntryPath, { host: flags.host, port: flags.port }))
    return 0
  }
  if (sub === 'restart') {
    const flags = parseWebFlags(rest)
    writeJson(await webRestartBackground(famlrHome, cliEntryPath, { host: flags.host, port: flags.port }))
    return 0
  }

  const flags = parseWebFlags(arguments_)
  return runWebForeground(famlrHome, { host: flags.host, port: flags.port })
}
