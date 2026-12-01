import type { BusClient } from '../bus/client.ts'
import type { Goal } from '../core/index.ts'
import type { GoalCascadeResult, PolicyConfig, SourceRecord, VersionEntry } from '../store/index.ts'
import { sendLocalMessage } from '../bus/local-chat.ts'
import {
  WebChatSendRequestSchema,
  WebGoalCreateRequestSchema,
  WebGoalStatusUpdateSchema,
  WebPolicyRollbackRequestSchema,
  WebPolicyUpdateRequestSchema,
  WebSourceToggleRequestSchema,
} from '../shared/web-contract.ts'
import { ApiError, parseSchemaBody } from './http-utilities.ts'

export async function listGoals(client: BusClient): Promise<{ items: Goal[] }> {
  return client.listGoals()
}

export async function createGoal(
  client: BusClient,
  body: Record<string, unknown>,
): Promise<Goal> {
  const parsed = WebGoalCreateRequestSchema.parse({
    title: typeof body.title === 'string' ? body.title : '',
    slug: typeof body.slug === 'string' ? body.slug : undefined,
    id: typeof body.id === 'string' ? body.id : undefined,
  })
  return client.createGoal({ title: parsed.title, slug: parsed.slug, id: parsed.id })
}

export async function updateGoalStatus(
  client: BusClient,
  goalId: string,
  body: Record<string, unknown>,
): Promise<GoalCascadeResult> {
  const parsed = WebGoalStatusUpdateSchema.parse(body)
  return client.updateGoalStatus(goalId, parsed.status, parsed.reason)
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
  const validatedPatch = parseSchemaBody(WebPolicyUpdateRequestSchema, rawPatch)
  return client.rpc<VersionEntry<PolicyConfig>>({
    method: 'configure',
    target: 'policy',
    policy: validatedPatch,
    actor: 'web:owner',
  })
}

export async function rollbackPolicy(
  client: BusClient,
  body: Record<string, unknown>,
): Promise<VersionEntry<PolicyConfig>> {
  if (typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision) || body.revision <= 0) {
    throw new ApiError(400, 'badRequest', 'revision must be a positive integer')
  }
  const parsed = WebPolicyRollbackRequestSchema.parse(body)
  const versions = await client.rpc<{ policy: VersionEntry<PolicyConfig>[] }>({
    method: 'query',
    target: 'versions',
    limit: 200,
  })
  const target = versions.policy.find(entry => entry.revision === parsed.revision)
  if (!target) {
    throw new ApiError(404, 'notFound', `Unknown policy revision: ${parsed.revision}`)
  }
  return client.rpc<VersionEntry<PolicyConfig>>({
    method: 'configure',
    target: 'policy',
    policy: target.value,
    replace: true,
    actor: `web:rollback:${parsed.revision}`,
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
  const parsed = WebSourceToggleRequestSchema.parse({
    enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
  })
  const isNextEnabled = parsed.enabled ?? !existing.enabled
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
  const parsed = WebChatSendRequestSchema.parse({
    text: typeof body.text === 'string' ? body.text : '',
    thread: typeof body.thread === 'string' ? body.thread : undefined,
    wait: typeof body.wait === 'boolean' ? body.wait : undefined,
    waitTimeoutMs: typeof body.waitTimeoutMs === 'number' && Number.isFinite(body.waitTimeoutMs)
      ? Math.max(0, body.waitTimeoutMs)
      : undefined,
  })
  const threadId = parsed.thread ?? 'web-main'
  const defaultWaitMs = parsed.wait === false ? 0 : 30_000
  const waitTimeoutMs = parsed.waitTimeoutMs ?? defaultWaitMs
  const result = await sendLocalMessage(client, parsed.text, {
    threadId,
    waitTimeoutMs,
    actorId: 'web:owner',
    actorName: 'Owner',
    bindThread: false,
  })
  return { ...result, thread: threadId }
}
