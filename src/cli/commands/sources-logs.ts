import type { SourceRecord } from '../../store/index.ts'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { tryBusRpc, withStore } from './helpers.ts'

export async function sourcesList(famlrHome: string): Promise<SourceRecord[]> {
  const rpcResponse = await tryBusRpc<{ items: SourceRecord[] }>(famlrHome, {
    method: 'query',
    target: 'sources',
  })
  if (rpcResponse)
    return rpcResponse.items
  return withStore(famlrHome, store => store.sources.list())
}

export async function sourcesShow(famlrHome: string, id: string): Promise<SourceRecord> {
  const items = await sourcesList(famlrHome)
  const found = items.find(s => s.id === id)
  if (!found)
    throw new Error(`Unknown source: ${id}`)
  return found
}

export function readLastLogLines(logPath: string, lines = 100): string {
  if (!fs.existsSync(logPath)) {
    return ''
  }
  const safeLines = Math.max(1, Math.floor(lines))
  const content = fs.readFileSync(logPath, 'utf8')
  if (content === '') {
    return ''
  }
  const normalized = content.endsWith('\n') ? content.slice(0, -1) : content
  return normalized.split('\n').slice(-safeLines).join('\n')
}

export function resolveLogPath(famlrHome: string, target: string): string {
  if (target === 'daemon') {
    return path.join(famlrHome, 'logs', 'daemon.log')
  }
  return path.join(famlrHome, 'logs', 'sources', `${target}.log`)
}

function parsePositiveInteger(raw: string | undefined, flag: string): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flag} value: ${raw ?? ''}`)
  }
  return Math.floor(parsed)
}

export function parseLogsArguments(arguments_: string[]): {
  target: string
  lines: number
  follow: boolean
} {
  let target = 'daemon'
  let hasTarget = false
  let lines = 100
  let isFollow = false

  for (let index = 0; index < arguments_.length; index += 1) {
    const token = arguments_[index]
    if (token === '-f' || token === '--follow') {
      isFollow = true
      continue
    }
    if (token === '--lines' || token === '-n') {
      lines = parsePositiveInteger(arguments_.at(index + 1), token)
      index += 1
      continue
    }
    if (!hasTarget && !token.startsWith('-')) {
      target = token
      hasTarget = true
    }
  }

  return { target, lines, follow: isFollow }
}

function readNewLogBytes(logPath: string, offset: number): { chunk: string, nextOffset: number } {
  if (!fs.existsSync(logPath)) {
    return { chunk: '', nextOffset: 0 }
  }
  const stat = fs.statSync(logPath)
  const start = stat.size < offset ? 0 : offset
  if (stat.size <= start) {
    return { chunk: '', nextOffset: start }
  }
  const length = stat.size - start
  const buffer = Buffer.alloc(length)
  const fd = fs.openSync(logPath, 'r')
  try {
    fs.readSync(fd, buffer, 0, length, start)
  }
  finally {
    fs.closeSync(fd)
  }
  return { chunk: buffer.toString('utf8'), nextOffset: stat.size }
}

export async function followLogFile(
  logPath: string,
  options?: { lines?: number, signal?: AbortSignal, write?: (text: string) => void },
): Promise<void> {
  const write = options?.write ?? ((text: string) => process.stdout.write(text))
  const initial = readLastLogLines(logPath, options?.lines ?? 100)
  if (initial !== '') {
    write(`${initial}\n`)
  }
  let offset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0

  const flush = (): void => {
    const { chunk, nextOffset } = readNewLogBytes(logPath, offset)
    offset = nextOffset
    if (chunk !== '') {
      write(chunk)
    }
  }

  await new Promise<void>((resolve) => {
    const timer = setInterval(flush, 250)
    let watcher: fs.FSWatcher | undefined
    const logDirectory = path.dirname(logPath)
    if (fs.existsSync(logDirectory)) {
      watcher = fs.watch(logDirectory, (_eventType, filename) => {
        if (filename === null || filename === path.basename(logPath)) {
          flush()
        }
      })
    }

    const cleanup = (): void => {
      clearInterval(timer)
      watcher?.close()
      process.off('SIGINT', cleanup)
      options?.signal?.removeEventListener('abort', cleanup)
      resolve()
    }

    if (options?.signal?.aborted === true) {
      cleanup()
      return
    }
    process.once('SIGINT', cleanup)
    options?.signal?.addEventListener('abort', cleanup, { once: true })
  })
}

export async function runLogsCommand(famlrHome: string, arguments_: string[]): Promise<void> {
  const parsed = parseLogsArguments(arguments_)
  const logPath = resolveLogPath(famlrHome, parsed.target)
  if (parsed.follow) {
    await followLogFile(logPath, { lines: parsed.lines })
    return
  }
  const output = readLastLogLines(logPath, parsed.lines)
  if (output !== '') {
    process.stdout.write(`${output}\n`)
  }
}

export function sourcesLogs(famlrHome: string, id: string, lines = 100): string {
  return readLastLogLines(resolveLogPath(famlrHome, id), lines)
}

async function setSourceEnabled(famlrHome: string, id: string, isEnabled: boolean): Promise<SourceRecord> {
  const existing = await sourcesShow(famlrHome, id)
  const updated: SourceRecord = { ...existing, enabled: isEnabled }
  const rpcResponse = await tryBusRpc<{ ok: true, source: SourceRecord }>(famlrHome, {
    method: 'configure',
    target: 'source',
    source: updated,
  })
  if (rpcResponse)
    return rpcResponse.source
  return withStore(famlrHome, (store) => {
    store.sources.save(updated)
    return updated
  })
}

export async function sourcesEnable(famlrHome: string, id: string): Promise<SourceRecord> {
  return setSourceEnabled(famlrHome, id, true)
}

export async function sourcesDisable(famlrHome: string, id: string): Promise<SourceRecord> {
  return setSourceEnabled(famlrHome, id, false)
}
