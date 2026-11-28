import {
  apiFetch,
  escapeHtml,
  requireElement,
  state,
  ticketDriver,
  ticketOrigin,
  ticketSummary,
} from './api.js'
import { t } from './i18n.js'

/**
 * @typedef {import('./api.js').Ticket} Ticket
 * @typedef {{ at: string, source: string, textPreview: string, decision?: { at: string, kind: string } }} TicketTraceEntry
 * @typedef {{ ticket: Ticket, traces?: TicketTraceEntry[], terminal?: string, diff?: string }} TicketDetailResponse
 */

/**
 * @param {string} ticketId
 */
export async function openTicketModal(ticketId) {
  state.modalTicketId = ticketId
  requireElement('#ticket-modal').classList.add('open')
  /**
   * @type {TicketDetailResponse}
   */
  const detail = await apiFetch(`/api/tickets/${encodeURIComponent(ticketId)}`)
  const { ticket, traces, terminal, diff } = detail
  const goal = state.overview.goals.find(g => g.id === ticket.goalId)
  const goalSuffix = goal ? ` · Goal: ${goal.slug}` : ''
  requireElement('#modal-sub').textContent = `${ticket.id} · ${ticketOrigin(ticket)} · ${ticketDriver(ticket)}${goalSuffix}`
  requireElement('#modal-title').textContent = ticket.title

  const traceRows = (traces ?? []).flatMap((entry) => {
    const items = [`• [${entry.at}] trigger ${entry.source}: ${entry.textPreview}`]
    if (entry.decision) {
      items.push(`• [${entry.decision.at}] decision: ${entry.decision.kind}`)
    }
    return items
  })
  const traceHtml = traceRows.length > 0
    ? traceRows.map(r => `<div style="padding:3px 0">${escapeHtml(r)}</div>`).join('')
    : `<div class="empty-note" style="padding:0">${escapeHtml(t('modal.noTrace'))}</div>`

  requireElement('#modal-body').innerHTML = `
    <div class="layer">
      <div class="layer-title">${escapeHtml(t('modal.progress'))}</div>
      <div style="margin-bottom:10px">${escapeHtml(ticketSummary(ticket))}</div>
      <form style="display:flex;gap:8px" data-followup-ticket="${escapeHtml(ticket.id)}">
        <input class="input" name="text" placeholder="${escapeHtml(t('modal.followupPlaceholder'))}" />
        <button class="btn btn-terra btn-sm" type="submit">${escapeHtml(t('modal.send'))}</button>
      </form>
    </div>
    <div class="layer">
      <div class="layer-title">${escapeHtml(t('modal.trace'))}</div>
      ${traceHtml}
    </div>
    <details class="layer">
      <summary>${escapeHtml(t('modal.tech'))}</summary>
      <pre>${escapeHtml(terminal ?? t('modal.noTerm'))}</pre>
      <pre>${escapeHtml(diff ?? t('modal.noDiff'))}</pre>
    </details>`
}

export function closeTicketModal() {
  state.modalTicketId = null
  requireElement('#ticket-modal').classList.remove('open')
}
