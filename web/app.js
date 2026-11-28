import {
  apiFetch,
  qs,
  requireElement,
  showToast,
  state,
} from './api.js'
import { getLang, t, toggleLang } from './i18n.js'
import { closeTicketModal, openTicketModal } from './modal.js'
import { renderBoard, renderInbox } from './views-board-inbox.js'
import { renderGoals } from './views-goals.js'
import {
  loadLogs,
  loadWikiContent,
  loadWikiList,
  renderChat,
  renderControl,
} from './views-workspace.js'

/**
 * @typedef {import('./api.js').DaemonStatus} DaemonStatus
 * @typedef {import('./api.js').PolicyRecord} PolicyRecord
 * @typedef {import('./api.js').OverviewSnapshot} OverviewSnapshot
 */

function applyStaticTranslations() {
  document.documentElement.lang = getLang()
  for (const element of document.querySelectorAll('[data-i18n]')) {
    if (element instanceof HTMLElement && element.dataset.i18n) {
      element.textContent = t(element.dataset.i18n)
    }
  }
  requireElement('#lang-toggle').textContent = getLang() === 'zh-CN' ? 'EN' : '中文'
  requireElement('#page-title').textContent = t(`title.${state.view}`)
  requireElement('#top-chat-btn').textContent = t('top.chatBtn')
  const chatInput = requireElement('#chat-input')
  if (chatInput instanceof HTMLInputElement) {
    chatInput.placeholder = t('chat.placeholder')
  }
  requireElement('#chat-send-btn').textContent = t('chat.send')
  requireElement('#wiki-save-btn').textContent = t('wiki.save')
  requireElement('#logs-refresh-btn').textContent = t('logs.refresh')
  requireElement('#modal-retry-btn').textContent = t('modal.retry')
  requireElement('#modal-stop-btn').textContent = t('modal.stop')
  requireElement('#modal-close-btn').textContent = t('modal.close')
}

/**
 * @param {DaemonStatus | null} daemonStatus
 * @param {PolicyRecord | null} policy
 * @returns {{ used: number, max: number }} Slot usage counts
 */
function resolveSlotCounts(daemonStatus, policy) {
  const slots = daemonStatus?.slots ?? {}
  const maxWorkers = policy?.value?.maxWorkers ?? slots.max ?? slots.limit ?? 3
  const used = slots.active ?? slots.used ?? 0
  return { used, max: maxWorkers }
}

/**
 * @param {DaemonStatus | null} daemonStatus
 * @param {PolicyRecord | null} policy
 */
function renderDaemonFooter(daemonStatus, policy) {
  const rev = policy?.revision ?? 0
  const isPaused = policy?.value?.paused === true
  requireElement('#daemon-dot').className = isPaused ? 'dot paused' : 'dot'
  requireElement('#pause-btn').textContent = t(isPaused ? 'daemon.resumeBtn' : 'daemon.pauseBtn')
  if (!daemonStatus) {
    requireElement('#daemon-text').textContent = t('daemon.offline')
    requireElement('#daemon-meta').textContent = location.host
    return
  }
  requireElement('#daemon-text').textContent = t(isPaused ? 'daemon.paused' : 'daemon.running', { rev })
  requireElement('#daemon-meta').textContent = `${location.host} · ${t('daemon.slots', resolveSlotCounts(daemonStatus, policy))}`
}

function renderSidebar() {
  const { tickets, goals, policy, daemonStatus, inboxCount } = state.overview
  requireElement('#board-count').textContent = String(tickets.length)
  requireElement('#inbox-count').textContent = String(inboxCount)
  requireElement('#goals-count').textContent = String(goals.length)
  renderDaemonFooter(daemonStatus, policy)
}

function renderActiveView() {
  renderSidebar()
  /**
   * @type {Record<string, () => void>}
   */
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
  state.overview = /** @type {OverviewSnapshot} */ (await apiFetch('/api/overview'))
  renderActiveView()
}

/**
 * @param {string} view
 */
function switchView(view) {
  state.view = view
  for (const button of document.querySelectorAll('.nav-btn')) {
    if (button instanceof HTMLElement) {
      button.classList.toggle('active', button.dataset.view === view)
    }
  }
  for (const sec of document.querySelectorAll('.view')) {
    sec.classList.toggle('active', sec.id === `view-${view}`)
  }
  requireElement('#page-title').textContent = t(`title.${view}`)
  renderActiveView()
  if (view === 'wiki') {
    void loadWikiList()
  }
  else if (view === 'logs') {
    void loadLogs()
  }
}

/**
 * @param {HTMLElement} target
 * @returns {Promise<boolean>} Whether an action button handled the click
 */
async function handleTicketOrGoalAction(target) {
  const goalStatusElement = target.closest('[data-goal-status]')
  if (goalStatusElement instanceof HTMLElement) {
    const id = goalStatusElement.dataset.goalId ?? ''
    const status = goalStatusElement.dataset.goalStatus ?? ''
    await apiFetch(`/api/goals/${encodeURIComponent(id)}/status`, { method: 'POST', body: JSON.stringify({ status }) })
    showToast(t('toast.goalUpdated', { id, status }))
    await refreshOverview()
    return true
  }
  const stopElement = target.closest('[data-stop-ticket]')
  if (stopElement instanceof HTMLElement && stopElement.dataset.stopTicket) {
    await apiFetch(`/api/tickets/${encodeURIComponent(stopElement.dataset.stopTicket)}/stop`, { method: 'POST', body: '{}' })
    showToast(t('toast.stopped'))
    await refreshOverview()
    return true
  }
  return false
}

/**
 * @param {HTMLElement} target
 * @returns {Promise<boolean>} Whether a workspace action button handled the click
 */
async function handleWorkspaceAction(target) {
  const saveGoalWikiElement = target.closest('[data-save-goal-wiki]')
  if (saveGoalWikiElement instanceof HTMLElement && saveGoalWikiElement.dataset.saveGoalWiki) {
    const relatedPath = saveGoalWikiElement.dataset.saveGoalWiki
    const ta = qs('#goal-wiki-ta')
    const content = ta instanceof HTMLTextAreaElement ? ta.value : ''
    await apiFetch('/api/wiki/file', { method: 'PUT', body: JSON.stringify({ path: relatedPath, content }) })
    showToast(t('toast.wikiSaved', { path: relatedPath }))
    return true
  }
  const toggleSourceElement = target.closest('[data-toggle-source]')
  if (toggleSourceElement instanceof HTMLElement && toggleSourceElement.dataset.toggleSource) {
    const id = toggleSourceElement.dataset.toggleSource
    await apiFetch(`/api/sources/${encodeURIComponent(id)}/toggle`, { method: 'POST', body: '{}' })
    showToast(t('toast.sourceToggled', { id }))
    await refreshOverview()
    return true
  }
  return false
}

/**
 * @param {HTMLElement} target
 * @returns {boolean} Whether a list/filter selection handled the click
 */
function handleSelectionClick(target) {
  const inboxElement = target.closest('[data-inbox-key]')
  if (inboxElement instanceof HTMLElement && inboxElement.dataset.inboxKey) {
    state.selectedInboxKey = inboxElement.dataset.inboxKey
    renderInbox()
    return true
  }
  const goalElement = target.closest('[data-select-goal]')
  if (goalElement instanceof HTMLElement && goalElement.dataset.selectGoal) {
    state.selectedGoalId = goalElement.dataset.selectGoal
    renderGoals()
    return true
  }
  const goalFilterElement = target.closest('[data-goal-filter]')
  if (goalFilterElement instanceof HTMLElement && goalFilterElement.dataset.goalFilter) {
    state.goalStatusFilter = goalFilterElement.dataset.goalFilter
    renderGoals()
    return true
  }
  if (target.id === 'create-goal-btn') {
    state.showNewGoalForm = !state.showNewGoalForm
    renderGoals()
    return true
  }
  return false
}

/**
 * @param {MouseEvent} event
 */
async function handleDocumentClick(event) {
  const target = event.target
  if (!(target instanceof HTMLElement)) {
    return
  }
  const openTicketElement = target.closest('[data-open-ticket]')
  if (openTicketElement instanceof HTMLElement && openTicketElement.dataset.openTicket) {
    await openTicketModal(openTicketElement.dataset.openTicket)
    return
  }
  if (handleSelectionClick(target)) {
    return
  }
  const wikiFileElement = target.closest('[data-wiki-file]')
  if (wikiFileElement instanceof HTMLElement && wikiFileElement.dataset.wikiFile) {
    await loadWikiContent(wikiFileElement.dataset.wikiFile)
    return
  }
  if (await handleTicketOrGoalAction(target) || await handleWorkspaceAction(target)) {
    return
  }
  if (target.id === 'ctrl-rollback-btn') {
    const rev = Number(target.dataset.rev)
    await apiFetch('/api/policy/rollback', { method: 'POST', body: JSON.stringify({ revision: rev }) })
    showToast(t('toast.policyRolledBack', { rev }))
    await refreshOverview()
  }
}

/**
 * @param {HTMLFormElement} form
 */
async function handleNewGoalSubmit(form) {
  const input = form.querySelector('input[name="title"]')
  const title = input instanceof HTMLInputElement ? input.value.trim() : ''
  if (!title) {
    return
  }
  /**
   * @type {{ id: string }}
   */
  const created = await apiFetch('/api/goals', { method: 'POST', body: JSON.stringify({ title }) })
  state.showNewGoalForm = false
  state.selectedGoalId = created.id
  showToast(t('toast.goalCreated', { id: created.id }))
  await refreshOverview()
}

/**
 * @param {string} ticketId
 * @param {HTMLFormElement} form
 */
async function handleFollowupSubmit(ticketId, form) {
  const input = form.querySelector('input[name="text"]')
  if (!(input instanceof HTMLInputElement)) {
    return
  }
  const text = input.value.trim()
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

/**
 * @param {SubmitEvent} event
 */
function handleDocumentSubmit(event) {
  const form = event.target
  if (!(form instanceof HTMLFormElement)) {
    return
  }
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

/**
 * @param {Event} event
 */
async function handlePolicyFieldChange(event) {
  const target = event.target
  if (!(target instanceof HTMLSelectElement)) {
    return
  }
  /**
   * @type {Record<string, number | string>}
   */
  const patch = {}
  switch (target.id) {
    case 'ctrl-max-workers': {
      patch.maxWorkers = Number(target.value)
      break
    }
    case 'ctrl-driver': {
      patch.defaultExecutorDriver = target.value
      break
    }
    case 'ctrl-accept-mode': {
      patch.acceptMode = target.value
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

/**
 * @param {SubmitEvent} event
 */
async function handleChatSubmit(event) {
  event.preventDefault()
  const input = requireElement('#chat-input')
  if (!(input instanceof HTMLInputElement)) {
    return
  }
  const text = input.value.trim()
  if (!text) {
    return
  }
  input.value = ''
  state.chatMessages.push({ role: 'user', text })
  renderChat()
  requireElement('#chat-send-btn').textContent = t('chat.sending')
  try {
    /**
     * @type {{ replies?: string[] }}
     */
    const result = await apiFetch('/api/chat', { method: 'POST', body: JSON.stringify({ text, thread: 'web-main' }) })
    const replyText = result.replies?.length ? result.replies.join('\n') : t('chat.noReply')
    state.chatMessages.push({ role: 'assistant', text: replyText })
    renderChat()
    await refreshOverview()
  }
  finally {
    requireElement('#chat-send-btn').textContent = t('chat.send')
  }
}

function bindBoardAndModalEvents() {
  requireElement('#source-pills').addEventListener('click', (event) => {
    const target = event.target
    if (!(target instanceof HTMLElement)) {
      return
    }
    const pill = target.closest('[data-src]')
    if (!(pill instanceof HTMLElement) || !pill.dataset.src) {
      return
    }
    state.srcFilter = pill.dataset.src
    for (const b of requireElement('#source-pills').querySelectorAll('.pill')) {
      b.classList.toggle('active', b === pill)
    }
    renderBoard()
  })
  requireElement('#goal-filter').addEventListener('change', (event) => {
    const target = event.target
    if (target instanceof HTMLSelectElement) {
      state.goalFilter = target.value
      renderBoard()
    }
  })
  requireElement('#layout-pills').addEventListener('click', (event) => {
    const target = event.target
    if (!(target instanceof HTMLElement)) {
      return
    }
    const pill = target.closest('[data-layout]')
    if (!(pill instanceof HTMLElement) || !pill.dataset.layout) {
      return
    }
    state.layout = pill.dataset.layout
    for (const b of requireElement('#layout-pills').querySelectorAll('.pill')) {
      b.classList.toggle('active', b === pill)
    }
    renderBoard()
  })
  requireElement('#ticket-modal').addEventListener('click', (event) => {
    if (event.target instanceof HTMLElement && event.target.id === 'ticket-modal') {
      closeTicketModal()
    }
  })
  requireElement('#modal-close-btn').addEventListener('click', () => closeTicketModal())
}

function bindWikiAndLogEvents() {
  requireElement('#wiki-save-btn').addEventListener('click', async () => {
    if (!state.activeWikiPath) {
      return
    }
    const editor = requireElement('#wiki-editor')
    const content = editor instanceof HTMLTextAreaElement ? editor.value : ''
    await apiFetch('/api/wiki/file', {
      method: 'PUT',
      body: JSON.stringify({ path: state.activeWikiPath, content }),
    })
    showToast(t('toast.wikiSaved', { path: state.activeWikiPath }))
  })
  requireElement('#log-target-pills').addEventListener('click', (event) => {
    const target = event.target
    if (!(target instanceof HTMLElement)) {
      return
    }
    const pill = target.closest('[data-target]')
    if (!(pill instanceof HTMLElement) || !pill.dataset.target) {
      return
    }
    state.logTarget = pill.dataset.target
    for (const b of requireElement('#log-target-pills').querySelectorAll('.pill')) {
      b.classList.toggle('active', b === pill)
    }
    void loadLogs()
  })
  requireElement('#logs-refresh-btn').addEventListener('click', () => void loadLogs())
}

function bindEvents() {
  for (const button of document.querySelectorAll('.nav-btn')) {
    if (button instanceof HTMLElement) {
      button.addEventListener('click', () => switchView(button.dataset.view ?? 'board'))
    }
  }
  requireElement('#top-chat-btn').addEventListener('click', () => switchView('chat'))
  requireElement('#lang-toggle').addEventListener('click', () => {
    toggleLang()
    applyStaticTranslations()
    renderActiveView()
  })
  requireElement('#pause-btn').addEventListener('click', async () => {
    const isPaused = state.overview.policy?.value?.paused === true
    await apiFetch('/api/policy', { method: 'POST', body: JSON.stringify({ paused: !isPaused }) })
    showToast(t('toast.policyUpdated'))
    await refreshOverview()
  })
  requireElement('#chat-form').addEventListener('submit', event => void handleChatSubmit(event).catch(error => showToast(error.message)))
  requireElement('#modal-stop-btn').addEventListener('click', async () => {
    if (!state.modalTicketId) {
      return
    }
    await apiFetch(`/api/tickets/${encodeURIComponent(state.modalTicketId)}/stop`, { method: 'POST', body: '{}' })
    showToast(t('toast.stopped'))
    closeTicketModal()
    await refreshOverview()
  })
  requireElement('#modal-retry-btn').addEventListener('click', async () => {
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
      state.overview = /** @type {OverviewSnapshot} */ (JSON.parse(event.data))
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
