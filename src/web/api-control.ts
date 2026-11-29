import type { BusClient } from '../bus/client.ts'
import type { Goal, GoalStatus } from '../core/index.ts'
import type { GoalCascadeResult, PolicyConfig, SourceRecord, VersionEntry } from '../store/index.ts'
import { sendLocalMessage } from '../bus/local-chat.ts'
import { ApiError } from './http-utilities.ts'

const VALID_GOAL_STATUSES = new Set<GoalStatus>(['active', 'paused', 'achieved', 'cancelled'])

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ApiError(400, 'badRequest', `${field} is required`)
  }
  return value.trim()
}

export async function listGoals(client: BusClient): Promise<{ items: Goal[] }> {
  return client.listGoals()
}

export async function createGoal(
  client: BusClient,
  body: Record<string, unknown>,
): Promise<Goal> {
  const title = requireNonEmptyString(body.title, 'title')
  const slug = typeof body.slug === 'string' && body.slug.trim() !== '' ? body.slug.trim() : undefined
  const id = typeof body.id === 'string' && body.id.trim() !== '' ? body.id.trim() : undefined
  return client.createGoal({ title, slug, id })
}

export async function updateGoalStatus(
  client: BusClient,
  goalId: string,
  body: Record<string, unknown>,
): Promise<GoalCascadeResult> {
  const status = body.status
  if (typeof status !== 'string' || !VALID_GOAL_STATUSES.has(status as GoalStatus)) {
    throw new ApiError(400, 'badRequest', 'status must be active, paused, achieved, or cancelled')
  }
  const reason = typeof body.reason === 'string' && body.reason.trim() !== '' ? body.reason.trim() : undefined
  return client.updateGoalStatus(goalId, status as GoalStatus, reason)
}

export async function getPolicy(client: BusClient): Promise<{
  current: VersionEntry<PolicyConfig> | null
  history: VersionEntry<PolicyConfig>[]
}> {
  const [current, versions] = await Promise.all([
    client.rpc<VersionEntry<PolicyConfig> | null>({ method: 'query', target: 'policy' }),
    client.rpc<{ policy: VersionEntry<PolicyConfig>[] }>({ method: 'query', target: 'versions', limit: 20 }),
  ])
  return { current, history: versions.policy }
}

export async function updatePolicy(
  client: BusClient,
  body: Record<string, unknown>,
): Promise<VersionEntry<PolicyConfig>> {
  const rawPatch = body.policy !== undefined && typeof body.policy === 'object' && body.policy !== null && !Array.isArray(body.policy)
    ? (body.policy as Record<string, unknown>)
    : body
  return client.rpc<VersionEntry<PolicyConfig>>({
    method: 'configure',
    target: 'policy',
    policy: rawPatch,
    actor: 'web:owner',
  })
}

export async function rollbackPolicy(
  client: BusClient,
  body: Record<string, unknown>,
): Promise<VersionEntry<PolicyConfig>> {
  const revision = body.revision
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0) {
    throw new ApiError(400, 'badRequest', 'revision must be a positive integer')
  }
  const versions = await client.rpc<{ policy: VersionEntry<PolicyConfig>[] }>({
    method: 'query',
    target: 'versions',
    limit: 200,
  })
  const target = versions.policy.find(entry => entry.revision === revision)
  if (!target) {
    throw new ApiError(404, 'notFound', `Unknown policy revision: ${revision}`)
  }
  return client.rpc<VersionEntry<PolicyConfig>>({
    method: 'configure',
    target: 'policy',
    policy: target.value,
    replace: true,
    actor: `web:rollback:${revision}`,
  })
}

export async function listSources(client: BusClient): Promise<{ items: SourceRecord[] }> {
  return client.rpc<{ items: SourceRecord[] }>({ method: 'query', target: 'sources' })
}

export async function getPluginPanels(client: BusClient): Promise<{ panels: unknown[] }> {
  return client.rpc<{ panels: unknown[] }>({ method: 'query', target: 'pluginPanels' })
}

export async function toggleSource(
  client: BusClient,
  sourceId: string,
  body: Record<string, unknown>,
): Promise<{ ok: true, source: SourceRecord }> {
  const { items } = await listSources(client)
  const existing = items.find(source => source.id === sourceId)
  if (!existing) {
    throw new ApiError(404, 'notFound', `Unknown source: ${sourceId}`)
  }
  const isNextEnabled = typeof body.enabled === 'boolean' ? body.enabled : !existing.enabled
  return client.rpc<{ ok: true, source: SourceRecord }>({
    method: 'configure',
    target: 'source',
    source: { ...existing, enabled: isNextEnabled },
    actor: 'web:owner',
  })
}

export async function sendChat(
  client: BusClient,
  body: Record<string, unknown>,
): Promise<{ triggerId: string, thread: string, replies: string[] }> {
  const text = requireNonEmptyString(body.text, 'text')
  const threadId = typeof body.thread === 'string' && body.thread.trim() !== ''
    ? body.thread.trim()
    : 'web-main'
  const defaultWaitMs = body.wait === false ? 0 : 30_000
  const waitTimeoutMs = typeof body.waitTimeoutMs === 'number' && Number.isFinite(body.waitTimeoutMs)
    ? Math.max(0, body.waitTimeoutMs)
    : defaultWaitMs
  const result = await sendLocalMessage(client, text, {
    threadId,
    waitTimeoutMs,
    actorId: 'web:owner',
    actorName: 'Owner',
    bindThread: false,
  })
  return { ...result, thread: threadId }
}
