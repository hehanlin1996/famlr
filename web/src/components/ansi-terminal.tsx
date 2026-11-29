import type { ReactElement } from 'react'
import { useEffect, useMemo, useRef } from 'react'

export type TerminalThemeId = 'warm-dark' | 'tokyo-night' | 'solarized-light'

const SOLARIZED_LIGHT_THEME: TerminalThemeId = 'solarized-light'

export const TERMINAL_THEMES: ReadonlyArray<{ id: TerminalThemeId, label: string }> = [
  { id: 'warm-dark', label: 'Warm Charcoal' },
  { id: 'tokyo-night', label: 'Tokyo Night' },
  { id: SOLARIZED_LIGHT_THEME, label: 'Solarized Light' },
]

interface AnsiSpan {
  text: string
  color?: string
  bold?: boolean
}

const ESCAPE_CHAR = '\u{1B}'
const ANSI_SGR_PATTERN = new RegExp(String.raw`${ESCAPE_CHAR}\[([0-9;]*)m`, 'g')

const DARK_SGR_COLORS: Record<number, string> = {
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

const LIGHT_SGR_COLORS: Record<number, string> = {
  30: '#073642',
  31: '#dc322f',
  32: '#558b2f',
  33: '#b58900',
  34: '#268bd2',
  35: '#d33682',
  36: '#2aa198',
  37: '#586e75',
  90: '#93a1a1',
  91: '#cb4b16',
  92: '#719e07',
  93: '#9a6700',
  94: '#1d6fa5',
  95: '#6c71c4',
  96: '#1a7f77',
  97: '#002b36',
}

function applySingleSgrCode(
  code: number,
  state: { color?: string, bold: boolean },
  palette: Record<number, string>,
): void {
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
      if (palette[code] !== undefined) {
        state.color = palette[code]
      }
    }
  }
}

function applySgrCodes(
  codes: number[],
  state: { color?: string, bold: boolean },
  palette: Record<number, string>,
): void {
  if (codes.length === 0 || codes.includes(0)) {
    state.color = undefined
    state.bold = false
  }
  for (const code of codes) {
    applySingleSgrCode(code, state, palette)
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

function parseAnsiSpans(raw: string, theme: TerminalThemeId): AnsiSpan[] {
  const palette = theme === SOLARIZED_LIGHT_THEME ? LIGHT_SGR_COLORS : DARK_SGR_COLORS
  const spans: AnsiSpan[] = []
  let lastIndex = 0
  const state: { color?: string, bold: boolean } = { bold: false }

  for (const match of raw.matchAll(ANSI_SGR_PATTERN)) {
    const matchIndex = match.index ?? 0
    pushTextSpan(spans, raw.slice(lastIndex, matchIndex), state)
    const codes = (match[1] ?? '').split(';').filter(Boolean).map(Number)
    applySgrCodes(codes, state, palette)
    lastIndex = matchIndex + match[0].length
  }
  pushTextSpan(spans, raw.slice(lastIndex), state)
  return spans
}

export function stripAnsiSequences(raw: string): string {
  return raw.replaceAll(ANSI_SGR_PATTERN, '')
}

export function AnsiTerminal(properties: Readonly<{
  content: string
  emptyText: string
  theme?: TerminalThemeId
}>): ReactElement {
  const { content, emptyText, theme = 'warm-dark' } = properties
  const preReference = useRef<HTMLPreElement | null>(null)
  const spans = useMemo(() => parseAnsiSpans(content, theme), [content, theme])

  useEffect(() => {
    const element = preReference.current
    if (element) {
      element.scrollTop = element.scrollHeight
    }
  }, [content])

  return (
    <pre ref={preReference} className={`ansi-terminal theme-${theme}`}>
      {spans.length === 0
        ? <span style={{ opacity: 0.6 }}>{emptyText}</span>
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
