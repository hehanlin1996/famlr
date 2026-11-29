export type MarkdownInline
  = | { type: 'text', text: string }
    | { type: 'code', text: string }
    | { type: 'strong', children: MarkdownInline[] }
    | { type: 'em', children: MarkdownInline[] }
    | { type: 'del', children: MarkdownInline[] }
    | { type: 'link', label: MarkdownInline[], url: string }

export type MarkdownBlock
  = | { type: 'heading', level: 1 | 2 | 3 | 4 | 5 | 6, inlines: MarkdownInline[] }
    | { type: 'code', language: string, code: string }
    | { type: 'blockquote', blocks: MarkdownBlock[] }
    | { type: 'list', ordered: boolean, items: MarkdownInline[][] }
    | { type: 'table', headers: MarkdownInline[][], rows: MarkdownInline[][][] }
    | { type: 'hr' }
    | { type: 'paragraph', lines: MarkdownInline[][] }

const ALLOWED_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])
const FENCE_PREFIX = '```'
const DOUBLE_STAR = '**'
const DOUBLE_UNDER = '__'
const DOUBLE_TILDE = '~~'

export function isSafeUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (trimmed === '') {
    return false
  }
  try {
    const parsed = new URL(trimmed)
    return ALLOWED_URL_PROTOCOLS.has(parsed.protocol.toLowerCase())
  }
  catch {
    return false
  }
}

function pushPlainText(nodes: MarkdownInline[], text: string): void {
  if (text === '') {
    return
  }
  const previous = nodes.at(-1)
  if (previous?.type === 'text') {
    previous.text += text
    return
  }
  nodes.push({ type: 'text', text })
}

function tryParseInlineCode(input: string, index: number): { node: MarkdownInline, nextIndex: number } | null {
  if (input[index] !== '`') {
    return null
  }
  const closing = input.indexOf('`', index + 1)
  if (closing === -1) {
    return null
  }
  return {
    node: { type: 'code', text: input.slice(index + 1, closing) },
    nextIndex: closing + 1,
  }
}

function findClosingParen(input: string, startIndex: number): number {
  let depth = 1
  let index = startIndex
  while (index < input.length) {
    const ch = input[index]
    if (ch === '(') {
      depth += 1
    }
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) {
        return index
      }
    }
    index += 1
  }
  return -1
}

function tryParseLink(input: string, index: number): { node: MarkdownInline, nextIndex: number } | null {
  if (input[index] !== '[') {
    return null
  }
  const labelEnd = input.indexOf(']', index + 1)
  if (labelEnd === -1 || input[labelEnd + 1] !== '(') {
    return null
  }
  const urlEnd = findClosingParen(input, labelEnd + 2)
  if (urlEnd === -1) {
    return null
  }
  const rawLabel = input.slice(index + 1, labelEnd)
  const rawUrl = input.slice(labelEnd + 2, urlEnd).trim()
  if (!isSafeUrl(rawUrl)) {
    return {
      node: { type: 'text', text: rawLabel },
      nextIndex: urlEnd + 1,
    }
  }
  return {
    node: { type: 'link', label: parseInlineMarkdown(rawLabel), url: rawUrl },
    nextIndex: urlEnd + 1,
  }
}

function tryParseDelimited(
  input: string,
  index: number,
  spec: { marker: string, kind: 'strong' | 'em' | 'del' },
): { node: MarkdownInline, nextIndex: number } | null {
  const { marker, kind } = spec
  if (!input.startsWith(marker, index)) {
    return null
  }
  const contentStart = index + marker.length
  const closing = input.indexOf(marker, contentStart)
  if (closing <= contentStart) {
    return null
  }
  const inner = input.slice(contentStart, closing)
  return {
    node: { type: kind, children: parseInlineMarkdown(inner) },
    nextIndex: closing + marker.length,
  }
}

function tryParseSingleMarker(input: string, index: number): { node: MarkdownInline, nextIndex: number } | null {
  const ch = input[index]
  if (ch !== '*' && ch !== '_') {
    return null
  }
  if (input[index + 1] === ch) {
    return null
  }
  const closing = input.indexOf(ch, index + 1)
  if (closing <= index + 1) {
    return null
  }
  return {
    node: { type: 'em', children: parseInlineMarkdown(input.slice(index + 1, closing)) },
    nextIndex: closing + 1,
  }
}

function matchInlineToken(input: string, index: number): { node: MarkdownInline, nextIndex: number } | null {
  return (
    tryParseInlineCode(input, index)
    ?? tryParseLink(input, index)
    ?? tryParseDelimited(input, index, { marker: DOUBLE_STAR, kind: 'strong' })
    ?? tryParseDelimited(input, index, { marker: DOUBLE_UNDER, kind: 'strong' })
    ?? tryParseDelimited(input, index, { marker: DOUBLE_TILDE, kind: 'del' })
    ?? tryParseSingleMarker(input, index)
  )
}

export function parseInlineMarkdown(text: string): MarkdownInline[] {
  const nodes: MarkdownInline[] = []
  let index = 0
  while (index < text.length) {
    const matched = matchInlineToken(text, index)
    if (matched) {
      if (matched.node.type === 'text') {
        pushPlainText(nodes, matched.node.text)
      }
      else {
        nodes.push(matched.node)
      }
      index = matched.nextIndex
    }
    else {
      pushPlainText(nodes, text[index] ?? '')
      index += 1
    }
  }
  return nodes
}

function isHorizontalRule(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed.length < 3) {
    return false
  }
  const first = trimmed[0]
  if (first !== '-' && first !== '*' && first !== '_') {
    return false
  }
  for (const ch of trimmed) {
    if (ch !== first && ch !== ' ') {
      return false
    }
  }
  return trimmed.replaceAll(' ', '').length >= 3
}

function parseHeadingLine(line: string): { level: 1 | 2 | 3 | 4 | 5 | 6, text: string } | null {
  let hashes = 0
  while (hashes < line.length && line[hashes] === '#' && hashes < 7) {
    hashes += 1
  }
  if (hashes < 1 || hashes > 6 || line[hashes] !== ' ') {
    return null
  }
  const level = hashes as 1 | 2 | 3 | 4 | 5 | 6
  return { level, text: line.slice(hashes + 1).trim() }
}

function extractUnorderedListItem(line: string): string | null {
  const trimmed = line.trimStart()
  if (trimmed.startsWith('- ') || trimmed.startsWith('* ') || trimmed.startsWith('+ ')) {
    return trimmed.slice(2)
  }
  return null
}

function extractOrderedListItem(line: string): string | null {
  const trimmed = line.trimStart()
  let digits = 0
  while (digits < trimmed.length && trimmed[digits] >= '0' && trimmed[digits] <= '9') {
    digits += 1
  }
  if (digits > 0 && trimmed[digits] === '.' && trimmed[digits + 1] === ' ') {
    return trimmed.slice(digits + 2)
  }
  return null
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) {
    trimmed = trimmed.slice(1)
  }
  if (trimmed.endsWith('|')) {
    trimmed = trimmed.slice(0, -1)
  }
  return trimmed.split('|').map(cell => cell.trim())
}

function isTableDelimiterRow(line: string): boolean {
  if (!line.includes('|')) {
    return false
  }
  const cells = splitTableCells(line)
  if (cells.length === 0) {
    return false
  }
  return cells.every(cell => /^:?-{3,}:?$/.test(cell))
}

function parseFencedCodeBlock(lines: string[], startIndex: number): { block: MarkdownBlock, nextIndex: number } {
  const opener = lines[startIndex]?.trimStart() ?? ''
  const language = opener.slice(FENCE_PREFIX.length).trim()
  const codeLines: string[] = []
  let index = startIndex + 1
  while (index < lines.length) {
    const current = lines[index] ?? ''
    if (current.trimStart().startsWith(FENCE_PREFIX)) {
      return {
        block: { type: 'code', language, code: codeLines.join('\n') },
        nextIndex: index + 1,
      }
    }
    codeLines.push(current)
    index += 1
  }
  return {
    block: { type: 'code', language, code: codeLines.join('\n') },
    nextIndex: index,
  }
}

function parseBlockquote(lines: string[], startIndex: number): { block: MarkdownBlock, nextIndex: number } {
  const innerLines: string[] = []
  let index = startIndex
  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (!line.trimStart().startsWith('>')) {
      break
    }
    const stripped = line.trimStart().slice(1)
    innerLines.push(stripped.startsWith(' ') ? stripped.slice(1) : stripped)
    index += 1
  }
  return {
    block: { type: 'blockquote', blocks: parseMarkdownLines(innerLines) },
    nextIndex: index,
  }
}

function parseListBlock(lines: string[], startIndex: number, isOrdered: boolean): { block: MarkdownBlock, nextIndex: number } {
  const items: MarkdownInline[][] = []
  let index = startIndex
  while (index < lines.length) {
    const line = lines[index] ?? ''
    const itemText = isOrdered ? extractOrderedListItem(line) : extractUnorderedListItem(line)
    if (itemText === null) {
      break
    }
    items.push(parseInlineMarkdown(itemText))
    index += 1
  }
  return {
    block: { type: 'list', ordered: isOrdered, items },
    nextIndex: index,
  }
}

function parseTableBlock(lines: string[], startIndex: number): { block: MarkdownBlock, nextIndex: number } {
  const headerCells = splitTableCells(lines[startIndex] ?? '')
  const headers = headerCells.map(cell => parseInlineMarkdown(cell))
  const rows: MarkdownInline[][][] = []
  let index = startIndex + 2
  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (line.trim() === '' || !line.includes('|')) {
      break
    }
    const rowCells = splitTableCells(line)
    rows.push(rowCells.map(cell => parseInlineMarkdown(cell)))
    index += 1
  }
  return {
    block: { type: 'table', headers, rows },
    nextIndex: index,
  }
}

function isTableStart(lines: string[], index: number): boolean {
  const line = lines[index] ?? ''
  const nextLine = lines[index + 1] ?? ''
  return line.includes('|') && nextLine !== '' && isTableDelimiterRow(nextLine)
}

function isListLine(line: string): boolean {
  return extractUnorderedListItem(line) !== null || extractOrderedListItem(line) !== null
}

function isBlockBoundary(lines: string[], index: number): boolean {
  const line = lines[index] ?? ''
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith(FENCE_PREFIX) || trimmed.startsWith('>')) {
    return true
  }
  if (parseHeadingLine(line) !== null || isHorizontalRule(line) || isListLine(line)) {
    return true
  }
  return isTableStart(lines, index)
}

function parseParagraph(lines: string[], startIndex: number): { block: MarkdownBlock, nextIndex: number } {
  const paragraphLines: MarkdownInline[][] = []
  let index = startIndex
  while (index < lines.length) {
    if (index > startIndex && isBlockBoundary(lines, index)) {
      break
    }
    paragraphLines.push(parseInlineMarkdown(lines[index] ?? ''))
    index += 1
  }
  return {
    block: { type: 'paragraph', lines: paragraphLines },
    nextIndex: index,
  }
}

function parseBlockAt(lines: string[], index: number): { block: MarkdownBlock, nextIndex: number } {
  const line = lines[index] ?? ''
  if (line.trimStart().startsWith(FENCE_PREFIX)) {
    return parseFencedCodeBlock(lines, index)
  }
  const heading = parseHeadingLine(line)
  if (heading !== null) {
    return {
      block: { type: 'heading', level: heading.level, inlines: parseInlineMarkdown(heading.text) },
      nextIndex: index + 1,
    }
  }
  if (isHorizontalRule(line)) {
    return { block: { type: 'hr' }, nextIndex: index + 1 }
  }
  if (line.trimStart().startsWith('>')) {
    return parseBlockquote(lines, index)
  }
  if (isTableStart(lines, index)) {
    return parseTableBlock(lines, index)
  }
  if (extractUnorderedListItem(line) !== null) {
    return parseListBlock(lines, index, false)
  }
  if (extractOrderedListItem(line) !== null) {
    return parseListBlock(lines, index, true)
  }
  return parseParagraph(lines, index)
}

function parseMarkdownLines(lines: string[]): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = []
  let index = 0
  while (index < lines.length) {
    if ((lines[index] ?? '').trim() === '') {
      index += 1
    }
    else {
      const parsed = parseBlockAt(lines, index)
      blocks.push(parsed.block)
      index = parsed.nextIndex
    }
  }
  return blocks
}

function isInsideUnclosedFence(lines: string[]): boolean {
  let isOpen = false
  for (const line of lines) {
    if (line.trimStart().startsWith(FENCE_PREFIX)) {
      isOpen = !isOpen
    }
  }
  return isOpen
}

function closeTrailingPartialLink(line: string): string {
  const openBracket = line.lastIndexOf('[')
  if (openBracket === -1) {
    return line
  }
  const closeBracket = line.indexOf('](', openBracket)
  if (closeBracket === -1) {
    return line
  }
  const closeParen = line.indexOf(')', closeBracket + 2)
  if (closeParen !== -1) {
    return line
  }
  const label = line.slice(openBracket + 1, closeBracket)
  return `${line.slice(0, openBracket)}${label}`
}

function closeUnclosedMarker(line: string, marker: string): string {
  const parts = line.split(marker)
  if (parts.length % 2 === 1) {
    return line
  }
  const tail = parts.at(-1) ?? ''
  return tail.trim() === '' ? line : `${line}${marker}`
}

export function prepareStreamingMarkdown(source: string): string {
  const lines = source.split('\n')
  if (isInsideUnclosedFence(lines)) {
    return source
  }
  const lastIndex = lines.length - 1
  let lastLine = closeTrailingPartialLink(lines[lastIndex] ?? '')
  lastLine = closeUnclosedMarker(lastLine, '`')
  lastLine = closeUnclosedMarker(lastLine, DOUBLE_STAR)
  lastLine = closeUnclosedMarker(lastLine, DOUBLE_TILDE)
  lines[lastIndex] = lastLine
  return lines.join('\n')
}

export function nextStreamLength(current: number, target: number): number {
  if (current >= target) {
    return target
  }
  const step = Math.max(4, Math.ceil((target - current) / 10))
  return Math.min(target, current + step)
}

export function parseMarkdown(source: string, options?: { streaming?: boolean }): MarkdownBlock[] {
  const normalized = source.replaceAll('\r\n', '\n')
  if (normalized.trim() === '') {
    return []
  }
  const prepared = options?.streaming === true ? prepareStreamingMarkdown(normalized) : normalized
  return parseMarkdownLines(prepared.split('\n'))
}
