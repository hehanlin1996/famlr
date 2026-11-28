import fs from 'node:fs'
import path from 'node:path'

/**
 * Reads the trailing `lines` from a log file, returning an empty string if absent.
 */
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

/**
 * Resolves the log file path for `'daemon'` or a named source target under `<famlrHome>/logs`.
 */
export function resolveLogPath(famlrHome: string, target: string): string {
  if (target === 'daemon') {
    return path.join(famlrHome, 'logs', 'daemon.log')
  }
  return path.join(famlrHome, 'logs', 'sources', `${target}.log`)
}
