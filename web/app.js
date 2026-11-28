import { getLang, t, toggleLang } from '/i18n.js'

const SRC_COLORS = { feishu: 'var(--cyan)', cron: 'var(--purple)', local: 'var(--terra)' }

const state = {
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

function qs(selector) {
  return document.querySelector(selector)
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
}

function showToast(message) {
  const element = qs('#toast')
  element.textContent = message
  element.classList.add('show')
  setTimeout(() => element.classList.remove('show'), 2500)
}

async function apiFetch(url, options = {}) {
  const response = await fetch(url, {
    headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
    ...options,
  })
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
  return payload
}

function latestAssignment(ticket) {
  return Array.isArray(ticket.assignments) && ticket.assignments.length > 0
    ? ticket.assignments.at(-1)
    : undefined
}

function isAttentionTicket(ticket, reportState) {
  const hasOpenAttention = ticket.attention !== undefined && !ticket.attention.answeredAt
  const isActionableReport = ['attention', 'blocked', 'failed'].includes(reportState ?? '')
  return hasOpenAttention || ticket.delivery !== undefined || isActionableReport
}

function ticketColumn(ticket) {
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

function ticketSource(ticket) {
  return ticket.channels?.[0]?.source ?? ticket.mandate?.source ?? 'local'
}

function ticketOrigin(ticket) {
  const source = ticketSource(ticket)
  const threadId = ticket.channels?.[0]?.thread?.id ?? ''
  return threadId ? `${source} · ${threadId}` : source
}

function ticketSummary(ticket) {
  if (ticket.attention?.question && !ticket.attention.answeredAt) {
    return ticket.attention.question
  }
  const report = latestAssignment(ticket)?.report
  if (report?.summary) {
    return report.summary
  }
  if (ticket.ended) {
    return ticket.ended.reason
  }
  return ticket.scope || ticket.id
}

function ticketDriver(ticket) {
  return latestAssignment(ticket)?.driver ?? state.overview.policy?.value?.defaultExecutorDriver ?? 'claude'
}

function applyStaticTranslations() {
  document.documentElement.lang = getLang()
  for (const element of document.querySelectorAll('[data-i18n]')) {
    element.textContent = t(element.dataset.i18n)
  }
  qs('#lang-toggle').textContent = getLang() === 'zh-CN' ? 'EN' : '中文'
  qs('#page-title').textContent = t(`title.${state.view}`)
  qs('#top-chat-btn').textContent = t('top.chatBtn')
  qs('#chat-input').placeholder = t('chat.placeholder')
  qs('#chat-send-btn').textContent = t('chat.send')
  qs('#wiki-save-btn').textContent = t('wiki.save')
  qs('#logs-refresh-btn').textContent = t('logs.refresh')
  qs('#modal-retry-btn').textContent = t('modal.retry')
  qs('#modal-stop-btn').textContent = t('modal.stop')
  qs('#modal-close-btn').textContent = t('modal.close')
}

function resolveSlotCounts(daemonStatus, policy) {
  const slots = daemonStatus?.slots ?? {}
  const maxWorkers = policy?.value?.maxWorkers ?? slots.max ?? slots.limit ?? 3
  const used = slots.active ?? slots.used ?? 0
  return { used, max: maxWorkers }
}

function renderDaemonFooter(daemonStatus, policy) {
  const rev = policy?.revision ?? 0
  const isPaused = policy?.value?.paused === true
  qs('#daemon-dot').className = isPaused ? 'dot paused' : 'dot'
  qs('#pause-btn').textContent = t(isPaused ? 'daemon.resumeBtn' : 'daemon.pauseBtn')
  if (!daemonStatus) {
    qs('#daemon-text').textContent = t('daemon.offline')
    qs('#daemon-meta').textContent = location.host
    return
  }
  qs('#daemon-text').textContent = t(isPaused ? 'daemon.paused' : 'daemon.running', { rev })
  qs('#daemon-meta').textContent = `${location.host} · ${t('daemon.slots', resolveSlotCounts(daemonStatus, policy))}`
}

function renderSidebar() {
  const { tickets, goals, policy, daemonStatus, inboxCount } = state.overview
  qs('#board-count').textContent = String(tickets.length)
  qs('#inbox-count').textContent = String(inboxCount)
  qs('#goals-count').textContent = String(goals.length)
  renderDaemonFooter(daemonStatus, policy)
}

function renderGoalFilterOptions() {
  const select = qs('#goal-filter')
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

function renderBoard() {
  renderGoalFilterOptions()
  const filtered = state.overview.tickets.filter((ticket) => {
    const source = ticketSource(ticket)
    const isMatchSource = state.srcFilter === 'all' || source === state.srcFilter
    const isMatchGoal = state.goalFilter === 'all'
      || (state.goalFilter === 'none' ? !ticket.goalId : ticket.goalId === state.goalFilter)
    return isMatchSource && isMatchGoal
  })

  const area = qs('#board-area')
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

function collectInboxEntries() {
  const ticketEntries = state.overview.tickets
    .filter(ticket => ticketColumn(ticket) === 'attention')
    .map(ticket => ({ key: `ticket:${ticket.id}`, kind: 'ticket', item: ticket }))
  const goalEntries = state.overview.goals
    .filter(goal => goal.status === 'paused')
    .map(goal => ({ key: `goal:${goal.id}`, kind: 'goal', item: goal }))
  return [...ticketEntries, ...goalEntries]
}

function renderInboxDetail(entry) {
  const detail = qs('#inbox-detail')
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

function renderInbox() {
  const entries = collectInboxEntries()
  const listElement = qs('#inbox-list')
  const detailElement = qs('#inbox-detail')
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

function linkedCronSources(goalId) {
  return state.overview.sources.filter(source => source.config?.goalId === goalId)
}

async function loadGoalWikiIntoEditor(goal) {
  const relatedPath = goal.wikiPath.startsWith('wiki/') ? goal.wikiPath.slice(5) : goal.wikiPath
  const ta = qs('#goal-wiki-ta')
  if (!ta) {
    return
  }
  try {
    const file = await apiFetch(`/api/wiki/file?path=${encodeURIComponent(relatedPath)}`)
    if (qs('#goal-wiki-ta') === ta) {
      ta.value = file.content
    }
  }
  catch {
    ta.value = `# Goal: ${goal.title}\n`
  }
}

function renderGoalsListPane(filtered, tickets) {
  const newGoalFormHtml = state.showNewGoalForm
    ? `<form id="new-goal-form" style="display:flex;gap:6px;margin-bottom:6px">
        <input class="input" name="title" placeholder="${escapeHtml(t('goals.newPrompt'))}" />
        <button class="btn btn-terra btn-sm" type="submit">${escapeHtml(t('modal.send'))}</button>
      </form>`
    : ''

  qs('#goals-list').innerHTML = `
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

function renderGoalDetailPane(goal, tickets) {
  const detail = qs('#goals-detail')
  if (!goal) {
    detail.innerHTML = `<div class="panel">${escapeHtml(t('goals.empty'))}</div>`
    return
  }

  const linkedTickets = tickets.filter(ticket => ticket.goalId === goal.id)
  const probes = linkedCronSources(goal.id)
  const relatedWikiPath = goal.wikiPath.startsWith('wiki/') ? goal.wikiPath.slice(5) : goal.wikiPath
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

function renderGoals() {
  const { goals, tickets } = state.overview
  const filtered = goals.filter(g => state.goalStatusFilter === 'all' || g.status === state.goalStatusFilter)
  if (filtered.every(g => g.id !== state.selectedGoalId) && filtered.length > 0) {
    state.selectedGoalId = filtered[0].id
  }
  renderGoalsListPane(filtered, tickets)
  renderGoalDetailPane(filtered.find(g => g.id === state.selectedGoalId), tickets)
}

function renderChatMessageContent(text) {
  const ticketMatches = text.matchAll(/\btkt_[\w-]+\b/g).map(m => m[0]).toArray()
  const uniqueIds = [...new Set(ticketMatches)]
  const cards = uniqueIds.map((id) => {
    const ticket = state.overview.tickets.find(item => item.id === id)
    const label = ticket ? `${id} · ${ticket.title}` : id
    return `<div class="embed-card" data-open-ticket="${escapeHtml(id)}">
      <span><strong>${escapeHtml(label)}</strong></span>
      <span style="color:var(--terra);font-size:12.5px">${escapeHtml(t('chat.viewTicket'))}</span>
    </div>`
  }).join('')
  return `${escapeHtml(text)}${cards}`
}

function renderChat() {
  const log = qs('#chat-log')
  if (state.chatMessages.length === 0) {
    log.innerHTML = `<div class="msg-a" style="color:var(--ink-3)">${escapeHtml(t('chat.welcome'))}</div>`
    return
  }
  log.innerHTML = state.chatMessages.map((message) => {
    if (message.role === 'user') {
      return `<div class="msg-u">${escapeHtml(message.text)}</div>`
    }
    return `<div class="msg-a">${renderChatMessageContent(message.text)}</div>`
  }).join('')
  const scroll = qs('#chat-scroll')
  scroll.scrollTop = scroll.scrollHeight
}

function renderWikiList() {
  qs('#wiki-list').innerHTML = state.wikiFiles.map(file =>
    `<div class="wiki-item ${file === state.activeWikiPath ? 'active' : ''}" data-wiki-file="${escapeHtml(file)}">${escapeHtml(file)}</div>`,
  ).join('')
}

async function loadWikiContent(filePath) {
  state.activeWikiPath = filePath
  renderWikiList()
  qs('#wiki-name').textContent = filePath
  const data = await apiFetch(`/api/wiki/file?path=${encodeURIComponent(filePath)}`)
  qs('#wiki-editor').value = data.content ?? ''
}

async function loadWikiList() {
  const data = await apiFetch('/api/wiki')
  state.wikiFiles = data.files ?? []
  if (state.wikiFiles.length === 0) {
    qs('#wiki-list').innerHTML = `<div class="empty-note">${escapeHtml(t('wiki.empty'))}</div>`
    qs('#wiki-name').textContent = '-'
    qs('#wiki-editor').value = ''
    return
  }
  if (!state.wikiFiles.includes(state.activeWikiPath)) {
    state.activeWikiPath = state.wikiFiles[0]
  }
  renderWikiList()
  await loadWikiContent(state.activeWikiPath)
}

function renderControl() {
  const { policy, versions, sources } = state.overview
  const config = policy?.value ?? {}
  const rev = policy?.revision ?? 0
  const previousVersion = (versions?.policy ?? []).find(v => v.revision < rev)
  const rollbackRow = previousVersion
    ? `<div class="setting-row"><span>${escapeHtml(t('control.rollback'))}</span><button class="btn btn-sm" id="ctrl-rollback-btn" data-rev="${previousVersion.revision}" type="button">${escapeHtml(t('control.rollbackBtn', { rev: previousVersion.revision }))}</button></div>`
    : ''

  qs('#control-area').innerHTML = `
    <div class="panel">
      <div class="layer-title">${escapeHtml(t('control.policyTitle', { rev }))}</div>
      <div class="setting-row">
        <span>${escapeHtml(t('control.maxWorkers'))}</span>
        <select class="select-clean" id="ctrl-max-workers">
          ${[1, 2, 3, 4, 6, 8].map(n => `<option value="${n}" ${Number(config.maxWorkers) === n ? 'selected' : ''}>${n}</option>`).join('')}
        </select>
      </div>
      <div class="setting-row">
        <span>${escapeHtml(t('control.executorDriver'))}</span>
        <select class="select-clean" id="ctrl-driver">
          ${['claude', 'codex', 'agy'].map(d => `<option value="${d}" ${config.defaultExecutorDriver === d ? 'selected' : ''}>${d}</option>`).join('')}
        </select>
      </div>
      <div class="setting-row">
        <span>${escapeHtml(t('control.acceptMode'))}</span>
        <select class="select-clean" id="ctrl-accept-mode">
          ${['off', 'observe', 'auto'].map(m => `<option value="${m}" ${config.acceptMode === m ? 'selected' : ''}>${m}</option>`).join('')}
        </select>
      </div>
      ${rollbackRow}
    </div>
    <div class="panel">
      <div class="layer-title">${escapeHtml(t('control.sourcesTitle'))}</div>
      ${sources.map((source) => {
        const label = escapeHtml(t(source.enabled ? 'control.enabled' : 'control.disabled'))
        return `<div class="setting-row">
        <span><strong>${escapeHtml(source.id)}</strong> <span style="color:var(--ink-3)">(${escapeHtml(source.kind)})</span></span>
        <button class="btn btn-sm" data-toggle-source="${escapeHtml(source.id)}" type="button">${label}</button>
      </div>`
      }).join('')}
      <div class="setting-row">
        <span><strong>local</strong> <span style="color:var(--ink-3)">(CLI &amp; Web)</span></span>
        <span style="color:var(--sage)">${escapeHtml(t('control.builtin'))}</span>
      </div>
    </div>`
}

async function loadLogs() {
  const data = await apiFetch(`/api/logs?target=${encodeURIComponent(state.logTarget)}&lines=150`)
  qs('#logs-pre').textContent = data.content || t('logs.empty')
}

async function openTicketModal(ticketId) {
  state.modalTicketId = ticketId
  qs('#ticket-modal').classList.add('open')
  const detail = await apiFetch(`/api/tickets/${encodeURIComponent(ticketId)}`)
  const { ticket, traces, terminal, diff } = detail
  const goal = state.overview.goals.find(g => g.id === ticket.goalId)
  const goalSuffix = goal ? ` · Goal: ${goal.slug}` : ''
  qs('#modal-sub').textContent = `${ticket.id} · ${ticketOrigin(ticket)} · ${ticketDriver(ticket)}${goalSuffix}`
  qs('#modal-title').textContent = ticket.title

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

  qs('#modal-body').innerHTML = `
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

function renderActiveView() {
  renderSidebar()
  const renderers = {
    board: renderBoard,
    inbox: renderInbox,
    goals: renderGoals,
    chat: renderChat,
    control: renderControl,
  }
  renderers[state.view]?.()
}

async function refreshOverview() {
  state.overview = await apiFetch('/api/overview')
  renderActiveView()
}

function switchView(view) {
  state.view = view
  for (const button of document.querySelectorAll('.nav-btn')) {
    button.classList.toggle('active', button.dataset.view === view)
  }
  for (const sec of document.querySelectorAll('.view')) {
    sec.classList.toggle('active', sec.id === `view-${view}`)
  }
  qs('#page-title').textContent = t(`title.${view}`)
  renderActiveView()
  if (view === 'wiki') {
    void loadWikiList()
  }
  else if (view === 'logs') {
    void loadLogs()
  }
}

async function handleActionButtonClick(target) {
  const goalStatusElement = target.closest('[data-goal-status]')
  if (goalStatusElement) {
    const id = goalStatusElement.dataset.goalId
    const status = goalStatusElement.dataset.goalStatus
    await apiFetch(`/api/goals/${encodeURIComponent(id)}/status`, { method: 'POST', body: JSON.stringify({ status }) })
    showToast(t('toast.goalUpdated', { id, status }))
    await refreshOverview()
    return true
  }
  const stopElement = target.closest('[data-stop-ticket]')
  if (stopElement) {
    await apiFetch(`/api/tickets/${encodeURIComponent(stopElement.dataset.stopTicket)}/stop`, { method: 'POST', body: '{}' })
    showToast(t('toast.stopped'))
    await refreshOverview()
    return true
  }
  const saveGoalWikiElement = target.closest('[data-save-goal-wiki]')
  if (saveGoalWikiElement) {
    const relatedPath = saveGoalWikiElement.dataset.saveGoalWiki
    const content = qs('#goal-wiki-ta')?.value ?? ''
    await apiFetch('/api/wiki/file', { method: 'PUT', body: JSON.stringify({ path: relatedPath, content }) })
    showToast(t('toast.wikiSaved', { path: relatedPath }))
    return true
  }
  const toggleSourceElement = target.closest('[data-toggle-source]')
  if (toggleSourceElement) {
    const id = toggleSourceElement.dataset.toggleSource
    await apiFetch(`/api/sources/${encodeURIComponent(id)}/toggle`, { method: 'POST', body: '{}' })
    showToast(t('toast.sourceToggled', { id }))
    await refreshOverview()
    return true
  }
  return false
}

async function handleDocumentClick(event) {
  const target = event.target
  const openTicketElement = target.closest('[data-open-ticket]')
  if (openTicketElement) {
    await openTicketModal(openTicketElement.dataset.openTicket)
    return
  }
  const inboxElement = target.closest('[data-inbox-key]')
  if (inboxElement) {
    state.selectedInboxKey = inboxElement.dataset.inboxKey
    renderInbox()
    return
  }
  const goalElement = target.closest('[data-select-goal]')
  if (goalElement) {
    state.selectedGoalId = goalElement.dataset.selectGoal
    renderGoals()
    return
  }
  const goalFilterElement = target.closest('[data-goal-filter]')
  if (goalFilterElement) {
    state.goalStatusFilter = goalFilterElement.dataset.goalFilter
    renderGoals()
    return
  }
  const wikiFileElement = target.closest('[data-wiki-file]')
  if (wikiFileElement) {
    await loadWikiContent(wikiFileElement.dataset.wikiFile)
    return
  }
  if (await handleActionButtonClick(target)) {
    return
  }
  if (target.id === 'create-goal-btn') {
    state.showNewGoalForm = !state.showNewGoalForm
    renderGoals()
    return
  }
  if (target.id === 'ctrl-rollback-btn') {
    const rev = Number(target.dataset.rev)
    await apiFetch('/api/policy/rollback', { method: 'POST', body: JSON.stringify({ revision: rev }) })
    showToast(t('toast.policyRolledBack', { rev }))
    await refreshOverview()
  }
}

async function handleNewGoalSubmit(form) {
  const title = form.querySelector('input[name="title"]')?.value?.trim() ?? ''
  if (!title) {
    return
  }
  const created = await apiFetch('/api/goals', { method: 'POST', body: JSON.stringify({ title }) })
  state.showNewGoalForm = false
  state.selectedGoalId = created.id
  showToast(t('toast.goalCreated', { id: created.id }))
  await refreshOverview()
}

async function handleFollowupSubmit(ticketId, form) {
  const input = form.querySelector('input[name="text"]')
  const text = input?.value?.trim() ?? ''
  if (!text) {
    return
  }
  await apiFetch(`/api/tickets/${encodeURIComponent(ticketId)}/followup`, {
    method: 'POST',
    body: JSON.stringify({ text }),
  })
  input.value = ''
  showToast(t('toast.replied'))
  await refreshOverview()
  if (state.modalTicketId === ticketId) {
    await openTicketModal(ticketId)
  }
}

function handleDocumentSubmit(event) {
  const form = event.target
  if (form.id === 'new-goal-form') {
    event.preventDefault()
    void handleNewGoalSubmit(form).catch(error => showToast(error.message))
    return
  }
  const ticketId = form.dataset?.followupTicket
  if (!ticketId) {
    return
  }
  event.preventDefault()
  void handleFollowupSubmit(ticketId, form).catch(error => showToast(error.message))
}

async function handlePolicyFieldChange(event) {
  const id = event.target.id
  const patch = {}
  switch (id) {
    case 'ctrl-max-workers': {
      patch.maxWorkers = Number(event.target.value)

      break
    }
    case 'ctrl-driver': {
      patch.defaultExecutorDriver = event.target.value

      break
    }
    case 'ctrl-accept-mode': {
      patch.acceptMode = event.target.value

      break
    }
    default: {
      return
    }
  }
  await apiFetch('/api/policy', { method: 'POST', body: JSON.stringify(patch) })
  showToast(t('toast.policyUpdated'))
  await refreshOverview()
}

async function handleChatSubmit(event) {
  event.preventDefault()
  const input = qs('#chat-input')
  const text = input.value.trim()
  if (!text) {
    return
  }
  input.value = ''
  state.chatMessages.push({ role: 'user', text })
  renderChat()
  qs('#chat-send-btn').textContent = t('chat.sending')
  try {
    const result = await apiFetch('/api/chat', { method: 'POST', body: JSON.stringify({ text, thread: 'web-main' }) })
    const replyText = result.replies?.length ? result.replies.join('\n') : t('chat.noReply')
    state.chatMessages.push({ role: 'assistant', text: replyText })
    renderChat()
    await refreshOverview()
  }
  finally {
    qs('#chat-send-btn').textContent = t('chat.send')
  }
}

function bindBoardAndModalEvents() {
  qs('#source-pills').addEventListener('click', (event) => {
    const pill = event.target.closest('[data-src]')
    if (!pill) {
      return
    }
    state.srcFilter = pill.dataset.src
    for (const b of qs('#source-pills').querySelectorAll('.pill')) {
      b.classList.toggle('active', b === pill)
    }
    renderBoard()
  })
  qs('#goal-filter').addEventListener('change', (event) => {
    state.goalFilter = event.target.value
    renderBoard()
  })
  qs('#layout-pills').addEventListener('click', (event) => {
    const pill = event.target.closest('[data-layout]')
    if (!pill) {
      return
    }
    state.layout = pill.dataset.layout
    for (const b of qs('#layout-pills').querySelectorAll('.pill')) {
      b.classList.toggle('active', b === pill)
    }
    renderBoard()
  })
  qs('#ticket-modal').addEventListener('click', (event) => {
    if (event.target.id !== 'ticket-modal') {
      return
    }

    state.modalTicketId = null
    qs('#ticket-modal').classList.remove('open')
  })
  qs('#modal-close-btn').addEventListener('click', () => {
    state.modalTicketId = null
    qs('#ticket-modal').classList.remove('open')
  })
}

function bindWikiAndLogEvents() {
  qs('#wiki-save-btn').addEventListener('click', async () => {
    if (!state.activeWikiPath) {
      return
    }
    await apiFetch('/api/wiki/file', {
      method: 'PUT',
      body: JSON.stringify({ path: state.activeWikiPath, content: qs('#wiki-editor').value }),
    })
    showToast(t('toast.wikiSaved', { path: state.activeWikiPath }))
  })
  qs('#log-target-pills').addEventListener('click', (event) => {
    const pill = event.target.closest('[data-target]')
    if (!pill) {
      return
    }
    state.logTarget = pill.dataset.target
    for (const b of qs('#log-target-pills').querySelectorAll('.pill')) {
      b.classList.toggle('active', b === pill)
    }
    void loadLogs()
  })
  qs('#logs-refresh-btn').addEventListener('click', () => void loadLogs())
}

function bindEvents() {
  for (const button of document.querySelectorAll('.nav-btn')) {
    button.addEventListener('click', () => switchView(button.dataset.view))
  }
  qs('#top-chat-btn').addEventListener('click', () => switchView('chat'))
  qs('#lang-toggle').addEventListener('click', () => {
    toggleLang()
    applyStaticTranslations()
    renderActiveView()
  })
  qs('#pause-btn').addEventListener('click', async () => {
    const isPaused = state.overview.policy?.value?.paused === true
    await apiFetch('/api/policy', { method: 'POST', body: JSON.stringify({ paused: !isPaused }) })
    showToast(t('toast.policyUpdated'))
    await refreshOverview()
  })
  qs('#chat-form').addEventListener('submit', event => void handleChatSubmit(event).catch(error => showToast(error.message)))
  qs('#modal-stop-btn').addEventListener('click', async () => {
    if (!state.modalTicketId) {
      return
    }
    await apiFetch(`/api/tickets/${encodeURIComponent(state.modalTicketId)}/stop`, { method: 'POST', body: '{}' })
    showToast(t('toast.stopped'))
    qs('#ticket-modal').classList.remove('open')
    await refreshOverview()
  })
  qs('#modal-retry-btn').addEventListener('click', async () => {
    if (!state.modalTicketId) {
      return
    }
    await apiFetch(`/api/tickets/${encodeURIComponent(state.modalTicketId)}/retry`, { method: 'POST', body: '{}' })
    showToast(t('toast.retried'))
    await openTicketModal(state.modalTicketId)
    await refreshOverview()
  })
  bindWikiAndLogEvents()
  bindBoardAndModalEvents()
  document.addEventListener('click', event => void handleDocumentClick(event).catch(error => showToast(error.message)))
  document.addEventListener('submit', event => handleDocumentSubmit(event))
  document.addEventListener('change', event => void handlePolicyFieldChange(event).catch(error => showToast(error.message)))
}

function connectSse() {
  const source = new EventSource('/api/events')
  source.addEventListener('overview', (event) => {
    try {
      state.overview = JSON.parse(event.data)
      renderActiveView()
    }
    catch {
      // ignore malformed event
    }
  })
}

applyStaticTranslations()
bindEvents()
void refreshOverview().catch(error => showToast(error.message))
connectSse()
