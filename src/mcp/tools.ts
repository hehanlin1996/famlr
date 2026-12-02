import type { z } from 'zod'
import type { BusClient } from '../bus/client.ts'
import type { GoalStatus, Ticket } from '../core/index.ts'
import type { McpToolName } from '../shared/permissions.ts'
import { GoalStatusValue } from '../shared/constants.ts'
import { isMcpToolAllowed } from '../shared/permissions.ts'
import { SourceRecordSchema } from '../store/index.ts'
import { toMcpInputSchema } from './schema-utilities.ts'
import {
  CompleteArgumentsSchema,
  ConfigureArgumentsSchema,
  ContextArgumentsSchema,
  DecideCandidateArgumentsSchema,
  DispatchTicketArgumentsSchema,
  FollowupTicketArgumentsSchema,
  GoalArgumentsSchema,
  HandbackArgumentsSchema,
  ProgressArgumentsSchema,
  QueryArgumentsSchema,
  ReplyArgumentsSchema,
  WikiSaveArgumentsSchema,
} from './schemas.ts'

export type { McpRole } from '../shared/permissions.ts'
export { toMcpInputSchema } from './schema-utilities.ts'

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

interface ToolContext {
  client: McpBusClientPort
  defaultTicketId: string | undefined
  defaultActor: string
  isExecutor: boolean
}

type GoalStatusAction = 'pause' | 'resume' | 'achieve' | 'cancel'

const GOAL_STATUS_BY_ACTION: Readonly<Record<GoalStatusAction, GoalStatus>> = {
  pause: GoalStatusValue.Paused,
  resume: GoalStatusValue.Active,
  achieve: GoalStatusValue.Achieved,
  cancel: GoalStatusValue.Cancelled,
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

function createReplyTool(context: ToolContext): BuiltinMcpToolDefinition {
  const { client, defaultTicketId } = context
  return defineTool({
    name: 'famlr_reply',
    description: 'Send an outbound reply (attention, result, or proactive) through DurableOutbox.',
    schema: ReplyArgumentsSchema,
    handler: async (arguments_) => {
      const ticketId = arguments_.ticketId ?? defaultTicketId
      let channel = arguments_.channel
      if (!channel) {
        if (ticketId === undefined || ticketId === '') {
          throw new Error('famlr_reply requires channel or ticketId')
        }
        const ticket = await client.rpc<Ticket>({ method: 'query', target: 'ticket', id: ticketId })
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
          ...(arguments_.attachments !== undefined && { attachments: arguments_.attachments }),
          ...(arguments_.card !== undefined && { card: arguments_.card }),
          ...(arguments_.idempotencyKey !== undefined && { idempotencyKey: arguments_.idempotencyKey }),
        },
      })
    },
  }) as BuiltinMcpToolDefinition
}

function createMainOrchestrationTools(context: ToolContext): BuiltinMcpToolDefinition[] {
  const { client } = context
  return [
    defineTool({
      name: 'famlr_decide_candidate',
      description: 'Decide an active [FAMLR CANDIDATE] evaluation (direct_reply, accept, attach, ignore, stop, or unavailable).',
      schema: DecideCandidateArgumentsSchema,
      handler: async arguments_ =>
        client.rpc({
          method: 'decideCandidate',
          evalId: arguments_.evalId,
          triggerId: arguments_.triggerId,
          decision: arguments_.decision,
        }),
    }),
    defineTool({
      name: 'famlr_dispatch_ticket',
      description: 'Create a standalone or child Ticket without requiring an inbound trigger evaluation.',
      schema: DispatchTicketArgumentsSchema,
      handler: async arguments_ =>
        client.rpc({
          method: 'dispatch',
          action: 'create',
          ...arguments_,
        }),
    }),
    defineTool({
      name: 'famlr_followup_ticket',
      description: 'Send follow-up instructions to an open or ready Ticket.',
      schema: FollowupTicketArgumentsSchema,
      handler: async arguments_ =>
        client.rpc({
          method: 'dispatch',
          action: 'followup',
          ...arguments_,
        }),
    }),
    createReplyTool(context),
  ] as BuiltinMcpToolDefinition[]
}

async function dispatchSourceConfigureAction(
  context: ToolContext,
  arguments_: Extract<
    z.infer<typeof ConfigureArgumentsSchema>,
    { action: 'upsertSource' | 'patchSourceConfig' | 'deleteSource' }
  >,
): Promise<unknown> {
  const { client, defaultActor } = context
  if (arguments_.action === 'upsertSource') {
    const normalizedSource = SourceRecordSchema.parse(arguments_.source)
    return client.rpc({
      method: 'configure',
      target: 'source',
      source: normalizedSource,
      actor: defaultActor,
      approvalId: arguments_.approvalId,
      reason: arguments_.reason,
    })
  }
  if (arguments_.action === 'patchSourceConfig') {
    return client.rpc({
      method: 'configure',
      target: 'patchSourceConfig',
      id: arguments_.sourceId,
      configPatch: arguments_.configPatch,
      title: arguments_.title,
      enabled: arguments_.enabled,
      mode: arguments_.mode,
      modeOverride: arguments_.modeOverride,
      schedule: arguments_.schedule,
      actor: defaultActor,
      reason: arguments_.reason,
    })
  }
  return client.rpc({
    method: 'configure',
    target: 'deleteSource',
    id: arguments_.sourceId,
    actor: defaultActor,
    approvalId: arguments_.approvalId,
    reason: arguments_.reason,
  })
}

async function dispatchConfigureAction(
  context: ToolContext,
  arguments_: z.infer<typeof ConfigureArgumentsSchema>,
): Promise<unknown> {
  const { client, defaultActor } = context
  switch (arguments_.action) {
    case 'patchPolicy': {
      return client.rpc({
        method: 'configure',
        target: 'policy',
        policy: arguments_.policy,
        actor: defaultActor,
        reason: arguments_.reason,
      })
    }
    case 'upsertSource':
    case 'patchSourceConfig':
    case 'deleteSource': {
      return dispatchSourceConfigureAction(context, arguments_)
    }
    case 'unsubscribeThread': {
      return client.rpc({
        method: 'subscription',
        action: 'unsubscribe',
        threadKey: arguments_.threadKey,
        reason: arguments_.reason,
      })
    }
    case 'confirmApproval': {
      return client.rpc({
        method: 'configure',
        target: 'confirmApproval',
        approvalId: arguments_.approvalId,
        actor: defaultActor,
        reason: arguments_.reason,
      })
    }
  }
}

function createManagementTools(context: ToolContext): BuiltinMcpToolDefinition[] {
  const { client } = context
  return [
    defineTool({
      name: 'famlr_query',
      description: 'Query tickets, triggers, decisions, threads, sources, policy, outbox, versions, or causal trace.',
      schema: QueryArgumentsSchema,
      handler: async (arguments_) => {
        if (arguments_.target === 'tickets') {
          return client.rpc({
            method: 'query',
            ...arguments_,
            compact: arguments_.compact ?? true,
          })
        }
        return client.rpc({
          method: 'query',
          ...arguments_,
        })
      },
    }),
    defineTool({
      name: 'famlr_configure',
      description: 'Patch policy, upsert/patch/delete sources (with owner approval gate), confirm approvals, or unsubscribe threads.',
      schema: ConfigureArgumentsSchema,
      handler: async arguments_ => dispatchConfigureAction(context, arguments_),
    }),
    createGoalTool(client),
  ] as BuiltinMcpToolDefinition[]
}

function createGoalTool(client: McpBusClientPort): BuiltinMcpToolDefinition {
  return defineTool({
    name: 'famlr_goal',
    description: 'Create, inspect, pause, resume, achieve, or cancel a long-running Goal (with atomic cascade).',
    schema: GoalArgumentsSchema,
    handler: async (arguments_) => {
      switch (arguments_.action) {
        case 'create':
        case 'list':
        case 'get': {
          return client.rpc({
            method: 'goals',
            ...arguments_,
          })
        }
        case 'pause':
        case 'resume':
        case 'achieve':
        case 'cancel': {
          return client.rpc({
            method: 'goals',
            action: 'updateStatus',
            id: arguments_.id,
            status: GOAL_STATUS_BY_ACTION[arguments_.action],
            reason: arguments_.reason,
          })
        }
      }
    },
  }) as BuiltinMcpToolDefinition
}

function createCompleteTool(context: ToolContext): BuiltinMcpToolDefinition {
  const { client, defaultTicketId, isExecutor } = context
  return defineTool({
    name: 'famlr_complete',
    description: 'Complete the current worker turn with a terminal or attention outcome (ready, attention, blocked, failed, or dropped).',
    schema: CompleteArgumentsSchema,
    handler: async (arguments_) => {
      const ticketId = resolveTicketId({
        explicit: arguments_.ticketId,
        defaultTicketId,
        toolName: 'famlr_complete',
        isPinned: isExecutor,
      })
      const summary = arguments_.outcome === 'attention' ? (arguments_.summary ?? '') : arguments_.summary
      const richMedia = arguments_.outcome === 'ready' || arguments_.outcome === 'attention'
        ? {
            ...(arguments_.attachments !== undefined && { attachments: arguments_.attachments }),
            ...(arguments_.card !== undefined && { card: arguments_.card }),
          }
        : {}
      const updated = await client.rpc<Ticket>({
        method: 'report',
        ticketId,
        report: {
          state: arguments_.outcome,
          summary,
          ...(arguments_.outcome === 'attention' && { question: arguments_.question }),
          ...richMedia,
          ...(arguments_.requestTicket !== undefined && { requestTicket: arguments_.requestTicket }),
          at: new Date().toISOString(),
        },
      })
      return {
        ok: true,
        ticketId: updated.id,
        outcome: arguments_.outcome,
        state: arguments_.outcome,
        ...(updated.ended !== undefined && { ended: updated.ended }),
      }
    },
  }) as BuiltinMcpToolDefinition
}

function createProgressTool(context: ToolContext): BuiltinMcpToolDefinition {
  const { client, defaultTicketId, isExecutor } = context
  return defineTool({
    name: 'famlr_progress',
    description: 'Report a mid-turn milestone or schedule a timed sleep wakeup on the assigned Ticket.',
    schema: ProgressArgumentsSchema,
    handler: async (arguments_) => {
      const ticketId = resolveTicketId({
        explicit: arguments_.ticketId,
        defaultTicketId,
        toolName: 'famlr_progress',
        isPinned: isExecutor,
      })
      const isSleep = arguments_.mode === 'sleep'
      const wakeAt = isSleep ? new Date(Date.now() + arguments_.wakeInSec * 1000).toISOString() : undefined
      const state = isSleep ? 'waiting' : 'progress'
      const updated = await client.rpc<Ticket>({
        method: 'report',
        ticketId,
        report: {
          state,
          summary: arguments_.summary,
          notify: arguments_.notifyUser === true,
          ...(arguments_.requestTicket !== undefined && { requestTicket: arguments_.requestTicket }),
          ...(wakeAt !== undefined && { wakeAt }),
          at: new Date().toISOString(),
        },
      })
      return {
        ok: true,
        ticketId: updated.id,
        mode: arguments_.mode,
        state,
        ...(updated.wakeup?.reason === 'self' && { wakeAt: updated.wakeup.at }),
      }
    },
  }) as BuiltinMcpToolDefinition
}

function createExecutorAndSharedTools(context: ToolContext): BuiltinMcpToolDefinition[] {
  const { client, defaultTicketId, isExecutor } = context
  return [
    createCompleteTool(context),
    createProgressTool(context),
    defineTool({
      name: 'famlr_handback',
      description: 'Return an out-of-scope inputId from [FAMLR WORKER INPUTS] back to famlr-main or mark its thread unrelated.',
      schema: HandbackArgumentsSchema,
      handler: async arguments_ =>
        client.rpc({
          method: 'handback',
          ticketId: resolveTicketId({
            explicit: arguments_.ticketId,
            defaultTicketId,
            toolName: 'famlr_handback',
            isPinned: isExecutor,
          }),
          inputId: arguments_.inputId,
          reason: arguments_.reason,
          ...(arguments_.scopeRelation !== undefined && { scopeRelation: arguments_.scopeRelation }),
        }),
    }),
    defineTool({
      name: 'famlr_context',
      description: 'Fetch read-only quoted messages, thread replies, chat history, or pending attachments wrapped in untrusted data tags.',
      schema: ContextArgumentsSchema,
      handler: async arguments_ =>
        client.rpc({
          method: 'fetchContext',
          request: arguments_,
        }),
    }),
    defineTool({
      name: 'famlr_wiki_save',
      description: 'Atomically write and git-commit a durable Markdown note under wikiDir without index.lock races.',
      schema: WikiSaveArgumentsSchema,
      handler: async arguments_ =>
        client.rpc({
          method: 'wikiSave',
          ...arguments_,
        }),
    }),
  ] as BuiltinMcpToolDefinition[]
}

/**
 * Builds the 12 orthogonal famlr_* MCP tools forwarding RPCs over BusClient, enforcing
 * role-based least privilege through the shared `MCP_TOOL_ACCESS_MATRIX`.
 */
export function createMcpTools(options: CreateMcpToolsOptions): McpToolDefinition[] {
  const isExecutor = options.role === 'executor'
  const defaultTicketId = options.ticketId !== undefined && options.ticketId !== '' ? options.ticketId : undefined
  const defaultActor = options.role !== undefined && options.role !== '' ? `mcp:${options.role}` : 'mcp'
  const context: ToolContext = {
    client: options.client,
    defaultTicketId,
    defaultActor,
    isExecutor,
  }

  const allTools: BuiltinMcpToolDefinition[] = [
    ...createMainOrchestrationTools(context),
    ...createManagementTools(context),
    ...createExecutorAndSharedTools(context),
  ]

  return allTools.filter(tool => isMcpToolAllowed(tool.name, options.role))
}
