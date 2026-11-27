import process from 'node:process'

function formatLogValue(value: unknown): string {
  if (value instanceof Error) {
    return JSON.stringify(value.message)
  }
  if (typeof value === 'string') {
    return value === '' || /[\s"=]/.test(value) ? JSON.stringify(value) : value
  }
  if (typeof value === 'object' && value !== null) {
    return JSON.stringify(value)
  }
  return String(value)
}

/**
 * Formats a single structured lifecycle log line:
 * `[ISO-timestamp] [component] event key=value...`
 */
export function formatLogLine(
  component: string,
  event: string,
  fields?: Record<string, unknown>,
): string {
  const timestamp = new Date().toISOString()
  let suffix = ''
  if (fields !== undefined) {
    const parts: string[] = []
    for (const [fieldKey, fieldValue] of Object.entries(fields)) {
      if (fieldValue !== undefined) {
        parts.push(`${fieldKey}=${formatLogValue(fieldValue)}`)
      }
    }
    if (parts.length > 0) {
      suffix = ` ${parts.join(' ')}`
    }
  }
  return `[${timestamp}] [${component}] ${event}${suffix}\n`
}

/**
 * Writes a structured lifecycle log line to `process.stderr`.
 */
export function logStderr(
  component: string,
  event: string,
  fields?: Record<string, unknown>,
): void {
  process.stderr.write(formatLogLine(component, event, fields))
}
