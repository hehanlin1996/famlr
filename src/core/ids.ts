import type { ThreadReference } from './model.ts'
import { createHash } from 'node:crypto'

/**
 * Computes a deterministic, URL- and filename-safe ID from the given parts.
 */
export function key(...parts: string[]): string {
  const digest = createHash('sha256')
  for (const part of parts) {
    digest.update(`${part.length}:${part}\0`)
  }
  const hash = digest.digest('hex').slice(0, 16)
  const prefix = parts[0]?.replaceAll(/[^\w-]/g, '').slice(0, 16)
  return prefix ? `${prefix}_${hash}` : hash
}

/**
 * Normalizes a timestamp string to canonical ISO-8601 UTC format.
 */
export function isoTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new RangeError(`Invalid timestamp: ${value}`)
  }
  return date.toISOString()
}

/**
 * Computes the canonical storage key for a thread reference.
 */
export function threadKey(reference: ThreadReference): string {
  return key('thread', reference.source, reference.id)
}
