import type { ReactElement, SyntheticEvent } from 'react'
import type { TranslateFunction } from '../i18n.ts'
import type { OverviewData, Ticket, TicketDetail, TraceEntry } from '../types.ts'
import { useCallback, useEffect, useState } from 'react'
import { WebTicketDetailSchema } from '../../../src/shared/web-contract.ts'
import { apiFetch } from '../api.ts'
import { sanitizeUserText, truncateText } from '../card-format.ts'
import { ticketDriver, ticketOrigin, ticketSummary } from '../types.ts'

interface TicketModalProperties {
  ticketId: string | null
  overview: OverviewData
  t: TranslateFunction
  onClose: () => void
  onOpenTerminal?: (agentName: string) => void
  onRefresh: () => Promise<void>
  onToast: (message: string) => void
}

function formatTriggerTextPreview(rawText: string | undefined): string {
  if (rawText === undefined || rawText.trim() === '') {
    return '(empty)'
  }
  const cleaned = sanitizeUserText(rawText)
  const effective = cleaned === '' ? rawText.replaceAll(/\s+/g, ' ').trim() : cleaned
  return truncateText(effective, 140)
}

export function formatTraceRows(traces: TraceEntry[] | undefined): string[] {
  return (traces ?? []).flatMap((entry) => {
    const triggerAt = entry.trigger.at === '' ? '-' : entry.trigger.at
    const triggerSource = entry.trigger.source === '' ? 'unknown' : entry.trigger.source
    const preview = formatTriggerTextPreview(entry.trigger.text)
    const items = [`• [${triggerAt}] trigger ${triggerSource}: ${preview}`]
    if (entry.decision) {
      const decisionAt = entry.decision.at === '' ? '-' : entry.decision.at
      const decisionKind = entry.decision.kind === '' ? 'unknown' : entry.decision.kind
      items.push(`• [${decisionAt}] decision: ${decisionKind}`)
    }
    return items
  })
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function ModalBody(properties: Readonly<{
  ticket: Ticket
  detail: TicketDetail
  followupText: string
  t: TranslateFunction
  onChangeFollowup: (value: string) => void
  onSubmitFollowup: (event: SyntheticEvent<HTMLFormElement>) => void
}>): ReactElement {
  const { ticket, detail, followupText, t, onChangeFollowup, onSubmitFollowup } = properties
  const traceRows = formatTraceRows(detail.traces)

  return (
    <div className="sheet-body" id="modal-body">
      <div className="layer">
        <div className="layer-title">{t('modal.progress')}</div>
        <div style={{ marginBottom: 10 }}>{ticketSummary(ticket)}</div>
        <form style={{ display: 'flex', gap: 8 }} onSubmit={onSubmitFollowup}>
          <input
            className="input"
            name="text"
            placeholder={t('modal.followupPlaceholder')}
            value={followupText}
            onChange={event => onChangeFollowup(event.target.value)}
          />
          <button className="btn btn-terra btn-sm" type="submit">{t('modal.send')}</button>
        </form>
      </div>
      <div className="layer">
        <div className="layer-title">{t('modal.trace')}</div>
        {traceRows.length > 0
          ? traceRows.map((row, index) => <div key={`${index}-${row.slice(0, 20)}`} style={{ padding: '3px 0' }}>{row}</div>)
          : <div className="empty-note" style={{ padding: 0 }}>{t('modal.noTrace')}</div>}
      </div>
      <details className="layer">
        <summary>{t('modal.tech')}</summary>
        <pre>{detail.terminal ?? t('modal.noTerm')}</pre>
        <pre>{detail.diff ?? t('modal.noDiff')}</pre>
      </details>
    </div>
  )
}

function buildSubtitle(ticket: Ticket | undefined, overview: OverviewData): string {
  if (!ticket) {
    return ''
  }
  const goal = overview.goals.find(g => g.id === ticket.goalId)
  const goalSuffix = goal ? ` · ${goal.title}` : ''
  return `${ticketOrigin(ticket)} · ${ticketDriver(ticket, overview)}${goalSuffix}`
}

function useTicketDetail(ticketId: string | null, onToast: (message: string) => void): {
  detail: TicketDetail | null
  loadDetail: (id: string) => Promise<void>
} {
  const [detail, setDetail] = useState<TicketDetail | null>(null)

  const loadDetail = useCallback(async (id: string): Promise<void> => {
    setDetail(await apiFetch(`/api/tickets/${encodeURIComponent(id)}`, undefined, WebTicketDetailSchema))
  }, [])

  useEffect(() => {
    if (ticketId === null || ticketId === '') {
      setDetail(null)
      return
    }
    void loadDetail(ticketId).catch((error: unknown) => onToast(toErrorMessage(error)))
  }, [ticketId, loadDetail, onToast])

  return { detail, loadDetail }
}

function ModalHeader(properties: Readonly<{
  subtitle: string
  title: string
  canOpenTerminal: boolean
  t: TranslateFunction
  onOpenTerminal?: () => void
  onRetry: () => void
  onStop: () => void
  onClose: () => void
}>): ReactElement {
  const { subtitle, title, canOpenTerminal, t, onOpenTerminal, onRetry, onStop, onClose } = properties
  return (
    <div className="sheet-hdr">
      <div className="modal-meta">
        <div className="modal-sub" id="modal-sub">{subtitle}</div>
        <h2 className="modal-title" id="modal-title">{title}</h2>
      </div>
      <div className="modal-actions">
        {canOpenTerminal && onOpenTerminal && (
          <button className="btn btn-sm" id="modal-terminal-btn" type="button" onClick={onOpenTerminal}>{t('modal.liveTerminal')}</button>
        )}
        <button className="btn btn-sm" id="modal-retry-btn" type="button" onClick={onRetry}>{t('modal.retry')}</button>
        <button className="btn btn-sm" id="modal-stop-btn" type="button" onClick={onStop}>{t('modal.stop')}</button>
        <button className="btn btn-sm" id="modal-close-btn" type="button" onClick={onClose}>{t('modal.close')}</button>
      </div>
    </div>
  )
}

function useTicketActions(options: Readonly<{
  ticketId: string | null
  t: TranslateFunction
  loadDetail: (id: string) => Promise<void>
  onClose: () => void
  onRefresh: () => Promise<void>
  onToast: (message: string) => void
}>): {
  followupText: string
  setFollowupText: (value: string) => void
  runAction: (action: 'stop' | 'retry') => void
  handleFollowup: (event: SyntheticEvent<HTMLFormElement>) => void
} {
  const { ticketId, t, loadDetail, onClose, onRefresh, onToast } = options
  const [followupText, setFollowupText] = useState('')

  const runAction = (action: 'stop' | 'retry'): void => {
    if (ticketId === null || ticketId === '') {
      return
    }
    void apiFetch(`/api/tickets/${encodeURIComponent(ticketId)}/${action}`, { method: 'POST', body: '{}' })
      .then(async () => {
        onToast(t(action === 'stop' ? 'toast.stopped' : 'toast.retried'))
        await (action === 'stop' ? Promise.resolve(onClose()) : loadDetail(ticketId))
        await onRefresh()
      })
      .catch((error: unknown) => onToast(toErrorMessage(error)))
  }

  const handleFollowup = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const trimmed = followupText.trim()
    if (ticketId === null || ticketId === '' || trimmed === '') {
      return
    }
    void apiFetch(`/api/tickets/${encodeURIComponent(ticketId)}/followup`, {
      method: 'POST',
      body: JSON.stringify({ text: trimmed }),
    })
      .then(async () => {
        setFollowupText('')
        onToast(t('toast.replied'))
        await onRefresh()
        await loadDetail(ticketId)
      })
      .catch((error: unknown) => onToast(toErrorMessage(error)))
  }

  return { followupText, setFollowupText, runAction, handleFollowup }
}

export function TicketModal(properties: Readonly<TicketModalProperties>): ReactElement {
  const { ticketId, overview, t, onClose, onOpenTerminal, onRefresh, onToast } = properties
  const { detail, loadDetail } = useTicketDetail(ticketId, onToast)
  const { followupText, setFollowupText, runAction, handleFollowup } = useTicketActions({
    ticketId,
    t,
    loadDetail,
    onClose,
    onRefresh,
    onToast,
  })

  const ticket = detail?.ticket
  const isOpen = ticketId !== null && ticketId !== ''

  return (
    <div
      className={isOpen ? 'modal-bg open' : 'modal-bg'}
      id="ticket-modal"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <div className="sheet">
        <ModalHeader
          subtitle={buildSubtitle(ticket, overview)}
          title={ticket?.title ?? ''}
          canOpenTerminal={ticket !== undefined && ticket.ended === undefined}
          t={t}
          onOpenTerminal={ticket ? () => onOpenTerminal?.(`worker-${ticket.id}`) : undefined}
          onRetry={() => runAction('retry')}
          onStop={() => runAction('stop')}
          onClose={onClose}
        />
        {ticket !== undefined && detail !== null && (
          <ModalBody
            ticket={ticket}
            detail={detail}
            followupText={followupText}
            t={t}
            onChangeFollowup={setFollowupText}
            onSubmitFollowup={handleFollowup}
          />
        )}
      </div>
    </div>
  )
}
