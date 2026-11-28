import type { WebStatusResult } from '../../web/index.ts'
import {
  webStartBackground,
  webStatus,
  webStop,
} from '../../web/index.ts'
import { daemonStartBackground, daemonStatus, daemonStop } from './policy-daemon.ts'

export interface LifecycleOptions {
  host?: string
  port?: number
  noWeb?: boolean
}

export interface LifecycleStartResult {
  daemon: Record<string, unknown>
  web: WebStatusResult | null
}

export interface LifecycleStopResult {
  web: { stopped: boolean, pid?: number }
  daemon: { stopped: boolean, pid?: number }
}

export interface LifecycleStatusResult {
  daemon: Record<string, unknown>
  web: WebStatusResult
}

function parseRequiredHost(raw: string | undefined): string {
  if (raw === undefined || raw === '') {
    throw new Error('Usage: famlr start [--host <addr>] [--port <port>] [--no-web]')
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

export function parseLifecycleFlags(arguments_: string[]): LifecycleOptions {
  let host: string | undefined
  let port: number | undefined
  let isNoWeb = false

  for (let index = 0; index < arguments_.length; index += 1) {
    const token = arguments_[index]
    if (token === '--no-web') {
      isNoWeb = true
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
    throw new Error(`Unknown option: ${token}`)
  }

  return { host, port, noWeb: isNoWeb }
}

export async function startAll(
  famlrHome: string,
  cliEntryPath: string,
  options?: LifecycleOptions,
): Promise<LifecycleStartResult> {
  const daemon = await daemonStartBackground(famlrHome, cliEntryPath)
  const web = options?.noWeb
    ? null
    : await webStartBackground(famlrHome, cliEntryPath, {
        host: options?.host,
        port: options?.port,
      })
  return { daemon, web }
}

export async function stopAll(famlrHome: string): Promise<LifecycleStopResult> {
  const web = await webStop(famlrHome)
  const daemon = await daemonStop(famlrHome)
  return { web, daemon }
}

export async function restartAll(
  famlrHome: string,
  cliEntryPath: string,
  options?: LifecycleOptions,
): Promise<LifecycleStartResult> {
  const previousWeb = await webStatus(famlrHome)
  await stopAll(famlrHome)
  return startAll(famlrHome, cliEntryPath, {
    host: options?.host ?? previousWeb.host ?? undefined,
    port: options?.port ?? previousWeb.port ?? undefined,
    noWeb: options?.noWeb,
  })
}

export async function statusAll(famlrHome: string): Promise<LifecycleStatusResult> {
  const [daemon, web] = await Promise.all([
    daemonStatus(famlrHome),
    webStatus(famlrHome),
  ])
  return { daemon, web }
}
