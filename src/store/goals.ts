import type { Goal, GoalStatus } from '../core/index.ts'
import type { SourceRecord } from './policy.ts'
import type { SqliteStore } from './store.ts'
import { GoalStatusValue } from '../shared/constants.ts'
import { asRecord } from '../shared/json.ts'

export interface GoalCascadeResult {
  goal: Goal
  disabledCronJobs: string[]
  disabledSources: string[]
  stoppedTicketIds: string[]
}

function getLinkedGoalId(record: Record<string, unknown>): string | undefined {
  if (typeof record.goalId === 'string' && record.goalId !== '') {
    return record.goalId
  }
  const meta = asRecord(record.meta)
  if (meta && typeof meta.goalId === 'string' && meta.goalId !== '') {
    return meta.goalId
  }
  return undefined
}

function disableLinkedCronJobs(store: SqliteStore, goalId: string): string[] {
  const cron = store.sources.get('cron')
  if (!cron || !Array.isArray(cron.config.jobs)) {
    return []
  }
  const rawJobs = cron.config.jobs as unknown[]
  const disabledIds: string[] = []
  const nextJobs = rawJobs.map((job): unknown => {
    const jobRecord = asRecord(job)
    if (!jobRecord || getLinkedGoalId(jobRecord) !== goalId || jobRecord.enabled === false) {
      return job
    }
    if (typeof jobRecord.id === 'string') {
      disabledIds.push(jobRecord.id)
    }
    return { ...jobRecord, enabled: false }
  })
  if (disabledIds.length === 0) {
    return []
  }
  store.sources.save({
    ...cron,
    config: { ...cron.config, jobs: nextJobs },
  })
  return disabledIds
}

function isSourceLinkedToGoal(source: SourceRecord, goalId: string): boolean {
  return source.id !== 'cron' && source.enabled && getLinkedGoalId(source.config) === goalId
}

function disableLinkedCustomSources(store: SqliteStore, goalId: string): string[] {
  const disabledIds: string[] = []
  for (const source of store.sources.list()) {
    if (!isSourceLinkedToGoal(source, goalId)) {
      continue
    }
    store.sources.save({ ...source, enabled: false })
    disabledIds.push(source.id)
  }
  return disabledIds
}

/**
 * Disables all cron jobs and custom sources linked to `goalId`.
 */
export function cascadeDisableGoalSources(
  store: SqliteStore,
  goalId: string,
  actor: string,
): { disabledCronJobs: string[], disabledSources: string[] } {
  const disabledCronJobs = disableLinkedCronJobs(store, goalId)
  const disabledSources = disableLinkedCustomSources(store, goalId)
  if (disabledCronJobs.length > 0 || disabledSources.length > 0) {
    store.sourceVersions.save(store.sources.list(), actor)
  }
  return { disabledCronJobs, disabledSources }
}

/**
 * Stops open child tickets in SQLite directly (used when daemon Engine is not running).
 */
export function stopChildTicketsInStore(options: {
  store: SqliteStore
  goalId: string
  reason: string
  nowIso: string
}): string[] {
  const { store, goalId, reason, nowIso } = options
  const stoppedIds: string[] = []
  for (const ticket of store.tickets.list()) {
    if (ticket.goalId !== goalId || ticket.ended !== undefined) {
      continue
    }
    const nextAssignments = ticket.assignments.map(assignment =>
      assignment.state === 'queued' || assignment.state === 'running'
        ? {
            ...assignment,
            state: 'cancelled' as const,
            endedAt: nowIso,
            report: assignment.report ?? { state: 'dropped' as const, summary: reason, at: nowIso },
          }
        : assignment,
    )
    store.tickets.save({
      ...ticket,
      assignments: nextAssignments,
      ended: { reason: 'stopped', at: nowIso, byOwner: true },
      updatedAt: nowIso,
    })
    stoppedIds.push(ticket.id)
  }
  return stoppedIds
}

/**
 * Resolves a Goal by ID or slug, throwing if missing.
 */
export function resolveGoalOrThrow(store: SqliteStore, idOrSlug: string): Goal {
  const found = store.goals.get(idOrSlug) ?? store.goals.getBySlug(idOrSlug)
  if (!found) {
    throw new Error(`Unknown goal: ${idOrSlug}`)
  }
  return found
}

/**
 * Builds an updated Goal object for a status transition.
 */
export function buildUpdatedGoalStatus(
  goal: Goal,
  status: GoalStatus,
  nowIso: string,
): Goal {
  const isTerminal = status === GoalStatusValue.Achieved || status === GoalStatusValue.Cancelled
  return {
    ...goal,
    status,
    updatedAt: nowIso,
    ...(isTerminal ? { closedAt: nowIso } : { closedAt: undefined }),
  }
}

/**
 * Applies a Goal status update and cascades to linked sources and child tickets in SQLite.
 */
export function updateGoalStatusOffline(options: {
  store: SqliteStore
  idOrSlug: string
  status: GoalStatus
  reason?: string
}): GoalCascadeResult {
  const { store, idOrSlug, status, reason = `Goal ${status}` } = options
  const nowIso = new Date().toISOString()
  return store.atomic(() => {
    const existing = resolveGoalOrThrow(store, idOrSlug)
    const updated = store.goals.update(buildUpdatedGoalStatus(existing, status, nowIso))
    if (status === 'active') {
      return { goal: updated, disabledCronJobs: [], disabledSources: [], stoppedTicketIds: [] }
    }
    const { disabledCronJobs, disabledSources } = cascadeDisableGoalSources(store, updated.id, 'cli:goal:cascade')
    const stoppedTicketIds = stopChildTicketsInStore({ store, goalId: updated.id, reason, nowIso })
    return { goal: updated, disabledCronJobs, disabledSources, stoppedTicketIds }
  })
}
