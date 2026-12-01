import type { BusClient } from '../bus/client.ts'
import type { GoalStatus, Ticket } from '../core/index.ts'
import type { McpToolName } from '../shared/permissions.ts'
import { z } from 'zod'
import {
  ChannelRefSchema as ChannelReferenceSchema,
  DecisionOutcomeSchema,
  ThreadRefSchema as ThreadReferenceSchema,
} from '../bus/protocol.ts'
import { isMcpToolAllowed } from '../shared/permissions.ts'
import { SourceRecordSchema } from '../store/index.ts'

export type { McpRole } from '../shared/permissions.ts'

export interface McpToolDefinition<TArguments = unknown> {
  name: string
  description: string
  schema: z.ZodType<TArguments>
  inputSchema: Record<string, unknown>
  handler: (arguments_: TArguments) => Promise<unknown>
}

interface BuiltinMcpToolDefinition<TArguments = unknown> extends McpToolDefinition<TArguments> {
  name: McpToolName
}

export type McpBusClientPort = Pick<BusClient, 'rpc'>

export interface CreateMcpToolsOptions {
  client: McpBusClientPort
  role?: string
  ticketId?: string
}

const RouteArgumentsSchema = z.object({
  triggerId: z.string().min(1),
  outcome: DecisionOutcomeSchema.optional(),
  attachTicketId: z.string().min(1).optional(),
  note: z.string().optional(),
})

const ReplyArgumentsSchema = z.object({
  ticketId: z.string().min(1).optional(),
  channel: ChannelReferenceSchema.optional(),
  purpose: z.enum(['direct_reply', 'ack', 'attention', 'result', 'proactive']),
  text: z.string(),
  idempotencyKey: z.string().optional(),
})

const AckArgumentsSchema = z.object({
  ticketId: z.string().min(1).optional(),
  triggerId: z.string().min(1),
  text: z.string(),
})

const ReportTicketRequestSchema = z.object({
  title: z.string().min(1),
  scope: z.string().min(1),
  driver: z.string().optional(),
  model: z.string().optional(),
  reason: z.string().optional(),
})

const ReportArgumentsSchema = z.object({
  ticketId: z.string().min(1).optional(),
  state: z.enum(['progress', 'waiting', 'attention', 'ready', 'blocked', 'failed', 'dropped']),
  summary: z.string().default(''),
  question: z.string().optional(),
  silent: z.boolean().optional(),
  notify: z.boolean().optional(),
  requestTicket: ReportTicketRequestSchema.optional(),
  wakeAt: z.string().optional().describe('ISO time to be woken up again. Only valid with state "waiting".'),
  wakeInSec: z.number().int().min(1).max(604_800).optional().describe('Seconds until Famlr wakes you up again. Only valid with state "waiting".'),
  at: z.string().optional(),
})

function resolveReportWakeAt(arguments_: { wakeAt?: string, wakeInSec?: number }): string | undefined {
  if (arguments_.wakeInSec !== undefined) {
    return new Date(Date.now() + arguments_.wakeInSec * 1000).toISOString()
  }
  return arguments_.wakeAt
}

const SubscriptionArgumentsSchema = z.object({
  action: z.enum(['unsubscribe', 'followForContext', 'markUnrelated', 'handback']),
  ticketId: z.string().optional(),
  threadKey: z.string().optional(),
  thread: ThreadReferenceSchema.optional(),
  triggerId: z.string().optional(),
  reason: z.string().optional(),
})

const QueryArgumentsSchema = z.object({
  target: z.enum([
    'tickets',
    'triggers',
    'decisions',
    'threads',
    'ticket',
    'sources',
    'policy',
    'outbox',
    'versions',
  ]),
  id: z.string().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().nonnegative().optional(),
  ended: z.boolean().optional(),
  source: z.string().optional(),
  threadId: z.string().min(1).optional(),
  threadKey: z.string().optional(),
  channelKey: z.string().min(1).optional(),
})

const ConfigureArgumentsSchema = z.object({
  target: z.enum(['policy', 'source', 'deleteSource']),
  policy: z.record(z.string(), z.unknown()).optional(),
  source: SourceRecordSchema.optional(),
  id: z.string().optional(),
  actor: z.string().optional(),
  reason: z.string().optional(),
})

const GoalArgumentsSchema = z.object({
  action: z.enum(['create', 'list', 'get', 'pause', 'resume', 'achieve', 'cancel']),
  id: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  status: z.enum(['active', 'paused', 'achieved', 'cancelled']).optional(),
  channel: ChannelReferenceSchema.optional(),
  reason: z.string().optional(),
})

const DispatchArgumentsSchema = z.object({
  action: z.enum(['create', 'followup']),
  title: z.string().min(1).optional(),
  scope: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  parentTicketId: z.string().min(1).optional(),
  goalId: z.string().min(1).optional(),
  ticketId: z.string().min(1).optional(),
  text: z.string().min(1).optional(),
  driver: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  channel: ChannelReferenceSchema.optional(),
})

const GOAL_STATUS_BY_ACTION: Readonly<Record<'pause' | 'resume' | 'achieve' | 'cancel', GoalStatus>> = {
  pause: 'paused',
  resume: 'active',
  achieve: 'achieved',
  cancel: 'cancelled',
}

function normalizeAdditionalProperties(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return sanitizeSchemaNode(value)
  }
  const recordValue = value as Record<string, unknown>
  return Object.keys(recordValue).length === 0 ? true : sanitizeSchemaNode(recordValue)
}

function normalizeSchemaEntry(key: string, value: unknown): [string, unknown] | undefined {
  if (key === '$schema' || key === 'propertyNames') {
    return undefined
  }
  if (key === 'const') {
    return ['enum', [value]]
  }
  if (key === 'exclusiveMinimum' && typeof value === 'number') {
    return ['minimum', value + 1]
  }
  if (key === 'additionalProperties') {
    return ['additionalProperties', normalizeAdditionalProperties(value)]
  }
  return [key, sanitizeSchemaNode(value)]
}

function sanitizeSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(item => sanitizeSchemaNode(item))
  }
  if (typeof node !== 'object' || node === null) {
    return node
  }
  const record = node as Record<string, unknown>
  if (Object.keys(record).length === 0) {
    return { description: 'Arbitrary JSON value' }
  }
  const output: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    const normalized = normalizeSchemaEntry(key, value)
    if (normalized !== undefined) {
      output[normalized[0]] = normalized[1]
    }
  }
  return output
}

/**
 * Converts a Zod schema into a strict Draft-07 compatible JSON Schema accepted by all
 * MCP clients and LLM function-calling validators (Claude, Codex/OpenAI, Gemini/agy, pi, dsh, traex).
 */
export function toMcpInputSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, { target: 'draft-7' })
  return sanitizeSchemaNode(raw) as Record<string, unknown>
}

function defineTool<TArguments>(definition: {
  name: McpToolName
  description: string
  schema: z.ZodType<TArguments>
  handler: (arguments_: TArguments) => Promise<unknown>
}): BuiltinMcpToolDefinition<TArguments> {
  return {
    name: definition.name,
    description: definition.description,
    schema: definition.schema,
    inputSchema: toMcpInputSchema(definition.schema),
    handler: definition.handler,
  }
}

function resolveTicketId(options: {
  explicit: string | undefined
  defaultTicketId: string | undefined
  toolName: string
  isPinned: boolean
}): string {
  const { explicit, defaultTicketId, toolName, isPinned } = options
  if (isPinned && defaultTicketId !== undefined && explicit !== undefined && explicit !== defaultTicketId) {
    throw new Error(`${toolName} ticketId "${explicit}" does not match pinned ticket "${defaultTicketId}"`)
  }
  const resolved = explicit ?? defaultTicketId
  if (resolved === undefined || resolved === '') {
    throw new Error(`${toolName} requires ticketId (pass explicitly or set FAMLR_TICKET_ID)`)
  }
  return resolved
}

function createReplyTool(client: McpBusClientPort, defaultTicketId: string | undefined): BuiltinMcpToolDefinition {
  return defineTool({
    name: 'famlr_reply',
    description: 'Send an outbound reply through DurableOutbox (resolving channel from ticket if omitted).',
    schema: ReplyArgumentsSchema,
    handler: async (arguments_) => {
      const ticketId = arguments_.ticketId ?? defaultTicketId
      let channel = arguments_.channel
      if (!channel) {
        if (ticketId === undefined || ticketId === '') {
          throw new Error('famlr_reply requires channel or ticketId')
        }
        const ticket = await client.rpc<Ticket>({
          method: 'query',
          target: 'ticket',
          id: ticketId,
        })
        if (ticket.channels.length === 0) {
          throw new Error(`Ticket ${ticketId} has no bound channel; pass channel explicitly`)
        }
        channel = ticket.channels[0]
      }
      return client.rpc({
        method: 'reply',
        request: {
          ticketId,
          channel,
          purpose: arguments_.purpose,
          text: arguments_.text,
          idempotencyKey: arguments_.idempotencyKey,
        },
      })
    },
  }) as BuiltinMcpToolDefinition
}

function createTicketActionTools(
  client: McpBusClientPort,
  defaultTicketId: string | undefined,
  isExecutor: boolean,
): BuiltinMcpToolDefinition[] {
  return [
    defineTool({
      name: 'famlr_route',
      description: 'Route a trigger via a decision (accept, direct_reply, stop, ignore, unavailable) or attach it to an existing ticket.',
      schema: RouteArgumentsSchema,
      handler: async arguments_ =>
        client.rpc({
          method: 'route',
          triggerId: arguments_.triggerId,
          outcome: arguments_.outcome,
          attachTicketId: arguments_.attachTicketId,
          note: arguments_.note,
        }),
    }),
    createReplyTool(client, defaultTicketId),
    defineTool({
      name: 'famlr_ack',
      description: 'Acknowledge a trigger on a ticket and send an ack message to its channel.',
      schema: AckArgumentsSchema,
      handler: async arguments_ =>
        client.rpc({
          method: 'ack',
          ticketId: resolveTicketId({ explicit: arguments_.ticketId, defaultTicketId, toolName: 'famlr_ack', isPinned: isExecutor }),
          triggerId: arguments_.triggerId,
          text: arguments_.text,
        }),
    }),
    createReportTool(client, defaultTicketId, isExecutor),
  ] as BuiltinMcpToolDefinition[]
}

function createReportTool(
  client: McpBusClientPort,
  defaultTicketId: string | undefined,
  isExecutor: boolean,
): BuiltinMcpToolDefinition {
  return defineTool({
    name: 'famlr_report',
    description: 'Report worker assignment progress or terminal/attention state for a ticket.',
    schema: ReportArgumentsSchema,
    handler: async (arguments_) => {
      const wakeAt = resolveReportWakeAt(arguments_)
      const updated = await client.rpc<Ticket>({
        method: 'report',
        ticketId: resolveTicketId({ explicit: arguments_.ticketId, defaultTicketId, toolName: 'famlr_report', isPinned: isExecutor }),
        report: {
          state: arguments_.state,
          summary: arguments_.summary,
          question: arguments_.question,
          ...(arguments_.silent !== undefined && { silent: arguments_.silent }),
          ...(arguments_.notify !== undefined && { notify: arguments_.notify }),
          ...(arguments_.requestTicket !== undefined && { requestTicket: arguments_.requestTicket }),
          ...(wakeAt !== undefined && { wakeAt }),
          at: arguments_.at ?? new Date().toISOString(),
        },
      })
      return {
        ok: true,
        ticketId: updated.id,
        state: arguments_.state,
        ...(updated.wakeup?.reason === 'self' && { wakeAt: updated.wakeup.at }),
        ...(updated.ended !== undefined && { ended: updated.ended }),
      }
    },
  }) as BuiltinMcpToolDefinition
}

function createSubscriptionTool(options: {
  client: McpBusClientPort
  defaultTicketId: string | undefined
  isExecutor: boolean
}): BuiltinMcpToolDefinition {
  const { client, defaultTicketId, isExecutor } = options
  return defineTool({
    name: 'famlr_subscription',
    description: 'Manage thread/ticket subscriptions (unsubscribe, followForContext, markUnrelated, handback).',
    schema: SubscriptionArgumentsSchema,
    handler: async (arguments_) => {
      if (isExecutor && arguments_.action === 'unsubscribe') {
        throw new Error('Executor role is not allowed to call famlr_subscription with action "unsubscribe"')
      }
      if (
        isExecutor
        && defaultTicketId !== undefined
        && arguments_.ticketId !== undefined
        && arguments_.ticketId !== defaultTicketId
      ) {
        throw new Error(`famlr_subscription ticketId "${arguments_.ticketId}" does not match pinned ticket "${defaultTicketId}"`)
      }
      return client.rpc({
        method: 'subscription',
        action: arguments_.action,
        ticketId: arguments_.ticketId ?? defaultTicketId,
        threadKey: arguments_.threadKey,
        thread: arguments_.thread,
        triggerId: arguments_.triggerId,
        reason: arguments_.reason,
      })
    },
  }) as BuiltinMcpToolDefinition
}

function createManagementTools(options: {
  client: McpBusClientPort
  defaultTicketId: string | undefined
  defaultActor: string
  isExecutor: boolean
}): BuiltinMcpToolDefinition[] {
  const { client, defaultTicketId, defaultActor, isExecutor } = options
  return [
    createSubscriptionTool({ client, defaultTicketId, isExecutor }),
    defineTool({
      name: 'famlr_query',
      description: 'Query tickets, triggers, decisions, threads, sources, or policy from the daemon store.',
      schema: QueryArgumentsSchema,
      handler: async arguments_ =>
        client.rpc({
          method: 'query',
          target: arguments_.target,
          id: arguments_.id,
          limit: arguments_.limit,
          offset: arguments_.offset,
          ended: arguments_.ended,
          source: arguments_.source,
          threadId: arguments_.threadId,
          threadKey: arguments_.threadKey,
          channelKey: arguments_.channelKey,
        }),
    }),
    defineTool({
      name: 'famlr_configure',
      description: 'Configure daemon policy or source registrations.',
      schema: ConfigureArgumentsSchema,
      handler: async arguments_ =>
        client.rpc({
          method: 'configure',
          target: arguments_.target,
          policy: arguments_.policy,
          source: arguments_.source,
          id: arguments_.id,
          actor: arguments_.actor ?? defaultActor,
          reason: arguments_.reason,
        }),
    }),
  ] as BuiltinMcpToolDefinition[]
}

function createGoalTool(client: McpBusClientPort): BuiltinMcpToolDefinition {
  return defineTool({
    name: 'famlr_goal',
    description: 'Create, inspect, pause, resume, achieve, or cancel a long-running Goal (with atomic cascade).',
    schema: GoalArgumentsSchema,
    handler: async (arguments_) => {
      const nextStatus = Object.hasOwn(GOAL_STATUS_BY_ACTION, arguments_.action)
        ? GOAL_STATUS_BY_ACTION[arguments_.action as keyof typeof GOAL_STATUS_BY_ACTION]
        : undefined
      if (nextStatus !== undefined) {
        return client.rpc({
          method: 'goals',
          action: 'updateStatus',
          id: arguments_.id,
          slug: arguments_.slug,
          status: nextStatus,
          reason: arguments_.reason,
        })
      }
      return client.rpc({
        method: 'goals',
        action: arguments_.action as 'create' | 'list' | 'get',
        id: arguments_.id,
        slug: arguments_.slug,
        title: arguments_.title,
        status: arguments_.status,
        channel: arguments_.channel,
      })
    },
  }) as BuiltinMcpToolDefinition
}

/**
 * Builds the famlr_* MCP tools forwarding RPCs over BusClient, enforcing role-based
 * least privilege through the shared `MCP_TOOL_ACCESS_MATRIX`.
 */
export function createMcpTools(options: CreateMcpToolsOptions): McpToolDefinition[] {
  const { client } = options
  const isExecutor = options.role === 'executor'
  const defaultTicketId = options.ticketId !== undefined && options.ticketId !== '' ? options.ticketId : undefined
  const defaultActor = options.role !== undefined && options.role !== '' ? `mcp:${options.role}` : 'mcp'

  const allTools: BuiltinMcpToolDefinition[] = [
    ...createTicketActionTools(client, defaultTicketId, isExecutor),
    ...createManagementTools({ client, defaultTicketId, defaultActor, isExecutor }),
    createGoalTool(client),
    defineTool({
      name: 'famlr_dispatch',
      description: 'Autonomously create a child/standalone Ticket or send a follow-up to an open/ready Ticket without an inbound triggerId.',
      schema: DispatchArgumentsSchema,
      handler: async arguments_ =>
        client.rpc({
          method: 'dispatch',
          action: arguments_.action,
          title: arguments_.title,
          scope: arguments_.scope,
          slug: arguments_.slug,
          parentTicketId: arguments_.parentTicketId,
          goalId: arguments_.goalId,
          ticketId: arguments_.ticketId,
          text: arguments_.text,
          driver: arguments_.driver,
          model: arguments_.model,
          channel: arguments_.channel,
        }),
    }) as BuiltinMcpToolDefinition,
  ]

  return allTools.filter(tool => isMcpToolAllowed(tool.name, options.role))
}
