import type { Goal, Ticket } from '../../web/src/types.ts'
import { describe, expect, it } from 'vitest'
import {
  formatCardSummary,
  formatCardTitle,
  formatGoalInboxSummary,
  formatInboxStepText,
  formatSourceLabel,
  sanitizeUserText,
  truncateText,
} from '../../web/src/card-format.ts'
import { translate } from '../../web/src/i18n.ts'

function t(key: Parameters<typeof translate>[1], parameters?: Record<string, string | number>): string {
  return translate('en', key, parameters)
}

describe('card-format helpers', () => {
  it('strips internal IDs, protocol headers, and host paths', () => {
    const raw = [
      '[FAMLR WORKER INPUTS]',
      'ticketId: tkt_12345',
      'assignmentId: asg_abc999',
      'chatId: oc_2bdc32e193061838f28dcbadb9d7fe85',
      'Target repo: /data00/home/hehanlin.lq/code/famlr',
      '**Deploy** `service` for cron_mobile_adv_1 and local-12345678-1234-1234-1234-123456789012',
    ].join('\n')
    const cleaned = sanitizeUserText(raw)
    expect(cleaned).not.toContain('tkt_12345')
    expect(cleaned).not.toContain('asg_abc999')
    expect(cleaned).not.toContain('oc_2bdc32e193061838f28dcbadb9d7fe85')
    expect(cleaned).not.toContain('/data00/')
    expect(cleaned).not.toContain('FAMLR WORKER INPUTS')
    expect(cleaned).not.toContain('cron_mobile_adv_1')
    expect(cleaned).toContain('Deploy service for and')
  })

  it('formats source labels and truncates long strings cleanly', () => {
    expect(formatSourceLabel('feishu', t)).toBe('Feishu')
    expect(formatSourceLabel('cron', t)).toBe('Cron')
    expect(formatSourceLabel('local', t)).toBe('Local')
    expect(formatSourceLabel('telemetry', t)).toBe('Telemetry')
    expect(formatSourceLabel('custom', t)).toBe('custom')
    expect(truncateText('hello world', 20)).toBe('hello world')
    expect(truncateText('hello world from famlr', 10)).toBe('hello wor…')
  })

  it('formats ticket titles, summaries, and fallbacks without leaking ticket.id', () => {
    const ticket: Ticket = {
      id: 'tkt_secret_99',
      title: 'Fix oc_2bdc32e193061838f28dcbadb9d7fe85 issue',
      scope: '[FAMLR WORKER INPUTS]\nticketId: tkt_secret_99',
      attention: { question: 'Approve release for tkt_secret_99?' },
      assignments: [{ driver: 'claude', report: { state: 'attention', summary: 'Blocked on approval' } }],
    }
    expect(formatCardTitle(ticket.title, 'Fallback')).toBe('Fix issue')
    expect(formatCardTitle('tkt_secret_99', 'Fallback')).toBe('Fallback')
    expect(formatCardSummary(ticket, t)).toBe('Approve release for ?')

    const emptyTicket: Ticket = {
      id: 'tkt_only_id',
      title: 'Empty',
      scope: 'ticketId: tkt_only_id',
    }
    expect(formatCardSummary(emptyTicket, t)).toBe('Processing in background')
  })

  it('formats goal inbox summary and timeline steps', () => {
    const goal: Goal = {
      id: 'goal_1',
      slug: 'internal-slug',
      title: 'Keep service healthy',
      status: 'paused',
      wikiPath: 'wiki/goals/internal-slug.md',
      consecutiveFailures: 3,
    }
    expect(formatGoalInboxSummary(goal, t)).toBe('3 consecutive failures')
    expect(formatInboxStepText('Checked /data00/home/user/repo for tkt_1')).toBe('Checked for')
    expect(formatInboxStepText(undefined)).toBe('')
  })
})
