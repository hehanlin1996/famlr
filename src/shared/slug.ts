function trimDashes(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value[start] === '-') {
    start += 1
  }
  while (end > start && value[end - 1] === '-') {
    end -= 1
  }
  return value.slice(start, end)
}

/**
 * Normalizes a human title into a bounded, dash-trimmed ASCII slug (`ticket` fallback).
 */
export function slugifyTitle(title: string, fallback = 'ticket', maxLength = 48): string {
  const normalized = title.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-')
  const slug = trimDashes(normalized).slice(0, maxLength)
  return slug === '' ? fallback : slug
}
