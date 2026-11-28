import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_ATTACHMENT_RETENTION_DAYS = 7
const MS_PER_DAY = 86_400_000
const DATE_DIRECTORY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

export interface PruneExpiredAttachmentsOptions {
  retentionDays?: number
  nowMs?: number
}

function parseUtcDateDirectoryMs(name: string): number | undefined {
  const match = DATE_DIRECTORY_PATTERN.exec(name)
  if (!match) {
    return undefined
  }

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const utcMs = Date.UTC(year, month - 1, day)
  const parsed = new Date(utcMs)
  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
  ) {
    return undefined
  }
  return utcMs
}

function resolveCutoffUtcMs(nowMs: number, retentionDays: number): number {
  const nowDate = new Date(nowMs)
  const todayUtcMs = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate(),
  )
  return todayUtcMs - retentionDays * MS_PER_DAY
}

function readAttachmentEntries(attachmentsDirectory: string): fs.Dirent[] {
  try {
    return fs.readdirSync(attachmentsDirectory, { withFileTypes: true })
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw error
  }
}

function isExpiredDateDirectory(entry: fs.Dirent, cutoffUtcMs: number): boolean {
  if (!entry.isDirectory()) {
    return false
  }
  const directoryUtcMs = parseUtcDateDirectoryMs(entry.name)
  return directoryUtcMs !== undefined && directoryUtcMs < cutoffUtcMs
}

/**
 * Removes `<famlrHome>/attachments/YYYY-MM-DD` subdirectories strictly older than
 * `retentionDays` (default 7 days), ignoring non-date entries and missing roots.
 */
export function pruneExpiredAttachments(
  famlrHome: string,
  options?: PruneExpiredAttachmentsOptions,
): string[] {
  const rawRetentionDays = options?.retentionDays ?? DEFAULT_ATTACHMENT_RETENTION_DAYS
  if (!Number.isFinite(rawRetentionDays) || rawRetentionDays < 0) {
    return []
  }

  const retentionDays = Math.floor(rawRetentionDays)
  const nowMs = options?.nowMs ?? Date.now()
  const cutoffUtcMs = resolveCutoffUtcMs(nowMs, retentionDays)
  const attachmentsDirectory = path.join(famlrHome, 'attachments')
  const entries = readAttachmentEntries(attachmentsDirectory)
  const removed: string[] = []

  for (const entry of entries) {
    if (!isExpiredDateDirectory(entry, cutoffUtcMs)) {
      continue
    }
    fs.rmSync(path.join(attachmentsDirectory, entry.name), { recursive: true, force: true })
    removed.push(entry.name)
  }

  return removed
}
