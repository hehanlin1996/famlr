import type { RpcRequest } from './protocol.ts'
import type { BusRpcContext } from './rpc-handlers.ts'
import { DomainError } from '../core/index.ts'
import { HttpError } from './rpc-handlers.ts'

type DispatchRpcRequest = Extract<RpcRequest, { method: 'dispatch' }>
type BaseDispatchCreateOptions = Parameters<BusRpcContext['engine']['dispatchCreate']>[0]
type ExtendedDispatchCreateOptions = BaseDispatchCreateOptions & {
  repo?: string
  deliveryMode?: 'engine_auto' | 'main_review'
  silentWhenReady?: boolean
}

function assertRequiredText(value: string | undefined, field: string): string {
  if (value === undefined || value.trim() === '') {
    throw new HttpError(400, 'badRequest', `${field} is required`)
  }
  return value.trim()
}

function assertDriverValid(context: BusRpcContext, driver: string | undefined): void {
  if (driver === undefined || driver === '') {
    return
  }
  const policy = context.store.policyVersions.current()?.value
  if (!policy || !context.validateRouteDriver) {
    return
  }
  const error = context.validateRouteDriver(driver, policy)
  if (error !== undefined) {
    throw new HttpError(400, 'invalidDriver', error)
  }
}

function resolveMaxAutonomousHops(context: BusRpcContext): number {
  const current = context.store.policyVersions.current()?.value
  return current?.maxAutonomousHops ?? 4
}

function toHttpDispatchError(error: unknown): never {
  if (error instanceof DomainError) {
    if (error.code === 'unknownTicket') {
      throw new HttpError(404, error.code, error.message)
    }
    throw new HttpError(409, error.code, error.message)
  }
  throw error
}

function buildDispatchCreatePayload(options: {
  title: string
  scope: string
  request: DispatchRpcRequest
  autonomousHops: number
}): ExtendedDispatchCreateOptions {
  const { title, scope, request, autonomousHops } = options
  return {
    title,
    scope,
    slug: request.slug,
    parentTicketId: request.parentTicketId,
    goalId: request.goalId,
    driver: request.driver,
    model: request.model,
    ...(request.repo !== undefined && { repo: request.repo }),
    ...(request.deliveryMode !== undefined && { deliveryMode: request.deliveryMode }),
    ...(request.silentWhenReady !== undefined && { silentWhenReady: request.silentWhenReady }),
    channel: request.channel,
    autonomousHops,
  }
}

function resolveCreateHopCount(context: BusRpcContext, parentTicketId: string | undefined, maxHops: number): number {
  const hasParent = parentTicketId !== undefined && parentTicketId !== ''
  const parent = hasParent ? context.store.tickets.get(parentTicketId) : undefined
  if (hasParent && !parent) {
    throw new HttpError(404, 'unknownTicket', `Unknown parent ticket: ${parentTicketId}`)
  }
  const nextHops = parent ? (parent.autonomousHops ?? 0) + 1 : 1
  if (nextHops > maxHops) {
    throw new HttpError(409, 'autonomousHopLimit', `Autonomous dispatch hop limit (${maxHops}) reached; ask Owner before continuing`)
  }
  return nextHops
}

function handleDispatchCreate(
  context: BusRpcContext,
  request: DispatchRpcRequest,
  maxHops: number,
): { ok: true, ticket: ReturnType<BusRpcContext['engine']['dispatchCreate']> } {
  const title = assertRequiredText(request.title, 'title')
  const scope = assertRequiredText(request.scope, 'scope')
  const autonomousHops = resolveCreateHopCount(context, request.parentTicketId, maxHops)
  const dispatchPayload = buildDispatchCreatePayload({ title, scope, request, autonomousHops })
  try {
    const ticket = context.engine.dispatchCreate(dispatchPayload)
    return { ok: true, ticket }
  }
  catch (error) {
    toHttpDispatchError(error)
  }
}

function handleDispatchFollowup(
  context: BusRpcContext,
  request: DispatchRpcRequest,
  maxHops: number,
): { ok: true, ticket: ReturnType<BusRpcContext['engine']['dispatchFollowup']>, reopened: boolean } {
  const ticketId = assertRequiredText(request.ticketId, 'ticketId')
  const text = assertRequiredText(request.text, 'text')
  const existing = context.store.tickets.get(ticketId)
  if (!existing) {
    throw new HttpError(404, 'unknownTicket', `Unknown ticket: ${ticketId}`)
  }
  const wasReopened = existing.ended !== undefined
  const nextHops = (existing.autonomousHops ?? 0) + 1
  if (nextHops > maxHops) {
    throw new HttpError(409, 'autonomousHopLimit', `Autonomous dispatch hop limit (${maxHops}) reached on ${ticketId}; ask Owner before continuing`)
  }
  try {
    const ticket = context.engine.dispatchFollowup({
      ticketId,
      text,
      driver: request.driver,
      model: request.model,
      autonomousHops: nextHops,
    })
    return { ok: true, ticket, reopened: wasReopened }
  }
  catch (error) {
    toHttpDispatchError(error)
  }
}

/**
 * Handles main-agent autonomous ticket creation and follow-up dispatch RPCs.
 */
export function handleRpcDispatch(context: BusRpcContext, request: DispatchRpcRequest): unknown {
  assertDriverValid(context, request.driver)
  const maxHops = resolveMaxAutonomousHops(context)
  return request.action === 'create'
    ? handleDispatchCreate(context, request, maxHops)
    : handleDispatchFollowup(context, request, maxHops)
}
