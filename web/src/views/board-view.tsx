import type { ReactElement } from 'react'
import type { TranslateFunction } from '../i18n.ts'
import type { BoardColumn, BoardLayout, Goal, OverviewData, Ticket } from '../types.ts'
import { useState } from 'react'
import { formatCardSummary, formatCardTitle, formatSourceLabel, truncateText } from '../card-format.ts'
import { SRC_COLORS, ticketColumn, ticketDriver, ticketSource } from '../types.ts'

interface BoardViewProperties {
  overview: OverviewData
  t: TranslateFunction
  onOpenTicket: (ticketId: string) => void
}

const COLUMNS: BoardColumn[] = ['active', 'attention', 'waiting', 'done']
const SOURCE_OPTIONS: Array<{ value: string, labelKey?: 'board.allSources', fixed?: string }> = [
  { value: 'all', labelKey: 'board.allSources' },
  { value: 'feishu', fixed: 'Feishu' },
  { value: 'cron', fixed: 'Cron' },
  { value: 'local', fixed: 'Local' },
]

const MUTED_DOT_COLOR = 'var(--ink-3)'
const PILL_ACTIVE_CLASS = 'pill active'

function BoardCard(properties: Readonly<{
  ticket: Ticket
  overview: OverviewData
  t: TranslateFunction
  onOpenTicket: (ticketId: string) => void
}>): ReactElement {
  const { ticket, overview, t, onOpenTicket } = properties
  const col = ticketColumn(ticket)
  const source = ticketSource(ticket)
  const color = SRC_COLORS[source] ?? MUTED_DOT_COLOR
  const goal = overview.goals.find(g => g.id === ticket.goalId)
  const footRight = goal ? truncateText(goal.title, 28) : ticketDriver(ticket, overview)
  const titleText = formatCardTitle(ticket.title, t(`board.col.${col}`))
  const summaryText = formatCardSummary(ticket, t)

  return (
    <div
      className={col === 'attention' ? 'card is-attn' : 'card'}
      onClick={() => onOpenTicket(ticket.id)}
    >
      <div className="card-head">
        <span className={col === 'attention' ? 'status-chip is-attn' : 'status-chip'}>
          {t(`board.col.${col}`)}
        </span>
        <span className="card-source">
          <span className="src-dot" style={{ background: color }} />
          {formatSourceLabel(source, t)}
        </span>
      </div>
      <div className="card-title">{titleText}</div>
      <div className="card-status">{summaryText}</div>
      <div className="card-foot">
        <span>{footRight}</span>
      </div>
    </div>
  )
}

function BoardList(properties: Readonly<{
  tickets: Ticket[]
  t: TranslateFunction
  onOpenTicket: (ticketId: string) => void
}>): ReactElement {
  const { tickets, t, onOpenTicket } = properties
  return (
    <div className="list-box">
      {tickets.map((ticket) => {
        const col = ticketColumn(ticket)
        const source = ticketSource(ticket)
        const color = SRC_COLORS[source] ?? MUTED_DOT_COLOR
        return (
          <div key={ticket.id} className="list-row" onClick={() => onOpenTicket(ticket.id)}>
            <div style={{ minWidth: 0 }}>
              <div className="card-title">{formatCardTitle(ticket.title, t(`board.col.${col}`))}</div>
              <div className="card-status">{formatCardSummary(ticket, t)}</div>
            </div>
            <div style={{ fontSize: '12.5px', color: 'var(--ink-2)', whiteSpace: 'nowrap' }}>
              <span className="src-dot" style={{ background: color }} />
              {formatSourceLabel(source, t)}
              {' · '}
              {t(`board.col.${col}`)}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function BoardFiltersBar(properties: Readonly<{
  sourceFilter: string
  goalFilter: string
  layout: BoardLayout
  goals: Goal[]
  t: TranslateFunction
  onChangeSource: (value: string) => void
  onChangeGoal: (value: string) => void
  onChangeLayout: (value: BoardLayout) => void
}>): ReactElement {
  const { sourceFilter, goalFilter, layout, goals, t, onChangeSource, onChangeGoal, onChangeLayout } = properties
  return (
    <div className="board-bar">
      <div className="pills">
        {SOURCE_OPTIONS.map(option => (
          <button
            key={option.value}
            className={sourceFilter === option.value ? PILL_ACTIVE_CLASS : 'pill'}
            type="button"
            onClick={() => onChangeSource(option.value)}
          >
            {option.labelKey ? t(option.labelKey) : option.fixed}
          </button>
        ))}
        <select className="select-clean" id="goal-filter" value={goalFilter} onChange={event => onChangeGoal(event.target.value)}>
          <option value="all">{t('board.allGoals')}</option>
          {goals.map(goal => (
            <option key={goal.id} value={goal.id}>
              {truncateText(goal.title === '' ? goal.slug : goal.title, 36)}
            </option>
          ))}
          <option value="none">{t('board.noGoal')}</option>
        </select>
      </div>
      <div className="pills">
        <button className={layout === 'kanban' ? PILL_ACTIVE_CLASS : 'pill'} type="button" onClick={() => onChangeLayout('kanban')}>
          {t('board.kanban')}
        </button>
        <button className={layout === 'list' ? PILL_ACTIVE_CLASS : 'pill'} type="button" onClick={() => onChangeLayout('list')}>
          {t('board.list')}
        </button>
      </div>
    </div>
  )
}

export function BoardView(properties: Readonly<BoardViewProperties>): ReactElement {
  const { overview, t, onOpenTicket } = properties
  const [sourceFilter, setSourceFilter] = useState<string>('all')
  const [goalFilter, setGoalFilter] = useState<string>('all')
  const [layout, setLayout] = useState<BoardLayout>('kanban')

  const isKnownGoal = overview.goals.some(g => g.id === goalFilter)
  const effectiveGoalFilter = goalFilter === 'none' || isKnownGoal ? goalFilter : 'all'

  const filtered = overview.tickets.filter((ticket) => {
    const isMatchSource = sourceFilter === 'all' || ticketSource(ticket) === sourceFilter
    const isMatchGoal = effectiveGoalFilter === 'all'
      || (effectiveGoalFilter === 'none' ? ticket.goalId === undefined : ticket.goalId === effectiveGoalFilter)
    return isMatchSource && isMatchGoal
  })

  return (
    <section className="view active" id="view-board">
      <BoardFiltersBar
        sourceFilter={sourceFilter}
        goalFilter={effectiveGoalFilter}
        layout={layout}
        goals={overview.goals}
        t={t}
        onChangeSource={setSourceFilter}
        onChangeGoal={setGoalFilter}
        onChangeLayout={setLayout}
      />
      {filtered.length === 0 && <div className="panel empty-note">{t('board.empty')}</div>}
      {filtered.length > 0 && layout === 'list' && <BoardList tickets={filtered} t={t} onOpenTicket={onOpenTicket} />}
      {filtered.length > 0 && layout === 'kanban' && (
        <div className="kanban">
          {COLUMNS.map((colKey) => {
            const items = filtered.filter(ticket => ticketColumn(ticket) === colKey)
            return (
              <div key={colKey} className="col">
                <div className="col-hdr">
                  <span>{t(`board.col.${colKey}`)}</span>
                  <span>{items.length}</span>
                </div>
                {items.map(ticket => (
                  <BoardCard key={ticket.id} ticket={ticket} overview={overview} t={t} onOpenTicket={onOpenTicket} />
                ))}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
