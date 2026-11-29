import type { TranslateFunction } from './i18n.ts'
import type { Goal, Ticket } from './types.ts'
import { BuiltinSourceId } from '../../src/shared/constants.ts'
import { latestAssignment, ticketColumn } from './types.ts'

const PROTOCOL_LINE_PATTERN = /^\[(?:FAMLR WORKER INPUTS|Context Metadata)\].*$/gim
const PROTOCOL_FIELD_PATTERN = /\b(?:ticketId|assignmentId|inputIds|chatId|messageId|parentId|rootId|feishuThreadId|Target repo|Reference)\s*:\s*[^\n]*/gi
const INTERNAL_ID_PATTERN = /\b(?:ticket|tkt|asgn|asg|trg|goal|input|eval|outbox)_[\w-]+\b/g
const FEISHU_ID_PATTERN = /\b(?:oc|ou|om|omt)_[a-zA-Z0-9]{8,}\b/g
const UUID_THREAD_PATTERN = /\b(?:local|goal)-[0-9a-f]{8}-[0-9a-f-]{12,}\b/g
const SOURCE_THREAD_ID_PATTERN = /\b(?:cron|feishu|local|telemetry)_[\w-]+\b/g
const HOST_PATH_PATTERN = /\/(?:data00|home|tmp|Users|var)\/[^\s)]+/g
const MARKDOWN_NOISE_PATTERN = /[*#`]+/g
const WHITESPACE_PATTERN = /\s+/g

const SOURCE_LABEL_KEYS: Readonly<Record<string, 'source.feishu' | 'source.cron' | 'source.local' | 'source.telemetry'>> = {
  [BuiltinSourceId.Feishu]: 'source.feishu',
  [BuiltinSourceId.Cron]: 'source.cron',
  [BuiltinSourceId.Local]: 'source.local',
  [BuiltinSourceId.Telemetry]: 'source.telemetry',
}

export function truncateText(text: string, maxLength: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxLength) {
    return trimmed
  }
  return `${trimmed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

export function sanitizeUserText(raw: string): string {
  return raw
    .replaceAll(PROTOCOL_LINE_PATTERN, ' ')
    .replaceAll(PROTOCOL_FIELD_PATTERN, ' ')
    .replaceAll(INTERNAL_ID_PATTERN, ' ')
    .replaceAll(FEISHU_ID_PATTERN, ' ')
    .replaceAll(UUID_THREAD_PATTERN, ' ')
    .replaceAll(SOURCE_THREAD_ID_PATTERN, ' ')
    .replaceAll(HOST_PATH_PATTERN, ' ')
    .replaceAll(MARKDOWN_NOISE_PATTERN, '')
    .replaceAll(WHITESPACE_PATTERN, ' ')
    .trim()
}

export function formatSourceLabel(source: string, t: TranslateFunction): string {
  const key = SOURCE_LABEL_KEYS[source]
  return key ? t(key) : source
}

export function formatCardTitle(raw: string, fallback: string, maxLength = 56): string {
  const cleaned = sanitizeUserText(raw)
  return truncateText(cleaned === '' ? fallback : cleaned, maxLength)
}

function openAttentionQuestion(ticket: Ticket): string | undefined {
  if (ticket.attention?.answeredAt !== undefined) {
    return undefined
  }
  return ticket.attention?.question
}

export function formatCardSummary(ticket: Ticket, t: TranslateFunction, maxLength = 96): string {
  const candidates = [
    openAttentionQuestion(ticket),
    latestAssignment(ticket)?.report?.summary,
    ticket.ended?.reason,
    ticket.scope,
  ]
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === '') {
      continue
    }
    const cleaned = sanitizeUserText(candidate)
    if (cleaned !== '') {
      return truncateText(cleaned, maxLength)
    }
  }
  return t(`board.statusFallback.${ticketColumn(ticket)}`)
}

export function formatGoalInboxSummary(goal: Goal, t: TranslateFunction): string {
  return t('goals.failures', { count: goal.consecutiveFailures })
}

export function formatInboxStepText(raw: string | undefined, maxLength = 90): string {
  const cleaned = sanitizeUserText(raw ?? '')
  return cleaned === '' ? '' : truncateText(cleaned, maxLength)
}
