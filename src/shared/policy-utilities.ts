export const BUILTIN_TRUSTED_SOURCES: ReadonlySet<string> = new Set(['local', 'cron'])

export function isBuiltinTrustedSource(source: string): boolean {
  return BUILTIN_TRUSTED_SOURCES.has(source)
}

export interface QuietHoursWindow {
  start: string
  end: string
  timezone?: string
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}

function minutesInTimeZone(isoAt: string, timeZone?: string): number {
  const date = new Date(isoAt)
  if (timeZone === undefined || timeZone === '') {
    return date.getUTCHours() * 60 + date.getUTCMinutes()
  }
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date)
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? '0')
  const minute = Number(parts.find(p => p.type === 'minute')?.value ?? '0')
  return (hour % 24) * 60 + minute
}

export function isInQuietHours(isoAt: string, quietHours: QuietHoursWindow): boolean {
  const current = minutesInTimeZone(isoAt, quietHours.timezone)
  const start = parseMinutes(quietHours.start)
  const end = parseMinutes(quietHours.end)
  if (start === end) {
    return false
  }
  if (start < end) {
    return current >= start && current < end
  }
  return current >= start || current < end
}
