/**
 * Narrows an unknown value to a plain object record (excluding null and arrays).
 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return undefined
}

/**
 * Returns `value` if it is a non-empty string, otherwise `undefined`.
 */
export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Reads a non-empty string field from a record, or returns `undefined`.
 */
export function optionalNonEmptyString(record: Record<string, unknown>, field: string): string | undefined {
  return asString(record[field])
}

/**
 * Parses a JSON object string into a plain record, returning `undefined` on non-objects or parse errors.
 */
export function parseJsonRecord(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) {
    return undefined
  }
  try {
    return asRecord(JSON.parse(trimmed) as unknown)
  }
  catch {
    return undefined
  }
}
