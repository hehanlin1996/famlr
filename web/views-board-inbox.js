import {
  escapeHtml,
  requireElement,
  SRC_COLORS,
  state,
  ticketColumn,
  ticketDriver,
  ticketOrigin,
  ticketSource,
  ticketSummary,
} from './api.js'
import { t } from './i18n.js'

/**
 * @typedef {import('./api.js').Ticket} Ticket
 * @typedef {import('./api.js').Goal} Goal
 * @typedef {{ key: string, kind: 'ticket', item: Ticket } | { key: string, kind: 'goal', item: Goal }} InboxEntry
 */

function renderGoalFilterOptions() {
  const select = requireElement('#goal-filter')
  if (!(select instanceof HTMLSelectElement)) {
    return
  }
  const previous = state.goalFilter
  const options = [
    `<option value="all">${escapeHtml(t('board.allGoals'))}</option>`,
    ...state.overview.goals.map(g => `<option value="${escapeHtml(g.id)}">Goal: ${escapeHtml(g.slug || g.title)}</option>`),
    `<option value="none">${escapeHtml(t('board.noGoal'))}</option>`,
  ]
  select.innerHTML = options.join('')
  const isKnownGoal = state.overview.goals.some(g => g.id === previous)
  select.value = previous === 'none' || isKnownGoal ? previous : 'all'
  state.goalFilter = select.value
}

/**
 * @param {Ticket} ticket
 * @returns {string} Rendered board card HTML
 */
function renderBoardCard(ticket) {
  const col = ticketColumn(ticket)
  const source = ticketSource(ticket)
  const color = SRC_COLORS[source] ?? 'var(--ink-3)'
  const goal = state.overview.goals.find(g => g.id === ticket.goalId)
  const footRight = goal ? goal.slug : ticketDriver(ticket)
  return `<div class="card ${col === 'attention' ? 'is-attn' : ''}" data-open-ticket="${escapeHtml(ticket.id)}">
    <div class="card-title">${escapeHtml(ticket.title)}</div>
    <div class="card-status">${escapeHtml(ticketSummary(ticket))}</div>
    <div class="card-foot">
      <span><span class="src-dot" style="background:${color}"></span>${escapeHtml(ticketOrigin(ticket))}</span>
      <span>${escapeHtml(footRight)}</span>
    </div>
  </div>`
}

export function renderBoard() {
  renderGoalFilterOptions()
  const filtered = state.overview.tickets.filter((ticket) => {
    const source = ticketSource(ticket)
    const isMatchSource = state.srcFilter === 'all' || source === state.srcFilter
    const isMatchGoal = state.goalFilter === 'all'
      || (state.goalFilter === 'none' ? !ticket.goalId : ticket.goalId === state.goalFilter)
    return isMatchSource && isMatchGoal
  })

  const area = requireElement('#board-area')
  if (filtered.length === 0) {
    area.innerHTML = `<div class="panel empty-note">${escapeHtml(t('board.empty'))}</div>`
    return
  }

  if (state.layout === 'list') {
    area.innerHTML = `<div class="list-box">${filtered.map((ticket) => {
      const source = ticketSource(ticket)
      const color = SRC_COLORS[source] ?? 'var(--ink-3)'
      return `<div class="list-row" data-open-ticket="${escapeHtml(ticket.id)}">
        <div style="min-width:0">
          <div class="card-title">${escapeHtml(ticket.title)}</div>
          <div class="card-status">${escapeHtml(ticketSummary(ticket))}</div>
        </div>
        <div style="font-size:12.5px;color:var(--ink-2);white-space:nowrap">
          <span class="src-dot" style="background:${color}"></span>${escapeHtml(ticketOrigin(ticket))} · ${escapeHtml(t(`board.col.${ticketColumn(ticket)}`))}
        </div>
      </div>`
    }).join('')}</div>`
    return
  }

  const cols = ['active', 'attention', 'waiting', 'done']
  area.innerHTML = `<div class="kanban">${cols.map((colKey) => {
    const items = filtered.filter(ticket => ticketColumn(ticket) === colKey)
    return `<div class="col">
      <div class="col-hdr"><span>${escapeHtml(t(`board.col.${colKey}`))}</span><span>${items.length}</span></div>
      ${items.map(ticket => renderBoardCard(ticket)).join('')}
    </div>`
  }).join('')}</div>`
}

/**
 * @returns {InboxEntry[]} Collected inbox entries
 */
function collectInboxEntries() {
  /**
   * @type {InboxEntry[]}
   */
  const ticketEntries = state.overview.tickets
    .filter(ticket => ticketColumn(ticket) === 'attention')
    .map(ticket => ({ key: `ticket:${ticket.id}`, kind: 'ticket', item: ticket }))
  /**
   * @type {InboxEntry[]}
   */
  const goalEntries = state.overview.goals
    .filter(goal => goal.status === 'paused')
    .map(goal => ({ key: `goal:${goal.id}`, kind: 'goal', item: goal }))
  return [...ticketEntries, ...goalEntries]
}

/**
 * @param {InboxEntry} entry
 */
function renderInboxDetail(entry) {
  const detail = requireElement('#inbox-detail')
  if (entry.kind === 'goal') {
    const goal = entry.item
    detail.innerHTML = `<div class="panel" style="max-width:none;margin:0">
      <div style="font-size:12px;color:var(--red);font-weight:600">${escapeHtml(t('inbox.goalTag'))} · ${escapeHtml(t('goals.failures', { count: goal.consecutiveFailures }))}</div>
      <h2 style="margin:4px 0 10px;font-family:var(--serif);font-size:20px;font-weight:500">${escapeHtml(goal.title)}</h2>
      <div class="layer" style="margin-bottom:14px">
        <div class="layer-title">Slug / Wiki</div>
        <code>${escapeHtml(goal.slug)} · ${escapeHtml(goal.wikiPath)}</code>
      </div>
      <button class="btn btn-terra btn-sm" data-goal-status="active" data-goal-id="${escapeHtml(goal.id)}" type="button">${escapeHtml(t('inbox.resumeGoal'))}</button>
    </div>`
    return
  }

  const ticket = entry.item
  const inputs = (ticket.inputs ?? []).slice(-6)
  const inputsHtml = inputs.length > 0
    ? inputs.map(inp => `<div style="padding:3px 0">• [${escapeHtml(inp.kind)}] ${escapeHtml(inp.text ?? '')}</div>`).join('')
    : `<div class="empty-note">${escapeHtml(t('modal.noTrace'))}</div>`
  detail.innerHTML = `<div class="panel" style="max-width:none;margin:0">
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:14px">
      <div>
        <div style="font-size:12px;color:var(--ink-2)">${escapeHtml(ticket.id)} · ${escapeHtml(ticketOrigin(ticket))} · ${escapeHtml(ticketDriver(ticket))}</div>
        <h2 style="margin:4px 0 0;font-family:var(--serif);font-size:20px;font-weight:500">${escapeHtml(ticket.title)}</h2>
      </div>
      <div style="display:flex;gap:8px">
        <button class="btn btn-sm" data-open-ticket="${escapeHtml(ticket.id)}" type="button">${escapeHtml(t('chat.viewTicket'))}</button>
        <button class="btn btn-sm" data-stop-ticket="${escapeHtml(ticket.id)}" type="button">${escapeHtml(t('inbox.stopTicket'))}</button>
      </div>
    </div>
    <div class="layer" style="margin-bottom:14px">
      <div class="layer-title">${escapeHtml(t('inbox.reasonTitle'))}</div>
      <div style="margin-bottom:12px;font-size:14px">${escapeHtml(ticketSummary(ticket))}</div>
      <form style="display:flex;gap:8px" data-followup-ticket="${escapeHtml(ticket.id)}">
        <input class="input" name="text" placeholder="${escapeHtml(t('inbox.replyPlaceholder'))}" />
        <button class="btn btn-terra btn-sm" type="submit">${escapeHtml(t('inbox.replyBtn'))}</button>
      </form>
    </div>
    <div class="layer">
      <div class="layer-title">${escapeHtml(t('inbox.stepsTitle'))}</div>
      ${inputsHtml}
    </div>
  </div>`
}

export function renderInbox() {
  const entries = collectInboxEntries()
  const listElement = requireElement('#inbox-list')
  const detailElement = requireElement('#inbox-detail')
  if (entries.length === 0) {
    listElement.innerHTML = `<div class="empty-note">${escapeHtml(t('inbox.emptyList'))}</div>`
    detailElement.innerHTML = `<div class="panel">${escapeHtml(t('inbox.emptyDetail'))}</div>`
    return
  }
  if (entries.every(entry => entry.key !== state.selectedInboxKey)) {
    state.selectedInboxKey = entries[0].key
  }

  listElement.innerHTML = entries.map((entry) => {
    const active = entry.key === state.selectedInboxKey ? 'selected' : ''
    if (entry.kind === 'ticket') {
      const ticket = entry.item
      return `<div class="split-item attn-accent ${active}" data-inbox-key="${escapeHtml(entry.key)}">
        <div style="font-size:12px;color:var(--terra-hover);font-weight:600;margin-bottom:4px">${escapeHtml(t('inbox.ticketTag'))} · ${escapeHtml(ticketOrigin(ticket))}</div>
        <div style="font-weight:600;margin-bottom:4px">${escapeHtml(ticket.title)}</div>
        <div style="font-size:12.5px;color:var(--ink-2)">${escapeHtml(ticketSummary(ticket))}</div>
      </div>`
    }
    const goal = entry.item
    return `<div class="split-item attn-accent ${active}" data-inbox-key="${escapeHtml(entry.key)}">
      <div style="font-size:12px;color:var(--red);font-weight:600;margin-bottom:4px">${escapeHtml(t('inbox.goalTag'))} (${goal.consecutiveFailures})</div>
      <div style="font-weight:600;margin-bottom:4px">${escapeHtml(goal.title)}</div>
      <div style="font-size:12.5px;color:var(--ink-2)">${escapeHtml(goal.slug)}</div>
    </div>`
  }).join('')

  const selected = entries.find(entry => entry.key === state.selectedInboxKey) ?? entries[0]
  renderInboxDetail(selected)
}
