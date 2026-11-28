import type { ReactElement, SyntheticEvent } from 'react'
import type { TranslateFunction } from '../i18n.ts'
import type { Goal, OverviewData, Ticket } from '../types.ts'
import { useState } from 'react'
import { apiFetch } from '../api.ts'
import { ticketColumn, ticketDriver, ticketOrigin, ticketSummary } from '../types.ts'

interface InboxViewProperties {
  overview: OverviewData
  t: TranslateFunction
  onOpenTicket: (ticketId: string) => void
  onRefresh: () => Promise<void>
  onToast: (message: string) => void
}

type InboxEntry
  = | { key: string, kind: 'ticket', item: Ticket }
    | { key: string, kind: 'goal', item: Goal }

function collectInboxEntries(overview: OverviewData): InboxEntry[] {
  const ticketEntries: InboxEntry[] = overview.tickets
    .filter(ticket => ticketColumn(ticket) === 'attention')
    .map(ticket => ({ key: `ticket:${ticket.id}`, kind: 'ticket', item: ticket }))
  const goalEntries: InboxEntry[] = overview.goals
    .filter(goal => goal.status === 'paused')
    .map(goal => ({ key: `goal:${goal.id}`, kind: 'goal', item: goal }))
  return [...ticketEntries, ...goalEntries]
}

function GoalInboxDetail(properties: Readonly<{
  goal: Goal
  t: TranslateFunction
  onResumeGoal: (goalId: string) => void
}>): ReactElement {
  const { goal, t, onResumeGoal } = properties
  return (
    <div className="panel" style={{ maxWidth: 'none', margin: 0 }}>
      <div style={{ fontSize: 12, color: 'var(--red)', fontWeight: 600 }}>
        {t('inbox.goalTag')}
        {' · '}
        {t('goals.failures', { count: goal.consecutiveFailures })}
      </div>
      <h2 style={{ margin: '4px 0 10px', fontFamily: 'var(--serif)', fontSize: 20, fontWeight: 500 }}>
        {goal.title}
      </h2>
      <div className="layer" style={{ marginBottom: 14 }}>
        <div className="layer-title">Slug / Wiki</div>
        <code>{`${goal.slug} · ${goal.wikiPath}`}</code>
      </div>
      <button className="btn btn-terra btn-sm" type="button" onClick={() => onResumeGoal(goal.id)}>
        {t('inbox.resumeGoal')}
      </button>
    </div>
  )
}

function TicketInboxDetail(properties: Readonly<{
  ticket: Ticket
  overview: OverviewData
  t: TranslateFunction
  onOpenTicket: (ticketId: string) => void
  onStopTicket: (ticketId: string) => void
  onFollowup: (ticketId: string, text: string) => Promise<void>
}>): ReactElement {
  const { ticket, overview, t, onOpenTicket, onStopTicket, onFollowup } = properties
  const [replyText, setReplyText] = useState('')
  const inputs = (ticket.inputs ?? []).slice(-6)

  const handleSubmit = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const trimmed = replyText.trim()
    if (trimmed === '') {
      return
    }
    void onFollowup(ticket.id, trimmed).then(() => setReplyText(''))
  }

  return (
    <div className="panel" style={{ maxWidth: 'none', margin: 0 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, marginBottom: 14 }}>
        <div>
          <div style={{ fontSize: 12, color: 'var(--ink-2)' }}>
            {`${ticket.id} · ${ticketOrigin(ticket)} · ${ticketDriver(ticket, overview)}`}
          </div>
          <h2 style={{ margin: '4px 0 0', fontFamily: 'var(--serif)', fontSize: 20, fontWeight: 500 }}>{ticket.title}</h2>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn btn-sm" type="button" onClick={() => onOpenTicket(ticket.id)}>{t('chat.viewTicket')}</button>
          <button className="btn btn-sm" type="button" onClick={() => onStopTicket(ticket.id)}>{t('inbox.stopTicket')}</button>
        </div>
      </div>
      <div className="layer" style={{ marginBottom: 14 }}>
        <div className="layer-title">{t('inbox.reasonTitle')}</div>
        <div style={{ marginBottom: 12, fontSize: 14 }}>{ticketSummary(ticket)}</div>
        <form style={{ display: 'flex', gap: 8 }} onSubmit={handleSubmit}>
          <input className="input" name="text" placeholder={t('inbox.replyPlaceholder')} value={replyText} onChange={event => setReplyText(event.target.value)} />
          <button className="btn btn-terra btn-sm" type="submit">{t('inbox.replyBtn')}</button>
        </form>
      </div>
      <div className="layer">
        <div className="layer-title">{t('inbox.stepsTitle')}</div>
        {inputs.length > 0
          ? inputs.map((inp, index) => <div key={`${index}-${inp.kind}`} style={{ padding: '3px 0' }}>{`• [${inp.kind}] ${inp.text ?? ''}`}</div>)
          : <div className="empty-note">{t('modal.noTrace')}</div>}
      </div>
    </div>
  )
}

function InboxListPane(properties: Readonly<{
  entries: InboxEntry[]
  activeKey: string | undefined
  t: TranslateFunction
  onSelect: (key: string) => void
}>): ReactElement {
  const { entries, activeKey, t, onSelect } = properties
  return (
    <div className="split-list">
      {entries.length === 0 && <div className="empty-note">{t('inbox.emptyList')}</div>}
      {entries.map((entry) => {
        const className = entry.key === activeKey ? 'split-item attn-accent selected' : 'split-item attn-accent'
        if (entry.kind === 'ticket') {
          return (
            <div key={entry.key} className={className} onClick={() => onSelect(entry.key)}>
              <div style={{ fontSize: 12, color: 'var(--terra-hover)', fontWeight: 600, marginBottom: 4 }}>
                {`${t('inbox.ticketTag')} · ${ticketOrigin(entry.item)}`}
              </div>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>{entry.item.title}</div>
              <div style={{ fontSize: '12.5px', color: 'var(--ink-2)' }}>{ticketSummary(entry.item)}</div>
            </div>
          )
        }
        return (
          <div key={entry.key} className={className} onClick={() => onSelect(entry.key)}>
            <div style={{ fontSize: 12, color: 'var(--red)', fontWeight: 600, marginBottom: 4 }}>
              {`${t('inbox.goalTag')} (${entry.item.consecutiveFailures})`}
            </div>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{entry.item.title}</div>
            <div style={{ fontSize: '12.5px', color: 'var(--ink-2)' }}>{entry.item.slug}</div>
          </div>
        )
      })}
    </div>
  )
}

export function InboxView(properties: Readonly<InboxViewProperties>): ReactElement {
  const { overview, t, onOpenTicket, onRefresh, onToast } = properties
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const entries = collectInboxEntries(overview)
  const activeEntry = entries.find(entry => entry.key === selectedKey) ?? entries[0]

  const runAction = async (options: {
    url: string
    body: string
    toastKey: 'toast.stopped' | 'toast.replied' | 'toast.goalUpdated'
    parameters?: Record<string, string>
  }): Promise<void> => {
    try {
      await apiFetch(options.url, { method: 'POST', body: options.body })
      onToast(t(options.toastKey, options.parameters))
      await onRefresh()
    }
    catch (error: unknown) {
      onToast(error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <section className="view inbox-mode active" id="view-inbox">
      <InboxListPane entries={entries} activeKey={activeEntry?.key} t={t} onSelect={setSelectedKey} />
      <div className="split-detail">
        {entries.length === 0 && <div className="panel">{t('inbox.emptyDetail')}</div>}
        {entries.length > 0 && activeEntry.kind === 'goal' && (
          <GoalInboxDetail
            goal={activeEntry.item}
            t={t}
            onResumeGoal={goalId => void runAction({ url: `/api/goals/${encodeURIComponent(goalId)}/status`, body: JSON.stringify({ status: 'active' }), toastKey: 'toast.goalUpdated', parameters: { id: goalId, status: 'active' } })}
          />
        )}
        {entries.length > 0 && activeEntry.kind === 'ticket' && (
          <TicketInboxDetail
            ticket={activeEntry.item}
            overview={overview}
            t={t}
            onOpenTicket={onOpenTicket}
            onStopTicket={ticketId => void runAction({ url: `/api/tickets/${encodeURIComponent(ticketId)}/stop`, body: '{}', toastKey: 'toast.stopped' })}
            onFollowup={async (ticketId, text) => runAction({ url: `/api/tickets/${encodeURIComponent(ticketId)}/followup`, body: JSON.stringify({ text }), toastKey: 'toast.replied' })}
          />
        )}
      </div>
    </section>
  )
}
