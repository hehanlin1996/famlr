import type { ReactElement } from 'react'
import type { TranslateFunction } from '../i18n.ts'
import type { DaemonStatus, Lang, OverviewData, PolicyVersion, ViewId } from '../types.ts'

interface SidebarProperties {
  activeView: ViewId
  isOpen?: boolean
  lang: Lang
  overview: OverviewData
  t: TranslateFunction
  onSelectView: (view: ViewId) => void
  onToggleLang: () => void
  onTogglePause: () => void
}

function resolveSlotCounts(
  daemonStatus: DaemonStatus | null,
  policy: PolicyVersion | null,
): { used: number, max: number } {
  const slots = daemonStatus?.slots ?? {}
  const maxWorkers = policy?.value?.maxWorkers ?? slots.max ?? slots.limit ?? 3
  const used = slots.active ?? slots.used ?? 0
  return { used, max: maxWorkers }
}

function NavButton(properties: Readonly<{
  view: ViewId
  activeView: ViewId
  label: string
  badge?: number
  badgeMuted?: boolean
  onSelect: (view: ViewId) => void
}>): ReactElement {
  const { view, activeView, label, badge, badgeMuted = true, onSelect } = properties
  return (
    <button
      className={activeView === view ? 'nav-btn active' : 'nav-btn'}
      data-view={view}
      type="button"
      onClick={() => onSelect(view)}
    >
      <span>{label}</span>
      {badge !== undefined && (
        <span className={badgeMuted ? 'badge badge-muted' : 'badge'}>{badge}</span>
      )}
    </button>
  )
}

function formatDaemonFooterInfo(
  daemonStatus: DaemonStatus | null,
  policy: PolicyVersion | null,
  t: TranslateFunction,
): { isPaused: boolean, text: string, meta: string } {
  const rev = policy?.revision ?? 0
  const isPaused = policy?.value?.paused === true
  const host = globalThis.location?.host ?? ''
  if (daemonStatus === null) {
    return { isPaused, text: t('daemon.offline'), meta: host }
  }
  const slots = resolveSlotCounts(daemonStatus, policy)
  const text = t(isPaused ? 'daemon.paused' : 'daemon.running', { rev })
  return { isPaused, text, meta: `${host} · ${t('daemon.slots', slots)}` }
}

function DaemonFooter(properties: Readonly<{
  daemonStatus: DaemonStatus | null
  policy: PolicyVersion | null
  t: TranslateFunction
  onTogglePause: () => void
}>): ReactElement {
  const { daemonStatus, policy, t, onTogglePause } = properties
  const { isPaused, text, meta } = formatDaemonFooterInfo(daemonStatus, policy, t)

  return (
    <div className="sidebar-foot">
      <div>
        <span className={isPaused ? 'dot paused' : 'dot'} />
        <span>{text}</span>
      </div>
      <div className="foot-meta">{meta}</div>
      <button className="btn btn-sm" id="pause-btn" type="button" onClick={onTogglePause}>
        {t(isPaused ? 'daemon.resumeBtn' : 'daemon.pauseBtn')}
      </button>
    </div>
  )
}

export function Sidebar(properties: Readonly<SidebarProperties>): ReactElement {
  const { activeView, isOpen = false, lang, overview, t, onSelectView, onToggleLang, onTogglePause } = properties
  const { tickets, goals, policy, daemonStatus, inboxCount } = overview

  return (
    <aside className={isOpen ? 'sidebar open' : 'sidebar'}>
      <div className="brand">
        <div className="mark">f</div>
        <span className="brand-name">famlr</span>
        <button className="lang-btn" id="lang-toggle" type="button" onClick={onToggleLang}>
          {lang === 'zh-CN' ? 'EN' : '中文'}
        </button>
      </div>

      <NavButton view="board" activeView={activeView} label={t('nav.board')} badge={tickets.length} onSelect={onSelectView} />
      <NavButton view="inbox" activeView={activeView} label={t('nav.inbox')} badge={inboxCount} badgeMuted={false} onSelect={onSelectView} />
      <NavButton view="goals" activeView={activeView} label={t('nav.goals')} badge={goals.length} onSelect={onSelectView} />

      <div className="nav-sep">{t('nav.workspace')}</div>
      <NavButton view="chat" activeView={activeView} label={t('nav.chat')} onSelect={onSelectView} />
      <NavButton view="terminals" activeView={activeView} label={t('nav.terminals')} onSelect={onSelectView} />
      <NavButton view="wiki" activeView={activeView} label={t('nav.wiki')} onSelect={onSelectView} />

      <div className="nav-sep">{t('nav.system')}</div>
      <NavButton view="control" activeView={activeView} label={t('nav.control')} onSelect={onSelectView} />
      <NavButton view="logs" activeView={activeView} label={t('nav.logs')} onSelect={onSelectView} />

      <DaemonFooter daemonStatus={daemonStatus} policy={policy} t={t} onTogglePause={onTogglePause} />
    </aside>
  )
}
