import type { TraceEntry, TraceOutboxItem, TraceReport, TraceTicketSummary } from '../store/index.ts'
import process from 'node:process'
import { queryTrace } from '../store/index.ts'

export {
  queryTrace,
  type TraceEffectItem,
  type TraceEntry,
  type TraceLatency,
  type TraceOutboxItem,
  type TraceReport,
  type TraceTicketSummary,
} from '../store/index.ts'

export interface TraceOptions {
  famlrHome: string
  id?: string
  limit?: number
  json?: boolean
}

function diffMs(startIso: string | undefined, endIso: string | undefined): number | undefined {
  if (startIso === undefined || endIso === undefined) {
    return undefined
  }
  const start = Date.parse(startIso)
  const end = Date.parse(endIso)
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return undefined
  }
  return end - start
}

function formatDecisionLine(entry: TraceEntry): string | undefined {
  if (entry.decision) {
    const decMs = entry.latency.triggerToDecisionMs === undefined ? '' : ` +${entry.latency.triggerToDecisionMs}ms`
    return `  Eval: ${entry.evalId ?? 'none'} -> Decision: ${entry.decision.kind} (${entry.decision.at}${decMs})`
  }
  if (entry.evalId !== undefined) {
    return `  Eval: ${entry.evalId} (pending)`
  }
  return undefined
}

function formatOutboxLine(item: TraceOutboxItem): string {
  const deliveryMs = diffMs(item.createdAt, item.updatedAt)
  const timing = deliveryMs !== undefined && item.status === 'sent' ? ` (+${deliveryMs}ms)` : ''
  return `  Outbox: ${item.id} [${item.kind}/${item.status}] ${item.createdAt} -> ${item.updatedAt}${timing}`
}

function formatTicketLine(ticket: TraceTicketSummary): string {
  const driverPart = ticket.driver === undefined ? '' : ` driver=${ticket.driver}`
  const modelPart = ticket.model === undefined ? '' : ` model=${ticket.model}`
  return `  Ticket: ${ticket.id} [${ticket.status}]${driverPart}${modelPart} ${ticket.slug} — ${ticket.summary}`
}

function formatTraceEntry(entry: TraceEntry): string {
  const messagePart = entry.trigger.messageId === undefined ? '' : ` msg=${entry.trigger.messageId}`
  const lines: string[] = [
    `Trigger ${entry.trigger.id} (${entry.trigger.source}, ${entry.trigger.at}, human=${String(entry.trigger.human)}${messagePart})`,
  ]

  const decisionLine = formatDecisionLine(entry)
  if (decisionLine !== undefined) {
    lines.push(decisionLine)
  }
  for (const ticket of entry.tickets) {
    lines.push(formatTicketLine(ticket))
  }
  for (const item of entry.outbox) {
    lines.push(formatOutboxLine(item))
  }
  for (const effect of entry.effects) {
    lines.push(`  Effect: #${effect.id} ${effect.kind} [${effect.state}] key=${effect.key} ${effect.createdAt}`)
  }
  for (const notice of entry.mainNotices) {
    lines.push(`  Notice: #${notice.id} main.notice [${notice.state}] ${notice.createdAt}`)
  }

  return lines.join('\n')
}

/**
 * Formats a TraceReport for human-readable terminal output.
 */
export function formatTraceReport(report: TraceReport): string {
  if (!report.exists) {
    return `No state database found at ${report.dbPath}; run \`famlr init\` or start the daemon first.`
  }
  if (report.traces.length === 0) {
    return 'No matching triggers found.'
  }
  return report.traces.map(entry => formatTraceEntry(entry)).join('\n\n')
}

/**
 * Executes `famlr trace` and writes formatted or JSON output to stdout.
 */
export function runTraceCommand(options: TraceOptions): number {
  const report = queryTrace(options)
  if (options.json === true) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    return 0
  }
  process.stdout.write(`${formatTraceReport(report)}\n`)
  return 0
}
