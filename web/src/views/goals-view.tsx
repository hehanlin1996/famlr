import type { ReactElement, SyntheticEvent } from 'react'
import type { TranslateFunction } from '../i18n.ts'
import type { Goal, GoalStatusFilter, OverviewData, SourceInfo, Ticket } from '../types.ts'
import { useEffect, useState } from 'react'
import { WebGoalDtoSchema, WebWikiFileReadResponseSchema } from '../../../src/shared/web-contract.ts'
import { apiFetch } from '../api.ts'
import { ticketColumn, ticketDriver } from '../types.ts'

const SPACE_BETWEEN = 'space-between'
const INK_2_VAR = 'var(--ink-2)'
const INK_3_VAR = 'var(--ink-3)'
const FULL_PANEL_STYLE = { maxWidth: 'none', margin: 0 } as const
const HEADER_ROW_STYLE = { display: 'flex', justifyContent: SPACE_BETWEEN, alignItems: 'flex-start', gap: 12, marginBottom: 14, flexWrap: 'wrap' } as const
const META_INK2_STYLE = { fontSize: 12, color: INK_2_VAR } as const
const MUTED_TINY_STYLE = { fontSize: '11.5px', color: INK_3_VAR } as const
const GOAL_FAILURES_KEY = 'goals.failures'

interface GoalsViewProperties {
  overview: OverviewData
  t: TranslateFunction
  onOpenTicket: (ticketId: string) => void
  onRefresh: () => Promise<void>
  onToast: (message: string) => void
}

const GOAL_FILTERS: GoalStatusFilter[] = ['all', 'active', 'paused']

function GoalWikiLayer(properties: Readonly<{
  goal: Goal
  wikiContent: string
  t: TranslateFunction
  onChange: (value: string) => void
  onSave: () => void
}>): ReactElement {
  const { goal, wikiContent, t, onChange, onSave } = properties
  return (
    <div className="layer">
      <div className="panel-hdr">
        <div className="layer-title" style={{ margin: 0 }}>{t('goals.wikiTitle', { path: goal.wikiPath })}</div>
        <button className="btn btn-terra btn-sm" type="button" onClick={onSave}>{t('goals.saveWiki')}</button>
      </div>
      <textarea
        className="code-ta"
        id="goal-wiki-ta"
        style={{ minHeight: 140, background: 'var(--surface)' }}
        value={wikiContent}
        onChange={event => onChange(event.target.value)}
      />
    </div>
  )
}

function GoalProbesLayer(properties: Readonly<{ probes: SourceInfo[], t: TranslateFunction }>): ReactElement {
  const { probes, t } = properties
  return (
    <div className="layer" style={{ marginBottom: 14 }}>
      <div className="layer-title">{t('goals.probesTitle')}</div>
      {probes.length > 0
        ? probes.map(probe => (
            <div key={probe.id} style={{ marginBottom: 6 }}>
              <strong>{probe.id}</strong>
              {` (${probe.schedule ?? probe.kind}) · `}
              <span>{t(probe.enabled ? 'control.enabled' : 'control.disabled')}</span>
            </div>
          ))
        : <div className="empty-note" style={{ padding: 0 }}>{t('goals.noProbe')}</div>}
    </div>
  )
}

function GoalTicketsLayer(properties: Readonly<{
  linkedTickets: Ticket[]
  overview: OverviewData
  t: TranslateFunction
  onOpenTicket: (ticketId: string) => void
}>): ReactElement {
  const { linkedTickets, overview, t, onOpenTicket } = properties
  return (
    <div className="layer" style={{ marginBottom: 14 }}>
      <div className="layer-title">{t('goals.ticketsTitle', { count: linkedTickets.length })}</div>
      {linkedTickets.length > 0
        ? linkedTickets.map(ticket => (
            <div key={ticket.id} className="mini-row" onClick={() => onOpenTicket(ticket.id)}>
              <div>
                <strong>{ticket.id}</strong>
                {` · ${ticket.title}`}
              </div>
              <span style={META_INK2_STYLE}>{`${ticketColumn(ticket)} · ${ticketDriver(ticket, overview)} →`}</span>
            </div>
          ))
        : <div className="empty-note" style={{ padding: 0 }}>{t('goals.noTickets')}</div>}
    </div>
  )
}

function useGoalWikiContent(goal: Goal | undefined): [string, (value: string) => void] {
  const [wikiContent, setWikiContent] = useState('')
  useEffect(() => {
    if (!goal) {
      return
    }
    let isCancelled = false
    void apiFetch(`/api/wiki/file?path=${encodeURIComponent(goal.wikiPath)}`, undefined, WebWikiFileReadResponseSchema)
      .then((file) => {
        if (!isCancelled) {
          setWikiContent(file.content)
        }
      })
      .catch(() => {
        if (!isCancelled) {
          setWikiContent(`# Goal: ${goal.title}\n`)
        }
      })
    return () => {
      isCancelled = true
    }
  }, [goal])
  return [wikiContent, setWikiContent]
}

function GoalDetailPane(properties: Readonly<{
  goal: Goal | undefined
  overview: OverviewData
  t: TranslateFunction
  onOpenTicket: (ticketId: string) => void
  onUpdateStatus: (goalId: string, status: string) => void
  onToast: (message: string) => void
}>): ReactElement {
  const { goal, overview, t, onOpenTicket, onUpdateStatus, onToast } = properties
  const [wikiContent, setWikiContent] = useGoalWikiContent(goal)

  if (!goal) {
    return <div className="panel">{t('goals.empty')}</div>
  }

  const linkedTickets = overview.tickets.filter(ticket => ticket.goalId === goal.id)
  const probes = overview.sources.filter(source => source.config?.goalId === goal.id)
  const handleSaveWiki = (): void => {
    void apiFetch('/api/wiki/file', { method: 'PUT', body: JSON.stringify({ path: goal.wikiPath, content: wikiContent }) })
      .then(() => onToast(t('toast.wikiSaved', { path: goal.wikiPath })))
      .catch((error: unknown) => onToast(error instanceof Error ? error.message : String(error)))
  }

  return (
    <div className="panel" style={FULL_PANEL_STYLE}>
      <div style={HEADER_ROW_STYLE}>
        <div>
          <div style={META_INK2_STYLE}>
            <code>{goal.slug}</code>
            {' · '}
            {t(GOAL_FAILURES_KEY, { count: goal.consecutiveFailures })}
          </div>
          <h2 style={{ margin: '4px 0 0', fontFamily: 'var(--serif)', fontSize: 21, fontWeight: 500 }}>{goal.title}</h2>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {goal.status === 'active'
            ? <button className="btn btn-sm" data-action="pause" type="button" onClick={() => onUpdateStatus(goal.id, 'paused')}>{t('goals.pause')}</button>
            : <button className="btn btn-terra btn-sm" data-action="resume" type="button" onClick={() => onUpdateStatus(goal.id, 'active')}>{t('goals.resume')}</button>}
          <button className="btn btn-sm" data-action="achieve" type="button" onClick={() => onUpdateStatus(goal.id, 'achieved')}>{t('goals.achieve')}</button>
          <button className="btn btn-sm" data-action="cancel" type="button" onClick={() => onUpdateStatus(goal.id, 'cancelled')}>{t('goals.cancel')}</button>
        </div>
      </div>
      <GoalProbesLayer probes={probes} t={t} />
      <GoalTicketsLayer linkedTickets={linkedTickets} overview={overview} t={t} onOpenTicket={onOpenTicket} />
      <GoalWikiLayer goal={goal} wikiContent={wikiContent} t={t} onChange={setWikiContent} onSave={handleSaveWiki} />
    </div>
  )
}

function GoalsListPane(properties: Readonly<{
  filtered: Goal[]
  activeGoalId: string | undefined
  overview: OverviewData
  statusFilter: GoalStatusFilter
  showNewForm: boolean
  newTitle: string
  t: TranslateFunction
  onSelectFilter: (filter: GoalStatusFilter) => void
  onToggleNewForm: () => void
  onChangeNewTitle: (value: string) => void
  onCreateGoal: (event: SyntheticEvent<HTMLFormElement>) => void
  onSelectGoal: (goalId: string) => void
}>): ReactElement {
  const { filtered, activeGoalId, overview, statusFilter, showNewForm, newTitle, t } = properties
  return (
    <div className="split-list">
      <div style={{ display: 'flex', justifyContent: SPACE_BETWEEN, alignItems: 'center', marginBottom: 4, gap: 8, flexWrap: 'wrap' }}>
        <div className="pills">
          {GOAL_FILTERS.map(filter => (
            <button key={filter} className={statusFilter === filter ? 'pill active' : 'pill'} data-filter={filter} type="button" onClick={() => properties.onSelectFilter(filter)}>
              {t(`goals.${filter}`)}
            </button>
          ))}
        </div>
        <button className="btn btn-terra btn-sm" id="create-goal-btn" type="button" onClick={properties.onToggleNewForm}>{t('goals.newBtn')}</button>
      </div>
      {showNewForm && (
        <form id="new-goal-form" style={{ display: 'flex', gap: 6, marginBottom: 6 }} onSubmit={properties.onCreateGoal}>
          <input className="input" name="title" placeholder={t('goals.newPrompt')} value={newTitle} onChange={event => properties.onChangeNewTitle(event.target.value)} />
          <button className="btn btn-terra btn-sm" type="submit">{t('modal.send')}</button>
        </form>
      )}
      {filtered.map((goal) => {
        const linkedCount = overview.tickets.filter(ticket => ticket.goalId === goal.id).length
        const statusColor = goal.status === 'active' ? 'var(--sage)' : 'var(--amber)'
        return (
          <div key={goal.id} className={goal.id === activeGoalId ? 'split-item selected' : 'split-item'} onClick={() => properties.onSelectGoal(goal.id)}>
            <div style={{ display: 'flex', justifyContent: SPACE_BETWEEN, alignItems: 'center', marginBottom: 4 }}>
              <span style={{ fontSize: 12, color: statusColor, fontWeight: 600 }}>{`● ${goal.status}`}</span>
              <span style={MUTED_TINY_STYLE}>{t(GOAL_FAILURES_KEY, { count: goal.consecutiveFailures })}</span>
            </div>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{goal.title}</div>
            <div style={{ fontSize: 12, color: INK_3_VAR }}>{`${goal.slug} · ${t('goals.linkedCount', { count: linkedCount })}`}</div>
          </div>
        )
      })}
    </div>
  )
}

export function GoalsView(properties: Readonly<GoalsViewProperties>): ReactElement {
  const { overview, t, onOpenTicket, onRefresh, onToast } = properties
  const [statusFilter, setStatusFilter] = useState<GoalStatusFilter>('all')
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null)
  const [showNewForm, setShowNewForm] = useState(false)
  const [newTitle, setNewTitle] = useState('')

  const filtered = overview.goals.filter(g => statusFilter === 'all' || g.status === statusFilter)
  const activeGoal = filtered.find(g => g.id === selectedGoalId) ?? filtered[0]

  const handleCreateGoal = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const trimmed = newTitle.trim()
    if (trimmed === '') {
      return
    }
    void apiFetch('/api/goals', { method: 'POST', body: JSON.stringify({ title: trimmed }) }, WebGoalDtoSchema)
      .then(async (created) => {
        setShowNewForm(false)
        setNewTitle('')
        setSelectedGoalId(created.id)
        onToast(t('toast.goalCreated', { id: created.title }))
        await onRefresh()
      })
      .catch((error: unknown) => onToast(error instanceof Error ? error.message : String(error)))
  }

  const handleUpdateStatus = (goalId: string, status: string): void => {
    const goalTitle = overview.goals.find(item => item.id === goalId)?.title ?? goalId
    void apiFetch(`/api/goals/${encodeURIComponent(goalId)}/status`, { method: 'POST', body: JSON.stringify({ status }) })
      .then(async () => {
        onToast(t('toast.goalUpdated', { id: goalTitle, status }))
        await onRefresh()
      })
      .catch((error: unknown) => onToast(error instanceof Error ? error.message : String(error)))
  }

  return (
    <section className="view goals-mode active" id="view-goals">
      <GoalsListPane
        filtered={filtered}
        activeGoalId={activeGoal?.id}
        overview={overview}
        statusFilter={statusFilter}
        showNewForm={showNewForm}
        newTitle={newTitle}
        t={t}
        onSelectFilter={setStatusFilter}
        onToggleNewForm={() => setShowNewForm(previous => !previous)}
        onChangeNewTitle={setNewTitle}
        onCreateGoal={handleCreateGoal}
        onSelectGoal={setSelectedGoalId}
      />
      <div className="split-detail">
        <GoalDetailPane goal={activeGoal} overview={overview} t={t} onOpenTicket={onOpenTicket} onUpdateStatus={handleUpdateStatus} onToast={onToast} />
      </div>
    </section>
  )
}
