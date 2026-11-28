import type { ReactElement } from 'react'
import { useEffect, useMemo, useRef } from 'react'

interface AnsiSpan {
  text: string
  color?: string
  bold?: boolean
}

const ESCAPE_CHAR = '\u{1B}'
const ANSI_SGR_PATTERN = new RegExp(String.raw`${ESCAPE_CHAR}\[([0-9;]*)m`, 'g')

const SGR_FG_COLORS: Record<number, string> = {
  30: '#2d2d2d',
  31: '#e06c75',
  32: '#98c379',
  33: '#e5c07b',
  34: '#61afef',
  35: '#c678dd',
  36: '#56b6c2',
  37: '#dcdfe4',
  90: '#7f848e',
  91: '#f48771',
  92: '#b5cea8',
  93: '#dcdcaa',
  94: '#9cdcfe',
  95: '#c586c0',
  96: '#4ec9b0',
  97: '#ffffff',
}

function applySingleSgrCode(code: number, state: { color?: string, bold: boolean }): void {
  switch (code) {
    case 1: {
      state.bold = true
      return
    }
    case 22: {
      state.bold = false
      return
    }
    case 39: {
      state.color = undefined
      return
    }
    default: {
      if (SGR_FG_COLORS[code] !== undefined) {
        state.color = SGR_FG_COLORS[code]
      }
    }
  }
}

function applySgrCodes(codes: number[], state: { color?: string, bold: boolean }): void {
  if (codes.length === 0 || codes.includes(0)) {
    state.color = undefined
    state.bold = false
  }
  for (const code of codes) {
    applySingleSgrCode(code, state)
  }
}

function pushTextSpan(spans: AnsiSpan[], text: string, state: { color?: string, bold: boolean }): void {
  if (text === '') {
    return
  }
  spans.push({
    text,
    ...(state.color !== undefined && { color: state.color }),
    ...(state.bold && { bold: true }),
  })
}

function parseAnsiSpans(raw: string): AnsiSpan[] {
  const spans: AnsiSpan[] = []
  let lastIndex = 0
  const state: { color?: string, bold: boolean } = { bold: false }

  for (const match of raw.matchAll(ANSI_SGR_PATTERN)) {
    const matchIndex = match.index ?? 0
    pushTextSpan(spans, raw.slice(lastIndex, matchIndex), state)
    const codes = (match[1] ?? '').split(';').filter(Boolean).map(Number)
    applySgrCodes(codes, state)
    lastIndex = matchIndex + match[0].length
  }
  pushTextSpan(spans, raw.slice(lastIndex), state)
  return spans
}

export function AnsiTerminal(properties: Readonly<{
  content: string
  emptyText: string
}>): ReactElement {
  const { content, emptyText } = properties
  const preReference = useRef<HTMLPreElement | null>(null)
  const spans = useMemo(() => parseAnsiSpans(content), [content])

  useEffect(() => {
    const element = preReference.current
    if (element) {
      element.scrollTop = element.scrollHeight
    }
  }, [content])

  return (
    <pre ref={preReference} className="ansi-terminal">
      {spans.length === 0
        ? <span style={{ color: '#9c968b' }}>{emptyText}</span>
        : spans.map((span, index) => (
            <span
              key={index}
              style={{
                ...(span.color !== undefined && { color: span.color }),
                ...(span.bold === true && { fontWeight: 700 }),
              }}
            >
              {span.text}
            </span>
          ))}
    </pre>
  )
}
