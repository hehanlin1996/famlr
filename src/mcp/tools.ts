import { z } from 'zod'
import { BusClient } from '../bus/client.ts'
import {
  ChannelRefSchema,
  DecisionOutcomeSchema,
  ThreadRefSchema,
} from '../bus/protocol.ts'
import type { Ticket } from '../core/index.ts'
import { PolicyConfigSchema, SourceRecordSchema } from '../store/index.ts'

export type McpRole = 'main' | 'executor' | 'cli'

export interface McpToolDefinition<TArgs = unknown> {
  name: string
  description: string
  schema: z.ZodType<TArgs>
  inputSchema: Record<string, unknown>
  handler: (args: TArgs) => Promise<unknown>
}

export interface CreateMcpToolsOptions {
  client: BusClient
  role?: string
  ticketId?: string
}

const RouteArgsSchema = z.object({
  triggerId: z.string().min(1),
  outcome: DecisionOutcomeSchema.optional(),
  attachTicketId: z.string().min(1).optional(),
  note: z.string().optional(),
})

const ReplyArgsSchema = z.object({
  ticketId: z.string().min(1).optional(),
  channel: ChannelRefSchema.optional(),
  purpose: z.enum(['direct_reply', 'ack', 'attention', 'result', 'proactive']),
  text: z.string(),
  idempotencyKey: z.string().optional(),
})

const AckArgsSchema = z.object({
  ticketId: z.string().min(1).optional(),
  triggerId: z.string().min(1),
  text: z.string(),
})

const ReportArgsSchema = z.object({
  ticketId: z.string().min(1).optional(),
  state: z.enum(['progress', 'waiting', 'attention', 'ready', 'blocked', 'failed', 'dropped']),
  summary: z.string().default(''),
  question: z.string().optional(),
  at: z.string().optional(),
})

const SubscriptionArgsSchema = z.object({
  action: z.enum(['unsubscribe', 'followForContext', 'markUnrelated', 'handback']),
  ticketId: z.string().optional(),
  threadKey: z.string().optional(),
  thread: ThreadRefSchema.optional(),
  triggerId: z.string().optional(),
  reason: z.string().optional(),
})

const QueryArgsSchema = z.object({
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
  limit: z.number().int().positive().max(500).optional(),
  offset: z.number().int().nonnegative().optional(),
  ended: z.boolean().optional(),
  source: z.string().optional(),
  threadKey: z.string().optional(),
})

const ConfigureArgsSchema = z.object({
  target: z.enum(['policy', 'source', 'deleteSource']),
  policy: PolicyConfigSchema.partial().optional(),
  source: SourceRecordSchema.optional(),
  id: z.string().optional(),
  actor: z.string().optional(),
  reason: z.string().optional(),
})

function defineTool<TArgs>(
  name: string,
  description: string,
  schema: z.ZodType<TArgs>,
  handler: (args: TArgs) => Promise<unknown>,
): McpToolDefinition<TArgs> {
  return {
    name,
    description,
    schema,
    inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
    handler,
  }
}

function requireTicketId(explicit: string | undefined, defaultTicketId: string | undefined, toolName: string): string {
  const resolved = explicit ?? defaultTicketId
  if (!resolved) {
    throw new Error(`${toolName} requires ticketId (pass explicitly or set FAMLR_TICKET_ID)`)
  }
  return resolved
}

/**
 * Builds the exact 7 famlr_* MCP tools forwarding RPCs over BusClient.
 */
export function createMcpTools(opts: CreateMcpToolsOptions): McpToolDefinition[] {
  const { client } = opts
  const defaultTicketId = opts.ticketId || undefined
  const defaultActor = opts.role ? `mcp:${opts.role}` : 'mcp'

  return [
    defineTool(
      'famlr_route',
      'Route a trigger via a decision (accept, direct_reply, stop, ignore, unavailable) or attach it to an existing ticket.',
      RouteArgsSchema,
      async (args) =>
        client.rpc({
          method: 'route',
          triggerId: args.triggerId,
          outcome: args.outcome,
          attachTicketId: args.attachTicketId,
          note: args.note,
        }),
    ),

    defineTool(
      'famlr_reply',
      'Send an outbound reply through DurableOutbox (resolving channel from ticket if omitted).',
      ReplyArgsSchema,
      async (args) => {
        const ticketId = args.ticketId ?? defaultTicketId
        let channel = args.channel
        if (!channel) {
          if (!ticketId) {
            throw new Error('famlr_reply requires channel or ticketId')
          }
          const ticket = await client.rpc<Ticket>({
            method: 'query',
            target: 'ticket',
            id: ticketId,
          })
          channel = ticket.channels[0]
          if (!channel) {
            throw new Error(`Ticket ${ticketId} has no bound channel; pass channel explicitly`)
          }
        }
        return client.rpc({
          method: 'reply',
          request: {
            ticketId,
            channel,
            purpose: args.purpose,
            text: args.text,
            idempotencyKey: args.idempotencyKey,
          },
        })
      },
    ),

    defineTool(
      'famlr_ack',
      'Acknowledge a trigger on a ticket and send an ack message to its channel.',
      AckArgsSchema,
      async (args) =>
        client.rpc({
          method: 'ack',
          ticketId: requireTicketId(args.ticketId, defaultTicketId, 'famlr_ack'),
          triggerId: args.triggerId,
          text: args.text,
        }),
    ),

    defineTool(
      'famlr_report',
      'Report worker assignment progress or terminal/attention state for a ticket.',
      ReportArgsSchema,
      async (args) =>
        client.rpc({
          method: 'report',
          ticketId: requireTicketId(args.ticketId, defaultTicketId, 'famlr_report'),
          report: {
            state: args.state,
            summary: args.summary,
            question: args.question,
            at: args.at ?? new Date().toISOString(),
          },
        }),
    ),

    defineTool(
      'famlr_subscription',
      'Manage thread/ticket subscriptions (unsubscribe, followForContext, markUnrelated, handback).',
      SubscriptionArgsSchema,
      async (args) =>
        client.rpc({
          method: 'subscription',
          action: args.action,
          ticketId: args.ticketId ?? defaultTicketId,
          threadKey: args.threadKey,
          thread: args.thread,
          triggerId: args.triggerId,
          reason: args.reason,
        }),
    ),

    defineTool(
      'famlr_query',
      'Query tickets, triggers, decisions, threads, sources, or policy from the daemon store.',
      QueryArgsSchema,
      async (args) =>
        client.rpc({
          method: 'query',
          target: args.target,
          id: args.id,
          limit: args.limit,
          offset: args.offset,
          ended: args.ended,
          source: args.source,
          threadKey: args.threadKey,
        }),
    ),

    defineTool(
      'famlr_configure',
      'Configure daemon policy or source registrations.',
      ConfigureArgsSchema,
      async (args) =>
        client.rpc({
          method: 'configure',
          target: args.target,
          policy: args.policy,
          source: args.source,
          id: args.id,
          actor: args.actor ?? defaultActor,
          reason: args.reason,
        }),
    ),
  ] as McpToolDefinition[]
}
