/**
 * @typedef {{ source?: string, thread?: { id?: string } }} TicketChannel
 * @typedef {{ state?: string, summary?: string }} TicketReport
 * @typedef {{ driver?: string, report?: TicketReport }} TicketAssignment
 * @typedef {{ kind?: string, text?: string }} TicketInput
 * @typedef {{
 *   id: string,
 *   title: string,
 *   scope?: string,
 *   goalId?: string,
 *   channels?: TicketChannel[],
 *   mandate?: { source?: string },
 *   assignments?: TicketAssignment[],
 *   inputs?: TicketInput[],
 *   attention?: { question?: string, answeredAt?: string },
 *   delivery?: unknown,
 *   ended?: { reason?: string },
 * }} Ticket
 * @typedef {{
 *   id: string,
 *   title: string,
 *   slug: string,
 *   status: string,
 *   wikiPath: string,
 *   consecutiveFailures: number,
 * }} Goal
 * @typedef {{
 *   maxWorkers?: number,
 *   defaultExecutorDriver?: string,
 *   acceptMode?: string,
 *   paused?: boolean,
 * }} PolicyValue
 * @typedef {{ revision: number, value?: PolicyValue }} PolicyRecord
 * @typedef {{
 *   id: string,
 *   kind: string,
 *   enabled: boolean,
 *   schedule?: string,
 *   config?: { goalId?: string },
 * }} SourceRecord
 * @typedef {{ slots?: { active?: number, used?: number, max?: number, limit?: number } }} DaemonStatus
 * @typedef {{
 *   daemonStatus: DaemonStatus | null,
 *   policy: PolicyRecord | null,
 *   versions: { policy: Array<{ revision: number }>, sources: unknown[] },
 *   sources: SourceRecord[],
 *   tickets: Ticket[],
 *   goals: Goal[],
 *   inboxCount: number,
 * }} OverviewSnapshot
 * @typedef {{ role: 'user' | 'assistant', text: string }} ChatMessage
 * @typedef {{
 *   view: string,
 *   srcFilter: string,
 *   goalFilter: string,
 *   layout: string,
 *   goalStatusFilter: string,
 *   showNewGoalForm: boolean,
 *   selectedInboxKey: string | null,
 *   selectedGoalId: string | null,
 *   activeWikiPath: string | null,
 *   wikiFiles: string[],
 *   logTarget: string,
 *   modalTicketId: string | null,
 *   chatMessages: ChatMessage[],
 *   overview: OverviewSnapshot,
 * }} AppState
 */

/**
 * @type {Record<string, string>}
 */
export const SRC_COLORS = { feishu: 'var(--cyan)', cron: 'var(--purple)', local: 'var(--terra)' }

/**
 * @type {AppState}
 */
export const state = {
  view: 'board',
  srcFilter: 'all',
  goalFilter: 'all',
  layout: 'kanban',
  goalStatusFilter: 'all',
  showNewGoalForm: false,
  selectedInboxKey: null,
  selectedGoalId: null,
  activeWikiPath: null,
  wikiFiles: [],
  logTarget: 'daemon',
  modalTicketId: null,
  chatMessages: [],
  overview: {
    daemonStatus: null,
    policy: null,
    versions: { policy: [], sources: [] },
    sources: [],
    tickets: [],
    goals: [],
    inboxCount: 0,
  },
}

/**
 * @param {string} selector
 * @returns {HTMLElement | null} Matching element or null
 */
export function qs(selector) {
  return document.querySelector(selector)
}

/**
 * @param {string} selector
 * @returns {HTMLElement} Matching element
 */
export function requireElement(selector) {
  const element = document.querySelector(selector)
  if (!(element instanceof HTMLElement)) {
    throw new TypeError(`Missing element: ${selector}`)
  }
  return element
}

/**
 * @param {unknown} value
 * @returns {string} HTML-escaped string
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
}

/**
 * @param {string} message
 */
export function showToast(message) {
  const element = requireElement('#toast')
  element.textContent = message
  element.classList.add('show')
  setTimeout(() => element.classList.remove('show'), 2500)
}

/**
 * @template [T=Record<string, unknown>]
 * @param {string} url
 * @param {RequestInit} [options]
 * @returns {Promise<T>} Parsed JSON response
 */
export async function apiFetch(url, options = {}) {
  const response = await fetch(url, {
    headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
    ...options,
  })
  /**
   * @type {{ error?: { message?: string } }}
   */
  let payload = {}
  try {
    payload = await response.json()
  }
  catch {
    payload = {}
  }
  if (!response.ok) {
    throw new Error(payload?.error?.message ?? `HTTP ${response.status}`)
  }
  return /** @type {T} */ (payload)
}

/**
 * @param {Ticket} ticket
 * @returns {TicketAssignment | undefined} Latest assignment
 */
export function latestAssignment(ticket) {
  return Array.isArray(ticket.assignments) && ticket.assignments.length > 0
    ? ticket.assignments.at(-1)
    : undefined
}

/**
 * @param {Ticket} ticket
 * @param {string | undefined} reportState
 * @returns {boolean} Whether ticket needs attention
 */
export function isAttentionTicket(ticket, reportState) {
  const hasOpenAttention = ticket.attention !== undefined && !ticket.attention.answeredAt
  const isActionableReport = ['attention', 'blocked', 'failed'].includes(reportState ?? '')
  return hasOpenAttention || ticket.delivery !== undefined || isActionableReport
}

/**
 * @param {Ticket} ticket
 * @returns {'active' | 'attention' | 'waiting' | 'done'} Board column name
 */
export function ticketColumn(ticket) {
  if (ticket.ended !== undefined) {
    return 'done'
  }
  const reportState = latestAssignment(ticket)?.report?.state
  if (isAttentionTicket(ticket, reportState)) {
    return 'attention'
  }
  if (reportState === 'waiting' || reportState === 'ready') {
    return 'waiting'
  }
  return 'active'
}

/**
 * @param {Ticket} ticket
 * @returns {string} Source identifier
 */
export function ticketSource(ticket) {
  return ticket.channels?.[0]?.source ?? ticket.mandate?.source ?? 'local'
}

/**
 * @param {Ticket} ticket
 * @returns {string} Formatted origin label
 */
export function ticketOrigin(ticket) {
  const source = ticketSource(ticket)
  const threadId = ticket.channels?.[0]?.thread?.id ?? ''
  return threadId ? `${source} · ${threadId}` : source
}

/**
 * @param {Ticket} ticket
 * @returns {string} Summary text
 */
export function ticketSummary(ticket) {
  if (ticket.attention?.question && !ticket.attention.answeredAt) {
    return ticket.attention.question
  }
  const report = latestAssignment(ticket)?.report
  if (report?.summary) {
    return report.summary
  }
  if (ticket.ended) {
    return ticket.ended.reason ?? ''
  }
  return ticket.scope || ticket.id
}

/**
 * @param {Ticket} ticket
 * @returns {string} Driver name
 */
export function ticketDriver(ticket) {
  return latestAssignment(ticket)?.driver ?? state.overview.policy?.value?.defaultExecutorDriver ?? 'claude'
}
