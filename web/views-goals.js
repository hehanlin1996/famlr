import {
  apiFetch,
  escapeHtml,
  qs,
  requireElement,
  state,
  ticketColumn,
  ticketDriver,
} from './api.js'
import { t } from './i18n.js'

/**
 * @typedef {import('./api.js').Goal} Goal
 * @typedef {import('./api.js').Ticket} Ticket
 * @typedef {import('./api.js').SourceRecord} SourceRecord
 */

/**
 * @param {string} goalId
 * @returns {SourceRecord[]} Linked cron sources
 */
function linkedCronSources(goalId) {
  return state.overview.sources.filter(source => source.config?.goalId === goalId)
}

/**
 * @param {Goal} goal
 */
async function loadGoalWikiIntoEditor(goal) {
  const relatedPath = goal.wikiPath
  const ta = qs('#goal-wiki-ta')
  if (!(ta instanceof HTMLTextAreaElement)) {
    return
  }
  try {
    /**
     * @type {{ content?: string }}
     */
    const file = await apiFetch(`/api/wiki/file?path=${encodeURIComponent(relatedPath)}`)
    if (qs('#goal-wiki-ta') === ta) {
      ta.value = file.content ?? ''
    }
  }
  catch {
    ta.value = `# Goal: ${goal.title}\n`
  }
}

/**
 * @param {Goal[]} filtered
 * @param {Ticket[]} tickets
 */
function renderGoalsListPane(filtered, tickets) {
  const newGoalFormHtml = state.showNewGoalForm
    ? `<form id="new-goal-form" style="display:flex;gap:6px;margin-bottom:6px">
        <input class="input" name="title" placeholder="${escapeHtml(t('goals.newPrompt'))}" />
        <button class="btn btn-terra btn-sm" type="submit">${escapeHtml(t('modal.send'))}</button>
      </form>`
    : ''

  requireElement('#goals-list').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;gap:8px">
      <div class="pills">
        <button class="pill ${state.goalStatusFilter === 'all' ? 'active' : ''}" data-goal-filter="all" type="button">${escapeHtml(t('goals.all'))}</button>
        <button class="pill ${state.goalStatusFilter === 'active' ? 'active' : ''}" data-goal-filter="active" type="button">${escapeHtml(t('goals.active'))}</button>
        <button class="pill ${state.goalStatusFilter === 'paused' ? 'active' : ''}" data-goal-filter="paused" type="button">${escapeHtml(t('goals.paused'))}</button>
      </div>
      <button class="btn btn-terra btn-sm" id="create-goal-btn" type="button">${escapeHtml(t('goals.newBtn'))}</button>
    </div>
    ${newGoalFormHtml}
    ${filtered.map((goal) => {
      const linkedCount = tickets.filter(ticket => ticket.goalId === goal.id).length
      const statusColor = goal.status === 'active' ? 'var(--sage)' : 'var(--amber)'
      return `<div class="split-item ${goal.id === state.selectedGoalId ? 'selected' : ''}" data-select-goal="${escapeHtml(goal.id)}">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
          <span style="font-size:12px;color:${statusColor};font-weight:600">● ${escapeHtml(goal.status)}</span>
          <span style="font-size:11.5px;color:var(--ink-3)">${escapeHtml(t('goals.failures', { count: goal.consecutiveFailures }))}</span>
        </div>
        <div style="font-weight:600;margin-bottom:4px">${escapeHtml(goal.title)}</div>
        <div style="font-size:12px;color:var(--ink-3)">${escapeHtml(goal.slug)} · ${escapeHtml(t('goals.linkedCount', { count: linkedCount }))}</div>
      </div>`
    }).join('')}`
}

/**
 * @param {Goal | undefined} goal
 * @param {Ticket[]} tickets
 */
function renderGoalDetailPane(goal, tickets) {
  const detail = requireElement('#goals-detail')
  if (!goal) {
    detail.innerHTML = `<div class="panel">${escapeHtml(t('goals.empty'))}</div>`
    return
  }

  const linkedTickets = tickets.filter(ticket => ticket.goalId === goal.id)
  const probes = linkedCronSources(goal.id)
  const relatedWikiPath = goal.wikiPath
  const statusButton = goal.status === 'active'
    ? `<button class="btn btn-sm" data-goal-status="paused" data-goal-id="${escapeHtml(goal.id)}" type="button">${escapeHtml(t('goals.pause'))}</button>`
    : `<button class="btn btn-terra btn-sm" data-goal-status="active" data-goal-id="${escapeHtml(goal.id)}" type="button">${escapeHtml(t('goals.resume'))}</button>`
  const probesHtml = probes.length > 0
    ? probes.map(p => `<div style="margin-bottom:6px"><strong>${escapeHtml(p.id)}</strong> (${escapeHtml(p.schedule ?? p.kind)}) · <span>${escapeHtml(t(p.enabled ? 'control.enabled' : 'control.disabled'))}</span></div>`).join('')
    : `<div class="empty-note" style="padding:0">${escapeHtml(t('goals.noProbe'))}</div>`
  const ticketsHtml = linkedTickets.length > 0
    ? linkedTickets.map(ticket => `<div class="mini-row" data-open-ticket="${escapeHtml(ticket.id)}"><div><strong>${escapeHtml(ticket.id)}</strong> · ${escapeHtml(ticket.title)}</div><span style="font-size:12px;color:var(--ink-2)">${escapeHtml(ticketColumn(ticket))} · ${escapeHtml(ticketDriver(ticket))} →</span></div>`).join('')
    : `<div class="empty-note" style="padding:0">${escapeHtml(t('goals.noTickets'))}</div>`

  detail.innerHTML = `<div class="panel" style="max-width:none;margin:0">
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:14px">
      <div>
        <div style="font-size:12px;color:var(--ink-2)"><code>${escapeHtml(goal.slug)}</code> · ${escapeHtml(t('goals.failures', { count: goal.consecutiveFailures }))}</div>
        <h2 style="margin:4px 0 0;font-family:var(--serif);font-size:21px;font-weight:500">${escapeHtml(goal.title)}</h2>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        ${statusButton}
        <button class="btn btn-sm" data-goal-status="achieved" data-goal-id="${escapeHtml(goal.id)}" type="button">${escapeHtml(t('goals.achieve'))}</button>
        <button class="btn btn-sm" data-goal-status="cancelled" data-goal-id="${escapeHtml(goal.id)}" type="button">${escapeHtml(t('goals.cancel'))}</button>
      </div>
    </div>
    <div class="layer" style="margin-bottom:14px">
      <div class="layer-title">${escapeHtml(t('goals.probesTitle'))}</div>
      ${probesHtml}
    </div>
    <div class="layer" style="margin-bottom:14px">
      <div class="layer-title">${escapeHtml(t('goals.ticketsTitle', { count: linkedTickets.length }))}</div>
      ${ticketsHtml}
    </div>
    <div class="layer">
      <div class="panel-hdr">
        <div class="layer-title" style="margin:0">${escapeHtml(t('goals.wikiTitle', { path: goal.wikiPath }))}</div>
        <button class="btn btn-terra btn-sm" data-save-goal-wiki="${escapeHtml(relatedWikiPath)}" type="button">${escapeHtml(t('goals.saveWiki'))}</button>
      </div>
      <textarea class="code-ta" id="goal-wiki-ta" style="min-height:140px;background:var(--surface)"></textarea>
    </div>
  </div>`
  void loadGoalWikiIntoEditor(goal)
}

export function renderGoals() {
  const { goals, tickets } = state.overview
  const filtered = goals.filter(g => state.goalStatusFilter === 'all' || g.status === state.goalStatusFilter)
  if (filtered.every(g => g.id !== state.selectedGoalId) && filtered.length > 0) {
    state.selectedGoalId = filtered[0].id
  }
  renderGoalsListPane(filtered, tickets)
  renderGoalDetailPane(filtered.find(g => g.id === state.selectedGoalId), tickets)
}
