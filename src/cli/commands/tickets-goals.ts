import type { Goal, GoalStatus, Ticket } from '../../core/index.ts'
import type { GoalCascadeResult, PageResult } from '../../store/index.ts'
import { BusClient } from '../../bus/client.ts'
import { resolveSocketPath } from '../../shared/runtime.ts'
import { sendLocalMessage } from '../../sources/local.ts'
import { resolveGoalOrThrow, updateGoalStatusOffline } from '../../store/index.ts'
import { tryBusRpc, withStore } from './helpers.ts'

export async function runSendCommand(options: {
  famlrHome: string
  text: string
  threadId?: string
  wait?: boolean
  timeoutMs?: number
}): Promise<{ triggerId: string, replies: string[] }> {
  const client = new BusClient(resolveSocketPath(options.famlrHome))
  return sendLocalMessage(client, options.text, {
    threadId: options.threadId,
    waitTimeoutMs: options.wait === false ? 0 : (options.timeoutMs ?? 60_000),
  })
}

export async function ticketsList(famlrHome: string, isEnded?: boolean): Promise<PageResult<Ticket>> {
  const rpcResponse = await tryBusRpc<PageResult<Ticket>>(famlrHome, {
    method: 'query',
    target: 'tickets',
    ...((isEnded !== undefined) && { ended: isEnded }),
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, store => store.query.tickets({ ended: isEnded }))
}

export async function ticketsShow(famlrHome: string, id: string): Promise<Ticket> {
  const rpcResponse = await tryBusRpc<Ticket>(famlrHome, {
    method: 'query',
    target: 'ticket',
    id,
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, (store) => {
    const ticket = store.tickets.get(id)
    if (!ticket)
      throw new Error(`Unknown ticket: ${id}`)
    return ticket
  })
}

export async function ticketsStop(famlrHome: string, id: string, reason?: string): Promise<unknown> {
  const client = new BusClient(resolveSocketPath(famlrHome))
  return client.rpc({
    method: 'policyAction',
    action: 'stopTicket',
    ticketId: id,
    actor: { source: 'local', id: 'cli:owner' },
    reason,
  })
}

export async function ticketsRetry(famlrHome: string, id: string): Promise<unknown> {
  const client = new BusClient(resolveSocketPath(famlrHome))
  return client.rpc({
    method: 'policyAction',
    action: 'retryTicket',
    ticketId: id,
    actor: { source: 'local', id: 'cli:owner' },
  })
}

export async function goalsList(famlrHome: string, status?: GoalStatus): Promise<{ items: Goal[] }> {
  const rpcResponse = await tryBusRpc<{ items: Goal[] }>(famlrHome, {
    method: 'goals',
    action: 'list',
    ...((status !== undefined) && { status }),
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, store => ({ items: store.goals.list(status === undefined ? undefined : { status }) }))
}

export async function goalsShow(famlrHome: string, idOrSlug: string): Promise<Goal> {
  const rpcResponse = await tryBusRpc<Goal>(famlrHome, {
    method: 'goals',
    action: 'get',
    id: idOrSlug,
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, store => resolveGoalOrThrow(store, idOrSlug))
}

export async function goalsUpdateStatus(
  famlrHome: string,
  idOrSlug: string,
  ...rest: [status: GoalStatus, reason?: string]
): Promise<GoalCascadeResult> {
  const [status, reason] = rest
  const rpcResponse = await tryBusRpc<GoalCascadeResult>(famlrHome, {
    method: 'goals',
    action: 'updateStatus',
    id: idOrSlug,
    status,
    ...((reason !== undefined) && { reason }),
  })
  if (rpcResponse)
    return rpcResponse
  return withStore(famlrHome, store => updateGoalStatusOffline({ store, idOrSlug, status, reason }))
}
