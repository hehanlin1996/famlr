import type { PaneDeltaSegmentDto } from '../shared/web-contract.ts'
import { Buffer } from 'node:buffer'

const MINIMUM_COPY_LINES = 3
const MAX_CANDIDATES = 64

function splitLinesAfter(text: string): string[] {
  if (text === '') {
    return []
  }
  const lines: string[] = []
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\n') {
      continue
    }
    lines.push(text.slice(start, index + 1))
    start = index + 1
  }
  if (start < text.length) {
    lines.push(text.slice(start))
  }
  return lines
}

function keyAt(lines: string[], index: number): string {
  return `${lines[index] ?? ''}\0${lines[index + 1] ?? ''}\0${lines[index + 2] ?? ''}`
}

function matchingLines(options: {
  previous: string[]
  current: string[]
  previousIndex: number
  currentIndex: number
}): number {
  const { previous, current, previousIndex, currentIndex } = options
  let matched = 0
  while (
    previousIndex + matched < previous.length
    && currentIndex + matched < current.length
    && previous[previousIndex + matched] === current[currentIndex + matched]
  ) {
    matched += 1
  }
  return matched
}

function buildLineIndex(previousLines: string[]): Map<string, number[]> {
  const matches = new Map<string, number[]>()
  for (let index = 0; index + MINIMUM_COPY_LINES <= previousLines.length; index += 1) {
    const lineKey = keyAt(previousLines, index)
    const bucket = matches.get(lineKey) ?? []
    if (bucket.length < MAX_CANDIDATES) {
      bucket.push(index)
      matches.set(lineKey, bucket)
    }
  }
  return matches
}

/**
 * Computes a line-level delta between `previous` and `current` pane snapshots.
 */
export function buildPaneDelta(previous: string, current: string): PaneDeltaSegmentDto[] {
  const previousLines = splitLinesAfter(previous)
  const currentLines = splitLinesAfter(current)
  const matches = buildLineIndex(previousLines)
  const segments: PaneDeltaSegmentDto[] = []
  let literalStart = 0

  const flushLiteral = (end: number): void => {
    if (end > literalStart) {
      segments.push({ text: currentLines.slice(literalStart, end).join('') })
    }
  }

  let currentIndex = 0
  while (currentIndex + MINIMUM_COPY_LINES <= currentLines.length) {
    let bestStart = 0
    let bestLines = 0
    const candidates = matches.get(keyAt(currentLines, currentIndex)) ?? []
    for (const previousIndex of candidates) {
      const matched = matchingLines({ previous: previousLines, current: currentLines, previousIndex, currentIndex })
      if (matched > bestLines) {
        bestStart = previousIndex
        bestLines = matched
      }
    }
    if (bestLines < MINIMUM_COPY_LINES) {
      currentIndex += 1
      continue
    }
    flushLiteral(currentIndex)
    segments.push({ copyStart: bestStart, copyLines: bestLines })
    currentIndex += bestLines
    literalStart = currentIndex
  }

  flushLiteral(currentLines.length)
  return segments
}

/**
 * Returns true if sending the delta is meaningfully smaller than sending the full snapshot.
 */
export function isPaneDeltaEfficient(segments: PaneDeltaSegmentDto[], current: string): boolean {
  let literalBytes = 0
  for (const segment of segments) {
    literalBytes += Buffer.byteLength(segment.text ?? '', 'utf8')
  }
  return literalBytes + segments.length * 64 < (Buffer.byteLength(current, 'utf8') * 3) / 4
}

/**
 * Applies `segments` onto `previous`, returning `undefined` if any copy range is out of bounds.
 */
export function applyPaneDelta(previous: string, segments: PaneDeltaSegmentDto[]): string | undefined {
  const previousLines = splitLinesAfter(previous)
  const parts: string[] = []
  for (const segment of segments) {
    if (segment.copyLines !== undefined && segment.copyLines > 0) {
      const start = segment.copyStart ?? 0
      const end = start + segment.copyLines
      if (start < 0 || end > previousLines.length) {
        return undefined
      }
      parts.push(previousLines.slice(start, end).join(''))
    }
    if (segment.text !== undefined) {
      parts.push(segment.text)
    }
  }
  return parts.join('')
}
