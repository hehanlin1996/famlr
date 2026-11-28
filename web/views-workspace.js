import {
  apiFetch,
  escapeHtml,
  requireElement,
  state,
} from './api.js'
import { t } from './i18n.js'

/**
 * @param {string} text
 * @returns {string} Rendered chat message HTML
 */
function renderChatMessageContent(text) {
  const ticketMatches = Array.from(text.matchAll(/\btkt_[\w-]+\b/g), m => m[0])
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

export function renderChat() {
  const log = requireElement('#chat-log')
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
  const scroll = requireElement('#chat-scroll')
  scroll.scrollTop = scroll.scrollHeight
}

function renderWikiList() {
  requireElement('#wiki-list').innerHTML = state.wikiFiles.map(file =>
    `<div class="wiki-item ${file === state.activeWikiPath ? 'active' : ''}" data-wiki-file="${escapeHtml(file)}">${escapeHtml(file)}</div>`,
  ).join('')
}

/**
 * @param {string} filePath
 */
export async function loadWikiContent(filePath) {
  state.activeWikiPath = filePath
  renderWikiList()
  requireElement('#wiki-name').textContent = filePath
  /**
   * @type {{ content?: string }}
   */
  const data = await apiFetch(`/api/wiki/file?path=${encodeURIComponent(filePath)}`)
  const editor = requireElement('#wiki-editor')
  if (editor instanceof HTMLTextAreaElement) {
    editor.value = data.content ?? ''
  }
}

export async function loadWikiList() {
  /**
   * @type {{ files?: string[] }}
   */
  const data = await apiFetch('/api/wiki')
  state.wikiFiles = data.files ?? []
  if (state.wikiFiles.length === 0) {
    requireElement('#wiki-list').innerHTML = `<div class="empty-note">${escapeHtml(t('wiki.empty'))}</div>`
    requireElement('#wiki-name').textContent = '-'
    const editor = requireElement('#wiki-editor')
    if (editor instanceof HTMLTextAreaElement) {
      editor.value = ''
    }
    return
  }
  if (!state.activeWikiPath || !state.wikiFiles.includes(state.activeWikiPath)) {
    state.activeWikiPath = state.wikiFiles[0]
  }
  renderWikiList()
  await loadWikiContent(state.activeWikiPath)
}

export function renderControl() {
  const { policy, versions, sources } = state.overview
  const config = policy?.value ?? {}
  const rev = policy?.revision ?? 0
  const previousVersion = (versions?.policy ?? []).find(v => v.revision < rev)
  const rollbackRow = previousVersion
    ? `<div class="setting-row"><span>${escapeHtml(t('control.rollback'))}</span><button class="btn btn-sm" id="ctrl-rollback-btn" data-rev="${previousVersion.revision}" type="button">${escapeHtml(t('control.rollbackBtn', { rev: previousVersion.revision }))}</button></div>`
    : ''

  requireElement('#control-area').innerHTML = `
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

export async function loadLogs() {
  /**
   * @type {{ content?: string }}
   */
  const data = await apiFetch(`/api/logs?target=${encodeURIComponent(state.logTarget)}&lines=150`)
  requireElement('#logs-pre').textContent = data.content || t('logs.empty')
}
