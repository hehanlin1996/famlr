import type { DriverKind } from '../drivers/index.ts'
import { DriverKindValue } from '../../shared/constants.ts'

export const MAX_INTERACTIVE_GATES = 4

const TRUST_GATE_PHRASES = [
  'trust this folder',
  'trust the files in this folder',
  'trust the contents of this project',
  'trust the contents of this directory',
  'trust the contents of this folder',
  'trust directory contents',
  'trust this project',
  'trust workspace',
  'quick safety check',
  'workspace safety check',
  'bypass permissions mode',
  'approve project configuration',
]
const ALLOW_FOLDER_PATTERN = /allow [^\n]{1,40} to work in this folder/i
const UPDATE_AVAILABLE_PATTERN = /update available!/i
const SKIP_OPTION_PATTERN = /\b(?:skip|later|not now|ignore)\b/i
const ACTIVE_CURSOR_LINE_PATTERN = /^\s*(?:[❯›>●◉*]|\[[x*]\])\s*\S/i
const BULLET_OR_NUMBERED_LINE_PATTERN = /^\s*(?:[○◯]\s+|\[\s\]\s+|\d+[.)]\s+)/
const WORD_OPTION_LINE_PATTERN = /^\s*(?:yes|no|trust|don't|skip|update now|back to|quit|cancel|approve|allow)\b/i
const OPTION_PREFIX_STRIP_PATTERN = /^\s*(?:[❯›>●○◯◉*]|\[[\sx*]\])?\s*(?:\d+[.)]\s*)?/i
const ACCEPT_LABEL_PATTERN = /\b(?:yes|trust|accept|approve|allow|continue|proceed)\b/i
const REJECT_LABEL_PATTERN = /\b(?:don't|do not|never|no|reject|deny|exit|quit|back to)\b/i
const CURSOR_GLYPH_STRIP_PATTERN = /[❯›●○◯◉*]/g

export function isUpdateAvailableGate(rawText: string): boolean {
  return UPDATE_AVAILABLE_PATTERN.test(rawText) && SKIP_OPTION_PATTERN.test(rawText)
}

/**
 * Detects interactive first-run workspace trust, permission confirmation, or update prompts
 * across all built-in CLI agent drivers (`claude`, `codex`, `agy`, `traex`, `pi`, `dsh`).
 */
export function isInteractiveStartupGate(rawText: string): boolean {
  const normalized = rawText.replaceAll(/\s+/g, ' ')
  const lower = normalized.toLowerCase()
  return (
    TRUST_GATE_PHRASES.some(phrase => lower.includes(phrase))
    || ALLOW_FOLDER_PATTERN.test(normalized)
    || isUpdateAvailableGate(normalized)
  )
}

/**
 * Produces a cursor-insensitive deduplication key for an active gate screen, or `undefined`
 * when the text is not a recognized startup gate.
 */
export function extractStartupGateKey(rawText: string): string | undefined {
  if (!isInteractiveStartupGate(rawText)) {
    return undefined
  }
  return rawText
    .replaceAll(CURSOR_GLYPH_STRIP_PATTERN, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
}

function isCandidateOptionLine(line: string): boolean {
  return (
    ACTIVE_CURSOR_LINE_PATTERN.test(line)
    || BULLET_OR_NUMBERED_LINE_PATTERN.test(line)
    || WORD_OPTION_LINE_PATTERN.test(line)
  )
}

function stripOptionPrefix(line: string): string {
  return line.replace(OPTION_PREFIX_STRIP_PATTERN, '').trim()
}

function isTargetOption(label: string, isUpdateGate: boolean): boolean {
  if (isUpdateGate) {
    return SKIP_OPTION_PATTERN.test(label)
  }
  return ACCEPT_LABEL_PATTERN.test(label) && !REJECT_LABEL_PATTERN.test(label)
}

function buildDeltaKeyGroups(delta: number): string[][] {
  if (delta === 0) {
    return [['Enter']]
  }
  const direction = delta > 0 ? 'Down' : 'Up'
  const steps = Math.abs(delta)
  return [...Array.from({ length: steps }, () => [direction]), ['Enter']]
}

/**
 * Computes the exact key sequence (`Up`/`Down` + `Enter`) needed to accept a trust/permission
 * gate (or skip a startup update prompt) based on the rendered cursor row.
 */
export function resolveStartupGateKeys(rawText: string, kind: DriverKind): string[][] {
  const isUpdateGate = isUpdateAvailableGate(rawText)
  const optionLines = rawText.split(/\r?\n/).filter(line => isCandidateOptionLine(line))
  const currentIndex = optionLines.findIndex(line => ACTIVE_CURSOR_LINE_PATTERN.test(line))

  if (currentIndex !== -1 && optionLines.length >= 2) {
    const targetIndex = optionLines.findIndex(line => isTargetOption(stripOptionPrefix(line), isUpdateGate))
    if (targetIndex !== -1) {
      return buildDeltaKeyGroups(targetIndex - currentIndex)
    }
  }

  return isUpdateGate || kind === DriverKindValue.Claude
    ? [['Down'], ['Enter']]
    : [['Enter']]
}
