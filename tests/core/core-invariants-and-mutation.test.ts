import type { Goal, Mandate, Ticket, Trigger } from '../../src/core/domain/model.ts'
import type { Candidate, DomainEvent, OutboundMessage } from '../../src/core/domain/ports.ts'
import { describe, expect, it } from 'vitest'
import { DomainError } from '../../src/core/domain/errors.ts'
import { MemoryRepositories } from '../../src/core/domain/memory-repo.ts'
import { canRetry, ticketStage } from '../../src/core/domain/stage.ts'
import { Engine } from '../../src/core/engine/engine.ts'
import {
  DEFAULT_ADMISSION_ROW,
  lookupAdmissionCell,
  resolveSourceScope,
} from '../../src/core/policy/helpers.ts'
import {
  buildPolicyView,
  evaluateGate,
  revalidateMandate,
} from '../../src/core/policy/index.ts'
import { threadKey } from '../../src/shared/ids.ts'
import {
  assertWebBindAllowed,
  isBusHttpRouteAllowed,
  isBusRpcAllowed,
  isConstantTimeTokenMatch,
  isLoopbackHost,
  isMcpToolAllowed,
  verifyWebAccess,
  verifyWebMutationOriginAndHost,
} from '../../src/shared/permissions.ts'
import { registerSourceAdapter } from '../../src/shared/source-adapters.ts'
import { feishuSourceAdapter } from '../../src/sources/feishu-policy.ts'
import { PolicyConfigSchema, SourceRecordSchema } from '../../src/store/policy.ts'
import {
  readSqliteNullableString,
  readSqliteNumber,
  readSqliteString,
} from '../../src/store/sqlite-rows.ts'

interface EngineHarness {
  engine: Engine
  repo: MemoryRepositories
  events: DomainEvent[]
  candidates: Candidate[]
  canceledEvals: string[]
  started: Array<{ ticketId: string, assignmentId: string }>
  resumed: Array<{ ticketId: string, assignmentId: string }>
  delivered: Array<{ ticketId: string, inputIds: string[] }>
  stopped: Array<{ ticketId: string, reason?: string }>
  outbox: OutboundMessage[]
  setNow: (iso: string) => void
  setPolicy: (patch: Partial<Parameters<typeof PolicyConfigSchema.parse>[0]>, revision?: number) => void
  setBusy: (isBusy: boolean) => void
}

function createEngineHarness(initialNow = '2026-12-01T10:00:00.000Z'): EngineHarness {
  registerSourceAdapter(feishuSourceAdapter)
  let currentNow = initialNow
  let currentPolicy = PolicyConfigSchema.parse({
    ownerOpenId: 'ou_owner',
    acceptMode: 'auto',
    maxWorkers: 4,
    maxStallNudges: 2,
    stallNudgeDelayMs: 30_000,
    evalTimeoutMs: 60_000,
    sourcePolicies: {
      feishu: {
        allowedActors: ['ou_listed'],
        allowedBots: ['bot_ci'],
        admission: {
          default: {
            listedUnaddressed: 'inferred',
            unlistedAddressed: 'ignore',
            unlistedUnaddressed: 'ignore',
          },
          oc_obs: {
            listedUnaddressed: 'inferred',
            unlistedAddressed: 'explicit',
            unlistedUnaddressed: 'inferred',
          },
        },
      },
    },
    rules: [
      { id: 'r_auto', action: 'auto', enabled: true, pattern: 'urgent' },
      { id: 'r_obs', action: 'observe', enabled: true, pattern: 'watch-only' },
      { id: 'r_deny', action: 'deny', enabled: true, pattern: 'forbidden', reason: 'blocked_word' },
    ],
  })
  let currentRevision = 1
  let isAssessorBusy = false

  const sources = new Map([
    ['local', SourceRecordSchema.parse({ id: 'local', kind: 'builtin', enabled: true, mode: 'auto' })],
    ['cron', SourceRecordSchema.parse({ id: 'cron', kind: 'interval', enabled: true, mode: 'auto' })],
    ['feishu', SourceRecordSchema.parse({
      id: 'feishu',
      kind: 'daemon',
      enabled: true,
      mode: 'auto',
      config: {
        ownerOpenId: 'ou_owner',
        otherChats: 'mention_only',
        chats: {
          oc_obs: { mode: 'all_messages' },
          oc_main: { mode: 'all_messages' },
          oc_extra: { mode: 'all_messages' },
          oc_quiet: { mode: 'mention_only' },
        },
      },
    })],
    ['custom', SourceRecordSchema.parse({ id: 'custom', kind: 'interval', enabled: true, mode: 'auto' })],
    ['disabled_src', SourceRecordSchema.parse({ id: 'disabled_src', kind: 'interval', enabled: false, mode: 'auto' })],
  ])

  const repo = new MemoryRepositories()
  const events: DomainEvent[] = []
  const candidates: Candidate[] = []
  const canceledEvals: string[] = []
  const started: Array<{ ticketId: string, assignmentId: string }> = []
  const resumed: Array<{ ticketId: string, assignmentId: string }> = []
  const delivered: Array<{ ticketId: string, inputIds: string[] }> = []
  const stopped: Array<{ ticketId: string, reason?: string }> = []
  const outbox: OutboundMessage[] = []

  const getView = (): ReturnType<typeof buildPolicyView> => buildPolicyView(currentPolicy, sources, currentRevision)

  const engine = new Engine({
    repo,
    policy: {
      isPaused: () => getView().isPaused(),
      policyRevision: () => getView().policyRevision(),
      isOwner: actor => getView().isOwner(actor),
      isTrustedBuiltinSource: source => getView().isTrustedBuiltinSource?.(source) ?? false,
      canControlTicket: (actor, ticket) => getView().canControlTicket(actor, ticket),
      resolveScope: (source, meta) => getView().resolveScope(source, meta),
      gate: (trigger, context) => getView().gate(trigger, context),
      admitsInferred: rules => getView().admitsInferred(rules),
      revalidate: (mandate, fallback) => getView().revalidate(mandate, fallback),
      sourceMode: source => getView().sourceMode(source),
      maxConcurrentExecutors: () => getView().maxConcurrentExecutors(),
      stallWatchdog: () => getView().stallWatchdog!(),
    },
    assessor: {
      enqueue: (candidate) => { candidates.push(candidate) },
      cancel: (evalId) => { canceledEvals.push(evalId) },
      isBusy: () => isAssessorBusy,
    },
    executor: {
      startTicket: (ticketId, assignmentId) => { started.push({ ticketId, assignmentId }) },
      resumeTicket: (ticketId, assignmentId) => { resumed.push({ ticketId, assignmentId }) },
      deliverInputs: (ticketId, inputIds) => { delivered.push({ ticketId, inputIds }) },
      stopTicket: (ticketId, reason) => { stopped.push({ ticketId, reason }) },
    },
    outbox: {
      enqueue: (message) => { outbox.push(message) },
    },
    events: (event) => { events.push(event) },
    now: () => currentNow,
    config: {
      evalWindowMs: 50,
      evalTimeoutMs: () => currentPolicy.evalTimeoutMs,
    },
  })

  return {
    engine,
    repo,
    events,
    candidates,
    canceledEvals,
    started,
    resumed,
    delivered,
    stopped,
    outbox,
    setNow: (iso) => { currentNow = iso },
    setPolicy: (patch, revision) => {
      currentPolicy = PolicyConfigSchema.parse({ ...currentPolicy, ...patch })
      if (revision !== undefined) {
        currentRevision = revision
      }
    },
    setBusy: (isBusy) => { isAssessorBusy = isBusy },
  }
}

function defaultTriggerChannel(source: string, threadId: string, id: string): Trigger['channel'] {
  return { source, thread: { source, id: threadId }, replyTo: `msg_${id}` }
}

function makeTrigger(overrides: Partial<Trigger> & { id: string }): Trigger {
  const source = overrides.source ?? 'local'
  const threads = overrides.threads ?? [{ source, id: `th_${overrides.id}` }]
  const channel = Object.hasOwn(overrides, 'channel')
    ? overrides.channel
    : defaultTriggerChannel(source, threads[0].id, overrides.id)
  return {
    source,
    at: '2026-12-01T10:00:00.000Z',
    actor: { source, id: 'ou_owner' },
    isOwner: true,
    strength: 'explicit',
    text: `text for ${overrides.id}`,
    meta: {},
    ...overrides,
    threads,
    channel,
  }
}

registerSourceAdapter({
  sourceId: 'scoped_src',
  isOwner: (actorId, sourceConfig, globalOwnerId) =>
    actorId === globalOwnerId || actorId === sourceConfig.customOwner,
  resolveScope: (_source, meta) => {
    if (meta?.muted === true) {
      return { listened: false, observed: false, reason: 'muted_group' }
    }
    if (meta?.observed === false) {
      return { listened: true, observed: false, row: 'quiet_row' }
    }
    return { listened: true, observed: true, row: typeof meta?.row === 'string' ? meta.row : 'default' }
  },
})

describe('core policy, mandate, stage, permissions, and sqlite-rows boundary invariants', () => {
  it('enforces stage precedence, retry eligibility, and typed SQLite column readers', () => {
    const baseTicket: Ticket = {
      id: 't_stage',
      slug: 'stage',
      title: 'Stage Test',
      scope: 's',
      origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
      channels: [],
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }
    expect(ticketStage(baseTicket)).toEqual({ stage: 'working' })
    expect(canRetry(baseTicket)).toBe(false)

    expect(ticketStage({ ...baseTicket, undelivered: ['in_1'] })).toEqual({ stage: 'working', action: 'queued' })
    expect(ticketStage({
      ...baseTicket,
      assignments: [{ id: 'a1', state: 'queued', createdAt: baseTicket.createdAt }],
    })).toEqual({ stage: 'working', action: 'queued' })

    const waitingTicket: Ticket = {
      ...baseTicket,
      assignments: [{
        id: 'a1',
        state: 'completed',
        createdAt: baseTicket.createdAt,
        report: { state: 'waiting', summary: 'hold', at: baseTicket.createdAt },
      }],
    }
    expect(ticketStage(waitingTicket)).toEqual({ stage: 'idle' })
    expect(canRetry(waitingTicket)).toBe(false)

    for (const [state, action, isRetryable] of [
      ['ready', 'review', false],
      ['blocked', 'blocked', true],
      ['failed', 'failed', true],
    ] as const) {
      const withReport: Ticket = {
        ...baseTicket,
        assignments: [{
          id: 'a1',
          state: 'completed',
          createdAt: baseTicket.createdAt,
          report: { state, summary: 's', at: baseTicket.createdAt },
        }],
      }
      expect(ticketStage(withReport)).toEqual({ stage: 'person', action })
      expect(canRetry(withReport)).toBe(isRetryable)
    }

    for (const failedState of ['failed', 'interrupted'] as const) {
      const failedAsg: Ticket = {
        ...baseTicket,
        assignments: [{ id: 'a1', state: failedState, createdAt: baseTicket.createdAt }],
      }
      expect(ticketStage(failedAsg)).toEqual({ stage: 'person', action: 'failed' })
      expect(canRetry(failedAsg)).toBe(true)
    }

    const unansweredAtt: Ticket = {
      ...baseTicket,
      attention: { id: 'att1', question: 'q?', at: baseTicket.createdAt, answeredAt: '' },
    }
    expect(ticketStage(unansweredAtt)).toEqual({ stage: 'person', action: 'answer' })
    const answeredAtt: Ticket = {
      ...baseTicket,
      attention: { id: 'att1', question: 'q?', at: baseTicket.createdAt, answeredAt: '2026-12-01T00:01:00.000Z' },
    }
    expect(ticketStage(answeredAtt)).toEqual({ stage: 'working' })

    const withDelivery: Ticket = {
      ...unansweredAtt,
      delivery: { error: 'pane missing', at: baseTicket.createdAt },
    }
    expect(ticketStage(withDelivery)).toEqual({ stage: 'person', action: 'delivery' })
    expect(canRetry(withDelivery)).toBe(true)

    const endedTicket: Ticket = {
      ...withDelivery,
      ended: { reason: 'stopped', at: baseTicket.createdAt },
    }
    expect(ticketStage(endedTicket)).toEqual({ stage: 'ended', reason: 'stopped' })
    expect(canRetry(endedTicket)).toBe(false)

    expect(readSqliteString({ col: 'abc' }, 'col')).toBe('abc')
    expect(readSqliteString({ col: 123 }, 'col')).toBe('123')
    expect(readSqliteString({ col: null }, 'col')).toBe('')
    expect(readSqliteNullableString({ col: null }, 'col')).toBeNull()
    expect(readSqliteNullableString({}, 'col')).toBeNull()
    expect(readSqliteNullableString({ col: 'ok' }, 'col')).toBe('ok')
    expect(readSqliteNullableString({ col: 42 }, 'col')).toBe('42')
    expect(readSqliteNumber({ n: 7 }, 'n')).toBe(7)
    expect(readSqliteNumber({ n: 9n }, 'n')).toBe(9)
    expect(readSqliteNumber({ n: '12' }, 'n')).toBe(12)
    expect(readSqliteNumber({}, 'n')).toBe(0)
  })

  it('exercises gate rules, quiet hours, bot admission, followup fallback, and mandate revalidation', () => {
    const policy = PolicyConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      acceptMode: 'auto',
      maxWorkers: 5,
      maxStallNudges: 3,
      stallNudgeDelayMs: 15_000,
      quietHours: { start: '00:00', end: '23:59', timezone: 'UTC' },
      sourcePolicies: {
        custom: {
          allowedActors: ['u_listed'],
          allowedBots: ['b_ok'],
          admission: {
            default: {
              listedUnaddressed: 'inferred',
              unlistedAddressed: 'ignore',
              unlistedUnaddressed: 'ignore',
            },
            explicit_row: {
              listedUnaddressed: 'inferred',
              unlistedAddressed: 'explicit',
              unlistedUnaddressed: 'inferred',
            },
          },
        },
      },
      rules: [
        { id: 'r_disabled', enabled: false, action: 'deny', pattern: 'anything' },
        { id: 'r_src_only', enabled: true, sources: ['feishu'], action: 'deny' },
        { id: 'r_actor_only', enabled: true, actors: ['u_special'], action: 'observe' },
        { id: 'r_owner_only', enabled: true, ownerOnly: true, action: 'observe', pattern: 'owner-obs' },
        { id: 'r_inferred_only', enabled: true, strength: 'inferred', action: 'auto', pattern: 'inf-ok' },
        { id: 'r_allow_noop', enabled: true, action: 'allow', pattern: 'noop-allow' },
        { id: 'r_deny_named', enabled: true, action: 'deny', name: 'NamedDeny', pattern: 'bad-cmd' },
      ],
    })
    const sources = new Map([
      ['local', SourceRecordSchema.parse({ id: 'local', kind: 'builtin', enabled: true, mode: 'auto' })],
      ['custom', SourceRecordSchema.parse({ id: 'custom', kind: 'interval', enabled: true, mode: 'auto' })],
      ['obs_src', SourceRecordSchema.parse({ id: 'obs_src', kind: 'interval', enabled: true, mode: 'observe' })],
      ['ovr_src', SourceRecordSchema.parse({ id: 'ovr_src', kind: 'interval', enabled: true, mode: 'auto', modeOverride: 'observe' })],
      ['off_src', SourceRecordSchema.parse({ id: 'off_src', kind: 'interval', enabled: false, mode: 'auto' })],
    ])

    expect(resolveSourceScope(sources, 'missing')).toEqual({ listened: false, observed: false, reason: 'source_disabled' })
    expect(resolveSourceScope(sources, 'off_src')).toEqual({ listened: false, observed: false, reason: 'source_disabled' })
    expect(resolveSourceScope(sources, 'custom')).toEqual({ listened: true, observed: true, row: 'default' })
    expect(lookupAdmissionCell({ policy, source: 'unknown', rowKey: undefined, cell: 'listedUnaddressed' })).toBe(DEFAULT_ADMISSION_ROW.listedUnaddressed)
    expect(lookupAdmissionCell({ policy, source: 'custom', rowKey: 'explicit_row', cell: 'unlistedAddressed' })).toBe('explicit')
    expect(lookupAdmissionCell({ policy, source: 'custom', rowKey: 'missing_row', cell: 'unlistedAddressed' })).toBe('ignore')

    const view = buildPolicyView(policy, sources, 7)
    expect(view.isPaused()).toBe(false)
    expect(view.policyRevision()).toBe(7)
    expect(view.maxConcurrentExecutors()).toBe(5)
    expect(view.stallWatchdog!()).toEqual({ maxNudges: 3, nudgeDelayMs: 15_000 })
    expect(view.sourceMode('missing')).toBe('off')
    expect(view.sourceMode('off_src')).toBe('off')
    expect(view.sourceMode('obs_src')).toBe('observe')
    expect(view.sourceMode('ovr_src')).toBe('observe')
    expect(view.sourceMode('custom')).toBe('auto')

    expect(view.isOwner({ source: 'local', id: 'anyone' })).toBe(true)
    expect(view.isOwner({ source: 'custom', id: 'ou_owner' })).toBe(true)
    expect(view.isOwner({ source: 'custom', id: 'u_listed' })).toBe(false)
    expect(view.canControlTicket({ source: 'custom', id: 'ou_owner' })).toBe(true)
    expect(view.canControlTicket({ source: 'custom', id: 'u_listed' })).toBe(true)

    const guestExplicitTicket: Ticket = {
      id: 't_ge',
      slug: 'ge',
      title: 'ge',
      scope: 's',
      mandate: {
        policyRevision: 1,
        source: 'custom',
        scope: 'default',
        strength: 'explicit',
        basis: 'admission_cell',
        actorId: 'u_guest',
        matchedRules: [],
        at: '2026-12-01T00:00:00.000Z',
      },
      origin: { triggerId: 'tr', triggerIds: ['tr'] },
      channels: [],
      inputs: [],
      undelivered: [],
      assignments: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }
    expect(view.canControlTicket({ source: 'custom', id: 'u_guest' }, guestExplicitTicket)).toBe(true)
    expect(view.canControlTicket(
      { source: 'custom', id: 'u_guest' },
      { ...guestExplicitTicket, mandate: { ...guestExplicitTicket.mandate!, strength: 'inferred' } },
    )).toBe(false)

    expect(view.admitsInferred([])).toBe(false)
    expect(view.admitsInferred(['r_inferred_only'])).toBe(true)
    expect(view.admitsInferred(['r_disabled'])).toBe(false)

    const nonOwnerQuiet = view.gate(makeTrigger({
      id: 'tq1',
      source: 'custom',
      actor: { source: 'custom', id: 'u_listed' },
      isOwner: false,
      addressed: 'direct',
    }))
    expect(nonOwnerQuiet).toEqual({
      allow: false,
      reasons: [{ code: 'filtered_quiet_hours', detail: 'Quiet hours active' }],
    })
    const ownerQuiet = view.gate(makeTrigger({
      id: 'tq2',
      source: 'custom',
      actor: { source: 'custom', id: 'ou_owner' },
      isOwner: true,
      addressed: 'direct',
      text: 'owner-obs',
    }))
    expect(ownerQuiet).toMatchObject({ allow: true, mode: 'observe', basis: 'owner', strength: 'explicit' })

    const pausedView = buildPolicyView(PolicyConfigSchema.parse({ ...policy, paused: true, quietHours: undefined }), sources)
    expect(pausedView.gate(makeTrigger({ id: 'tp' }))).toEqual({
      allow: false,
      reasons: [{ code: 'paused', detail: 'System is paused' }],
    })

    const noQuietPolicy = PolicyConfigSchema.parse({ ...policy, quietHours: undefined })
    const activeView = buildPolicyView(noQuietPolicy, sources, 8)
    expect(activeView.gate(makeTrigger({ id: 'td', source: 'off_src' }))).toMatchObject({
      allow: false,
      reasons: [{ code: 'filtered_scope' }],
    })
    expect(activeView.gate(makeTrigger({ id: 'tb1', source: 'local', text: 'bad-cmd' }))).toEqual({
      allow: false,
      reasons: [{ code: 'filtered_policy', ruleId: 'r_deny_named', detail: 'NamedDeny' }],
    })
    expect(activeView.gate(makeTrigger({ id: 'tb2', source: 'local', mode: 'observe', text: 'noop-allow' }))).toMatchObject({
      allow: true,
      mode: 'observe',
      basis: 'owner',
    })
  })

  it('exercises bot admission, followup fallback, and mandate revalidation across all bases', () => {
    const policy = PolicyConfigSchema.parse({
      ownerOpenId: 'ou_owner',
      acceptMode: 'auto',
      sourcePolicies: {
        custom: {
          allowedActors: ['u_listed'],
          allowedBots: ['b_ok'],
          admission: {
            default: {
              listedUnaddressed: 'inferred',
              unlistedAddressed: 'ignore',
              unlistedUnaddressed: 'ignore',
            },
          },
        },
      },
      rules: [
        { id: 'r_inf', enabled: true, strength: 'inferred', action: 'auto', pattern: 'inf-ok' },
      ],
    })
    const sources = new Map([
      ['custom', SourceRecordSchema.parse({ id: 'custom', kind: 'interval', enabled: true, mode: 'auto' })],
      ['off_src', SourceRecordSchema.parse({ id: 'off_src', kind: 'interval', enabled: false, mode: 'auto' })],
    ])
    const activeView = buildPolicyView(policy, sources, 2)

    expect(activeView.gate(makeTrigger({
      id: 'tbot1',
      source: 'custom',
      actor: { source: 'custom', id: 'b_unlisted' },
      isOwner: false,
      human: false,
    }))).toEqual({
      allow: false,
      reasons: [{ code: 'filtered_not_human', detail: 'Non-human actor is not in allowedBots' }],
    })

    const unobsSources = new Map([['scoped_src', SourceRecordSchema.parse({
      id: 'scoped_src',
      kind: 'daemon',
      enabled: true,
      config: { customOwner: 'ou_custom_owner' },
    })]])
    const scopedView = buildPolicyView(policy, unobsSources, 3)
    expect(scopedView.isOwner({ source: 'scoped_src', id: 'ou_custom_owner' })).toBe(true)
    expect(scopedView.resolveScope('scoped_src', { muted: true })).toEqual({
      listened: false,
      observed: false,
      reason: 'muted_group',
    })
    const unobsGate = evaluateGate({
      policy: PolicyConfigSchema.parse({
        ...policy,
        sourcePolicies: { scoped_src: { allowedBots: ['b_ok'], allowedActors: [], admission: {} } },
      }),
      sources: unobsSources,
      isOwner: () => false,
      trigger: makeTrigger({
        id: 'tbot_unobs',
        source: 'scoped_src',
        actor: { source: 'scoped_src', id: 'b_ok' },
        isOwner: false,
        human: false,
        meta: { observed: false },
      }),
    })
    expect(unobsGate).toEqual({
      allow: false,
      reasons: [{ code: 'filtered_not_human', detail: 'Unaddressed bot message in non-observed scope' }],
    })

    expect(activeView.gate(makeTrigger({
      id: 'tbot_ok',
      source: 'custom',
      actor: { source: 'custom', id: 'b_ok' },
      isOwner: false,
      human: false,
      text: 'inf-ok',
    }))).toMatchObject({ allow: true, basis: 'bot', strength: 'inferred', mode: 'auto' })

    const offModePolicy = PolicyConfigSchema.parse({ ...policy, acceptMode: 'off' })
    expect(evaluateGate({
      policy: offModePolicy,
      sources,
      isOwner: () => false,
      trigger: makeTrigger({
        id: 'tbot_off',
        source: 'custom',
        actor: { source: 'custom', id: 'b_ok' },
        isOwner: false,
        human: false,
      }),
    })).toEqual({
      allow: false,
      reasons: [{ code: 'filtered_admission_ignored', detail: 'Accept mode is off for inferred bot trigger' }],
    })

    expect(activeView.gate(
      makeTrigger({
        id: 'tfu_direct',
        source: 'custom',
        actor: { source: 'custom', id: 'u_stranger' },
        isOwner: false,
        addressed: 'direct',
      }),
      { hasOwnTickets: true },
    )).toMatchObject({ allow: false, reasons: [{ code: 'filtered_not_listed' }] })

    expect(activeView.gate(
      makeTrigger({
        id: 'tfu_unaddr',
        source: 'custom',
        actor: { source: 'custom', id: 'u_stranger' },
        isOwner: false,
      }),
      { hasOwnTickets: true },
    )).toMatchObject({ allow: true, basis: 'followup', strength: 'inferred', mode: 'auto' })

    expect(activeView.gate(
      makeTrigger({
        id: 'tfu_listed',
        source: 'custom',
        actor: { source: 'custom', id: 'u_listed' },
        isOwner: false,
      }),
      { hasOwnTickets: true },
    )).toMatchObject({ allow: true, basis: 'followup', strength: 'explicit', mode: 'auto' })

    const baseMandate: Mandate = {
      policyRevision: 1,
      source: 'custom',
      scope: 'default',
      strength: 'explicit',
      basis: 'owner',
      actorId: 'ou_owner',
      matchedRules: ['r_inf'],
      at: '2026-12-01T00:00:00.000Z',
    }
    expect(activeView.revalidate(undefined, { source: 'custom', id: 'ou_owner' })).toEqual({ ok: true })
    expect(activeView.revalidate(undefined, { source: 'custom', id: 'u_stranger' })).toEqual({ ok: false, reason: 'legacy_owner_only' })
    expect(activeView.revalidate({ ...baseMandate, source: 'off_src' })).toEqual({ ok: false, reason: 'source_disabled' })
    expect(activeView.revalidate(baseMandate)).toEqual({ ok: true })
    expect(activeView.revalidate({ ...baseMandate, basis: 'followup', strength: 'explicit', matchedRules: [] })).toEqual({ ok: true })
    expect(activeView.revalidate({ ...baseMandate, basis: 'followup', strength: 'inferred', matchedRules: [] })).toEqual({ ok: false, reason: 'inferred_revoked' })
    expect(activeView.revalidate({ ...baseMandate, basis: 'listed', actorId: 'u_stranger' })).toEqual({ ok: false, reason: 'actor_unlisted' })
    expect(activeView.revalidate({ ...baseMandate, basis: 'listed', actorId: 'u_listed', strength: 'inferred', matchedRules: [] })).toEqual({ ok: false, reason: 'inferred_revoked' })
    expect(activeView.revalidate({ ...baseMandate, basis: 'listed', actorId: 'u_listed', strength: 'inferred', matchedRules: ['r_inf'] })).toEqual({ ok: true })
    expect(activeView.revalidate({ ...baseMandate, basis: 'bot', actorId: 'b_missing' })).toEqual({ ok: false, reason: 'bot_revoked' })
    expect(activeView.revalidate({ ...baseMandate, basis: 'bot', actorId: 'b_ok', matchedRules: [] })).toEqual({ ok: false, reason: 'bot_revoked' })
    expect(activeView.revalidate({ ...baseMandate, basis: 'bot', actorId: 'b_ok', matchedRules: ['r_inf'] })).toEqual({ ok: true })

    expect(revalidateMandate({
      policy,
      sources,
      isOwner: () => false,
      hasInferredRules: () => false,
      mandate: { ...baseMandate, basis: 'admission_cell', cell: 'unlistedAddressed', actorId: 'u_listed', strength: 'explicit' },
    })).toEqual({ ok: true })
    expect(revalidateMandate({
      policy,
      sources,
      isOwner: () => false,
      hasInferredRules: () => true,
      mandate: { ...baseMandate, basis: 'admission_cell', cell: 'unlistedUnaddressed', actorId: 'u_listed', strength: 'inferred' },
    })).toEqual({ ok: true })
    expect(revalidateMandate({
      policy,
      sources,
      isOwner: () => false,
      hasInferredRules: () => true,
      mandate: { ...baseMandate, basis: 'admission_cell', cell: 'listedUnaddressed', actorId: 'u_stranger', strength: 'inferred' },
    })).toEqual({ ok: false, reason: 'actor_unlisted' })
    expect(revalidateMandate({
      policy,
      sources,
      isOwner: () => false,
      hasInferredRules: () => true,
      mandate: { ...baseMandate, basis: 'admission_cell', cell: 'unlistedAddressed', actorId: 'u_stranger', strength: 'inferred' },
    })).toEqual({ ok: false, reason: 'admission_downgraded' })
    expect(revalidateMandate({
      policy,
      sources,
      isOwner: () => false,
      hasInferredRules: () => false,
      mandate: { ...baseMandate, basis: 'admission_cell', cell: 'listedUnaddressed', actorId: 'u_listed', strength: 'inferred' },
    })).toEqual({ ok: false, reason: 'inferred_revoked' })
  })

  it('verifies permissions matrix, loopback/IPv6 parsing, cookie decoding, and CSRF/Host guards', () => {
    expect(isConstantTimeTokenMatch('', 'secret')).toBe(false)
    expect(isConstantTimeTokenMatch('secret', '')).toBe(false)
    expect(isConstantTimeTokenMatch('short', 'longer')).toBe(false)
    expect(isConstantTimeTokenMatch('exact-tok', 'exact-tok')).toBe(true)

    const nonLoopbackV4 = ['128', '0', '0', '1'].join('.')
    const outOfRangeLoopback = ['127', '256', '0', '1'].join('.')
    expect(isLoopbackHost('')).toBe(false)
    expect(isLoopbackHost(' '.repeat(3))).toBe(false)
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('[::1]')).toBe(true)
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost(['127', '255', '255', '254'].join('.'))).toBe(true)
    expect(isLoopbackHost(outOfRangeLoopback)).toBe(false)
    expect(isLoopbackHost(nonLoopbackV4)).toBe(false)
    expect(isLoopbackHost('[::ffff:127.0.0.1]')).toBe(true)
    expect(isLoopbackHost('0.0.0.0')).toBe(false)

    expect(() => assertWebBindAllowed('127.0.0.1', undefined)).not.toThrow()
    expect(() => assertWebBindAllowed('0.0.0.0', 'tok')).not.toThrow()
    expect(() => assertWebBindAllowed('0.0.0.0', ' '.repeat(3))).toThrow(/Refusing to bind Web console/)

    expect(isBusHttpRouteAllowed('admin', 'DELETE', '/anything')).toBe(true)
    expect(isBusHttpRouteAllowed('executor', 'POST', '/v1/rpc')).toBe(true)
    expect(isBusHttpRouteAllowed('executor', 'POST', '/v1/hooks')).toBe(true)
    expect(isBusHttpRouteAllowed('executor', 'POST', '/v1/triggers')).toBe(false)
    expect(isBusHttpRouteAllowed('executor', 'POST', '/v1/outbox/claim')).toBe(false)
    expect(isBusHttpRouteAllowed('executor', 'POST', '/v1/outbox/o1/settle')).toBe(false)
    expect(isBusHttpRouteAllowed('executor', 'GET', '/v1/sources/feishu/cursor')).toBe(false)
    expect(isBusHttpRouteAllowed('executor', 'PUT', '/v1/sources/feishu/cursor')).toBe(false)

    expect(isBusRpcAllowed('executor', { method: 'subscription', action: 'follow' })).toBe(true)
    expect(isBusRpcAllowed('executor', { method: 'subscription', action: 'unsubscribe' })).toBe(false)
    expect(isBusRpcAllowed('executor', { method: 'route' })).toBe(false)
    expect(isBusRpcAllowed('executor', { method: 'decideCandidate' })).toBe(false)
    expect(isBusRpcAllowed('executor', { method: 'handback' })).toBe(true)
    expect(isBusRpcAllowed('executor', { method: 'wikiSave' })).toBe(true)
    expect(isBusRpcAllowed('executor', { method: 'fetchContext' })).toBe(true)
    expect(isMcpToolAllowed('famlr_decide_candidate', 'main')).toBe(true)
    expect(isMcpToolAllowed('famlr_decide_candidate', 'cli')).toBe(true)
    expect(isMcpToolAllowed('famlr_decide_candidate', undefined)).toBe(true)
    expect(isMcpToolAllowed('famlr_decide_candidate', 'executor')).toBe(false)
    expect(isMcpToolAllowed('famlr_complete', 'main')).toBe(false)
    expect(isMcpToolAllowed('famlr_complete', 'executor')).toBe(true)
    expect(isMcpToolAllowed('famlr_progress', 'executor')).toBe(true)
    expect(isMcpToolAllowed('famlr_handback', 'executor')).toBe(true)
    expect(isMcpToolAllowed('famlr_context', 'executor')).toBe(true)
    expect(isMcpToolAllowed('famlr_wiki_save', 'executor')).toBe(true)

    expect(verifyWebAccess({ requiredAccess: 'owner', configuredToken: '' })).toEqual({ allowed: true, shouldSetCookie: false })
    expect(verifyWebAccess({ requiredAccess: 'public_asset', configuredToken: 'sec', queryToken: 'sec' })).toEqual({ allowed: true, shouldSetCookie: true })
    expect(verifyWebAccess({ requiredAccess: 'public_asset', configuredToken: 'sec', queryToken: 'bad' })).toEqual({ allowed: true, shouldSetCookie: false })
    expect(verifyWebAccess({
      requiredAccess: 'owner',
      configuredToken: 'a b',
      cookieHeader: 'other=1; malformed_no_eq; famlr_web_token=a%20b',
    })).toEqual({ allowed: true, shouldSetCookie: false })
    expect(verifyWebAccess({
      requiredAccess: 'owner',
      configuredToken: 'raw%ZZ',
      cookieHeader: 'famlr_web_token=raw%ZZ',
    })).toEqual({ allowed: true, shouldSetCookie: false })
    expect(verifyWebAccess({
      requiredAccess: 'owner',
      configuredToken: 'sec',
      cookieHeader: 'famlr_web_token=',
      authorizationHeader: 'Basic abc',
    })).toEqual({ allowed: false, shouldSetCookie: false })

    expect(verifyWebMutationOriginAndHost({
      method: 'GET',
      isTokenConfigured: false,
      hostHeader: '[::1]:4310',
    })).toEqual({ allowed: true })
    expect(verifyWebMutationOriginAndHost({
      method: 'GET',
      isTokenConfigured: false,
      hostHeader: '[::1',
    }).allowed).toBe(false)
    expect(verifyWebMutationOriginAndHost({
      method: 'POST',
      isTokenConfigured: true,
      hostHeader: '127.0.0.1:4310',
      originHeader: 'null',
    }).allowed).toBe(false)
    expect(verifyWebMutationOriginAndHost({
      method: 'POST',
      isTokenConfigured: true,
      hostHeader: '',
      originHeader: 'http://127.0.0.1:4310',
    }).allowed).toBe(false)
    expect(verifyWebMutationOriginAndHost({
      method: 'POST',
      isTokenConfigured: true,
      hostHeader: '127.0.0.1:4310',
      originHeader: 'not-a-valid-url',
    }).allowed).toBe(false)
  })
})

describe('core engine deep behavioral & mutation-killing invariants', () => {
  it('verifies dispatch slug trimming, parent inheritance, ready-reopen vs stopped/dropped errors, and queued dedup', () => {
    const h = createEngineHarness()

    const parent = h.engine.dispatchCreate({
      title: '---Parent---Task---',
      scope: 'parent scope',
      goalId: 'g_parent',
      driver: 'codex',
      model: 'gpt-5',
      autonomousHops: 2,
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_1' }, replyTo: 'om_1' },
    })
    expect(parent.slug).toBe('parent-task')
    expect(parent.goalId).toBe('g_parent')
    expect(parent.autonomousHops).toBe(2)
    expect(parent.assignments[0]).toMatchObject({ state: 'queued', driver: 'codex', model: 'gpt-5' })
    expect(h.events.find(event_ => event_.type === 'ticket.created' && event_.ticketId === parent.id)).toMatchObject({
      driver: 'codex',
      model: 'gpt-5',
    })

    const fallbackSlugTicket = h.engine.dispatchCreate({
      title: '---!!!---',
      scope: 'child scope',
      parentTicketId: parent.id,
      driver: '',
      model: '',
    })
    expect(fallbackSlugTicket.slug).toBe('ticket')
    expect(fallbackSlugTicket.parentTicketId).toBe(parent.id)
    expect(fallbackSlugTicket.goalId).toBe('g_parent')
    expect(fallbackSlugTicket.channels).toEqual(parent.channels)
    expect(fallbackSlugTicket.assignments[0].driver).toBeUndefined()
    expect(fallbackSlugTicket.assignments[0].model).toBeUndefined()

    expect(() => h.engine.dispatchCreate({
      title: 'Orphan',
      scope: 's',
      parentTicketId: 't_nonexistent',
    })).toThrow(DomainError)

    const afterQueuedFollowup = h.engine.dispatchFollowup({
      ticketId: parent.id,
      text: 'extra note while queued',
      autonomousHops: 3,
    })
    expect(afterQueuedFollowup.assignments).toHaveLength(1)
    expect(afterQueuedFollowup.autonomousHops).toBe(3)
    expect(h.resumed).toHaveLength(0)

    h.engine.assignmentStarted(parent.id, parent.assignments[0].id)
    h.engine.dispatchFollowup({ ticketId: parent.id, text: 'live followup' })
    expect(h.delivered).toHaveLength(1)

    h.engine.report(parent.id, { state: 'ready', summary: 'done v1', at: '2026-12-01T10:01:00.000Z' })
    expect(h.repo.tickets.get(parent.id)?.ended?.reason).toBe('ready')
    const reopened = h.engine.dispatchFollowup({
      ticketId: parent.id,
      text: 'reopen ready ticket',
      driver: 'claude',
      model: 'opus',
    })
    expect(reopened.ended).toBeUndefined()
    expect(reopened.assignments).toHaveLength(2)
    expect(reopened.assignments[1]).toMatchObject({ state: 'queued', driver: 'claude', model: 'opus' })
    expect(h.resumed.at(-1)?.ticketId).toBe(parent.id)

    h.engine.assignmentStarted(parent.id, reopened.assignments[1].id)
    h.engine.report(parent.id, { state: 'dropped', summary: 'not doable', at: '2026-12-01T10:02:00.000Z' })
    expect(() => h.engine.dispatchFollowup({ ticketId: parent.id, text: 'try dropped' })).toThrow(/has ended/)

    const stoppedT = h.engine.dispatchCreate({ title: 'To Stop', scope: 's' })
    h.engine.stopTicket(stoppedT.id, 'user abort')
    expect(() => h.engine.dispatchFollowup({ ticketId: stoppedT.id, text: 'try stopped' })).toThrow(/was stopped/)
  })

  it('verifies goal failure auto-pause, ready reset only when consecutiveFailures > 0, progress notify, and reported event flags', () => {
    const h = createEngineHarness()
    const goal: Goal = {
      id: 'g1',
      slug: 'goal-one',
      title: 'Goal One',
      status: 'active',
      wikiPath: 'goals/goal-one.md',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_g' } },
      consecutiveFailures: 0,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T09:00:00.000Z',
    }
    h.repo.goals.create(goal)

    const t1 = h.engine.dispatchCreate({
      title: 'Goal Work 1',
      scope: 'work',
      goalId: 'g1',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_g' }, replyTo: 'om_g' },
    })
    h.engine.assignmentStarted(t1.id, t1.assignments[0].id)

    h.engine.report(t1.id, {
      state: 'progress',
      summary: 'silent progress',
      notify: true,
      silent: true,
      requestTicket: { title: 'Sub', scope: 'sub-scope' },
      at: '2026-12-01T10:01:00.000Z',
    })
    expect(h.outbox).toHaveLength(0)
    const reportedEvent1 = h.events.findLast(event_ => event_.type === 'assignment.reported')!
    expect(reportedEvent1).toMatchObject({
      type: 'assignment.reported',
      state: 'progress',
      silent: true,
      notify: true,
      requestTicket: { title: 'Sub', scope: 'sub-scope' },
    })

    h.engine.report(t1.id, {
      state: 'progress',
      summary: 'unnotified progress',
      at: '2026-12-01T10:01:10.000Z',
    })
    expect(h.outbox).toHaveLength(0)
    const reportedEvent2 = h.events.findLast(event_ => event_.type === 'assignment.reported')!
    expect('silent' in reportedEvent2).toBe(false)
    expect('notify' in reportedEvent2).toBe(false)
    expect('requestTicket' in reportedEvent2).toBe(false)

    h.engine.report(t1.id, {
      state: 'waiting',
      summary: ' '.repeat(3),
      notify: true,
      at: '2026-12-01T10:01:20.000Z',
    })
    expect(h.outbox).toHaveLength(0)

    const resumedForWait = h.engine.dispatchFollowup({ ticketId: t1.id, text: 'continue' })
    h.engine.assignmentStarted(t1.id, resumedForWait.assignments.at(-1)!.id)
    h.engine.report(t1.id, {
      state: 'progress',
      summary: '  milestone reached  ',
      notify: true,
      at: '2026-12-01T10:01:30.000Z',
    })
    expect(h.outbox).toHaveLength(1)
    expect(h.outbox[0]).toMatchObject({ kind: 'proactive', text: 'milestone reached', ticketId: t1.id })

    h.setNow('2026-12-01T10:05:00.000Z')
    h.engine.report(t1.id, { state: 'ready', summary: 'clean finish', at: '2026-12-01T10:05:00.000Z' })
    expect(h.repo.goals.get('g1')?.updatedAt).toBe('2026-12-01T09:00:00.000Z')

    for (let index = 1; index <= 2; index += 1) {
      const tf = h.engine.dispatchCreate({ title: `Fail ${index}`, scope: 's', goalId: 'g1' })
      h.engine.assignmentStarted(tf.id, tf.assignments[0].id)
      h.engine.report(tf.id, { state: 'failed', summary: 'boom', at: '2026-12-01T10:06:00.000Z' })
    }
    expect(h.repo.goals.get('g1')).toMatchObject({ consecutiveFailures: 2, status: 'active' })

    const tReset = h.engine.dispatchCreate({ title: 'Recover', scope: 's', goalId: 'g1' })
    h.engine.assignmentStarted(tReset.id, tReset.assignments[0].id)
    h.setNow('2026-12-01T10:07:00.000Z')
    h.engine.report(tReset.id, { state: 'ready', summary: 'recovered', at: '2026-12-01T10:07:00.000Z' })
    expect(h.repo.goals.get('g1')).toMatchObject({ consecutiveFailures: 0, status: 'active', updatedAt: '2026-12-01T10:07:00.000Z' })

    for (let index = 1; index <= 3; index += 1) {
      const tf = h.engine.dispatchCreate({ title: `HardFail ${index}`, scope: 's', goalId: 'g1' })
      h.engine.assignmentStarted(tf.id, tf.assignments[0].id)
      h.engine.report(tf.id, { state: 'failed', summary: 'boom', at: '2026-12-01T10:08:00.000Z' })
    }
    expect(h.repo.goals.get('g1')).toMatchObject({ consecutiveFailures: 3, status: 'paused' })
    expect(h.events.some(event_ => event_.type === 'goal.auto_paused' && event_.goalId === 'g1' && event_.consecutiveFailures === 3)).toBe(true)
  })

  it('verifies intake goal cooldown/pause suppression, eval busy extension, policy-change reassess, and attach cancellation', () => {
    const h = createEngineHarness('2026-12-01T10:00:00.000Z')
    h.repo.goals.create({
      id: 'g_cool',
      slug: 'cool-goal',
      title: 'Cooldown Goal',
      status: 'active',
      cooldownUntil: '2026-12-01T10:10:00.000Z',
      wikiPath: 'goals/cool.md',
      channel: { source: 'local', thread: { source: 'local', id: 'web-main' } },
      consecutiveFailures: 0,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T09:00:00.000Z',
    })

    expect(h.engine.receive(makeTrigger({
      id: 'tr_cool_blocked',
      source: 'cron',
      human: false,
      meta: { goalId: 'g_cool' },
    }))).toBe('filtered')
    expect(h.repo.triggers.getDisposition('tr_cool_blocked')!.filtered![0].detail).toContain('in cooldown until')

    expect(h.engine.receive(makeTrigger({
      id: 'tr_cool_urgent',
      source: 'cron',
      human: false,
      meta: { goalId: 'g_cool', urgent: true },
    }))).toBe('stored')

    h.setNow('2026-12-01T10:15:00.000Z')
    expect(h.engine.receive(makeTrigger({
      id: 'tr_cool_expired',
      source: 'cron',
      at: '2026-12-01T10:15:00.000Z',
      human: false,
      meta: { goalId: 'g_cool' },
    }))).toBe('stored')
    expect(h.engine.receive(makeTrigger({ id: 'tr_cool_expired', source: 'cron' }))).toBe('duplicate')

    const evalReference = { source: 'local', id: 'th_eval_1' }
    const evalKey = threadKey(evalReference)
    h.engine.receive(makeTrigger({ id: 'tr_eval_1', threads: [evalReference] }))
    h.engine.receive(makeTrigger({ id: 'tr_eval_2', threads: [evalReference] }))
    expect(h.repo.threads.get(evalKey)!.pending).toEqual(['tr_eval_2'])

    h.setPolicy({ paused: true })
    h.setNow('2026-12-01T10:16:00.000Z')
    h.engine.evaluateDue()
    expect(h.candidates).toHaveLength(0)

    h.setPolicy({ paused: false })
    h.setNow('2026-12-01T10:17:00.000Z')
    h.engine.evaluateDue()
    const matchingCandidates = h.candidates.filter(c => c.threadKey === evalKey)
    expect(matchingCandidates).toHaveLength(1)
    const evalId1 = matchingCandidates[0].evalId
    h.engine.candidateDelivered(evalId1)

    h.setBusy(true)
    h.setNow('2026-12-01T10:18:30.000Z')
    h.engine.evaluateDue()
    expect(h.candidates.filter(c => c.threadKey === evalKey)).toHaveLength(1)
    expect(h.repo.threads.get(evalKey)!.evaluating!.attempts).toBe(1)

    h.setBusy(false)
    h.setPolicy({ maxWorkers: 6 }, 2)
    h.engine.policyChanged()
    expect(h.canceledEvals).toContain(evalId1)
    expect(h.repo.threads.get(evalKey)!.evaluating!.triggerIds).toEqual(['tr_eval_1', 'tr_eval_2'])

    const targetTicket = h.engine.dispatchCreate({ title: 'Attach Target', scope: 's' })
    h.engine.assignmentStarted(targetTicket.id, targetTicket.assignments[0].id)
    h.engine.report(targetTicket.id, { state: 'attention', question: 'Need info', summary: 'ask', at: '2026-12-01T10:18:35.000Z' })
    const attached = h.engine.attach(targetTicket.id, 'tr_eval_1', 'extra context note')
    expect(attached.inputs.at(-1)!.text).toBe('text for tr_eval_1\nextra context note')
    expect(attached.attention!.answeredAt).toBeDefined()
    expect(h.repo.threads.get(evalKey)!.evaluating!.triggerIds).toEqual(['tr_eval_2'])
  })

  it('verifies context-thread fanout, observe would_accept, and inferred reply/stop guards', () => {
    const h = createEngineHarness()
    const targetTicket = h.engine.dispatchCreate({ title: 'Context Watcher', scope: 's' })
    h.engine.assignmentStarted(targetTicket.id, targetTicket.assignments[0].id)

    const contextThread = { source: 'feishu', id: 'oc_obs' }
    const contextKey = threadKey(contextThread)
    expect(h.engine.followForContext(targetTicket.id, contextThread)).toBe(true)
    const contextTrigger = makeTrigger({
      id: 'tr_ctx_msg',
      source: 'feishu',
      actor: { source: 'feishu', id: 'ou_listed' },
      isOwner: false,
      addressed: 'direct',
      text: 'watch-only context update',
      threads: [contextThread],
      channel: { source: 'feishu', thread: contextThread, replyTo: 'om_ctx_1' },
      meta: { chatType: 'group', chatId: 'oc_obs' },
    })
    expect(h.engine.receive(contextTrigger)).toBe('stored')
    const contextDisp = h.repo.triggers.getDisposition('tr_ctx_msg')!
    expect(contextDisp.fanout).toEqual([targetTicket.id])
    expect(contextDisp.context).toEqual([targetTicket.id])
    expect(h.repo.threads.get(contextKey)!.evaluating!.triggerIds).toEqual(['tr_ctx_msg'])

    const wouldAcceptDec = h.engine.decide('tr_ctx_msg', {
      kind: 'accept',
      title: 'Observed Task',
      scope: 'should not spawn worker',
    })
    expect(wouldAcceptDec.kind).toBe('would_accept')

    const infTrigger = makeTrigger({
      id: 'tr_inf_guard',
      source: 'feishu',
      actor: { source: 'feishu', id: 'ou_listed' },
      isOwner: false,
      strength: 'inferred',
      text: 'urgent check',
      threads: [{ source: 'feishu', id: 'oc_quiet' }],
      meta: { chatType: 'group', chatId: 'oc_quiet' },
    })
    h.repo.triggers.save(infTrigger)
    expect(h.engine.reevaluate('tr_inf_guard')).toBe(true)
    expect(h.engine.reevaluate('tr_inf_guard')).toBe(false)
    expect(h.engine.decide('tr_inf_guard', { kind: 'direct_reply', text: 'hi' }).reasons[0].code).toBe('inferred_cannot_reply')
    expect(h.engine.reevaluate('tr_inf_guard')).toBe(true)
    expect(h.engine.decide('tr_inf_guard', { kind: 'stop' }).reasons[0].code).toBe('stop_not_explicit')
  })

  it('verifies tickets channel replyTo update, ack dedup, 3x interruption breaker, and unread owner return to Eval', () => {
    const h = createEngineHarness()
    const mainThread = { source: 'feishu', id: 'oc_main' }
    const mainKey = threadKey(mainThread)
    h.engine.receive(makeTrigger({
      id: 'tr_orig',
      source: 'feishu',
      addressed: 'direct',
      threads: [mainThread],
      channel: { source: 'feishu', thread: mainThread, replyTo: 'om_first' },
      meta: { chatType: 'group', chatId: 'oc_main' },
    }))
    const acceptDec = h.engine.decide('tr_orig', {
      kind: 'accept',
      title: 'Channel & Interrupt Test',
      scope: 'test scope',
      acknowledgement: 'On my way!',
    })
    const ticketId = acceptDec.ticketId!
    expect(h.outbox.filter(m => m.kind === 'ack')).toHaveLength(1)
    expect(h.engine.ack(ticketId, 'tr_orig', 'duplicate ack')).toBe(false)

    h.engine.receive(makeTrigger({
      id: 'tr_h_follow',
      source: 'feishu',
      addressed: 'direct',
      human: true,
      threads: [mainThread],
      channel: { source: 'feishu', thread: mainThread, replyTo: 'om_human_2' },
      meta: { chatType: 'group', chatId: 'oc_main' },
    }))
    expect(h.repo.tickets.get(ticketId)!.channels[0].replyTo).toBe('om_human_2')
    expect(h.repo.tickets.get(ticketId)!.channels[0].meta!.reactToMessageId).toBe('om_human_2')

    h.engine.receive(makeTrigger({
      id: 'tr_b_follow',
      source: 'feishu',
      actor: { source: 'feishu', id: 'bot_ci' },
      isOwner: false,
      human: false,
      threads: [mainThread],
      channel: { source: 'feishu', thread: mainThread, replyTo: 'om_bot_3' },
      meta: { chatType: 'group', chatId: 'oc_main' },
    }))
    expect(h.repo.tickets.get(ticketId)!.channels[0].replyTo).toBe('om_human_2')

    expect(h.engine.requestStatus(ticketId)).toBe(false)
    const firstAsgId = h.repo.tickets.get(ticketId)!.assignments[0].id
    h.engine.assignmentStarted(ticketId, firstAsgId)
    expect(h.engine.requestStatus(ticketId)).toBe(true)
    h.engine.assignmentInterrupted(ticketId, firstAsgId)

    const secondAsgId = h.repo.tickets.get(ticketId)!.assignments[1].id
    h.engine.assignmentStarted(ticketId, secondAsgId)
    h.engine.assignmentInterrupted(ticketId, secondAsgId)

    const thirdAsgId = h.repo.tickets.get(ticketId)!.assignments[2].id
    h.engine.assignmentStarted(ticketId, thirdAsgId)
    h.engine.assignmentInterrupted(ticketId, thirdAsgId)

    const tripped = h.repo.tickets.get(ticketId)!
    expect(tripped.assignments).toHaveLength(3)
    expect(tripped.delivery!.error).toContain('3 consecutive times')

    const retried = h.engine.retryTicket(ticketId)
    expect(retried.delivery).toBeUndefined()
    expect(retried.assignments).toHaveLength(4)

    const extraThread = { source: 'feishu', id: 'oc_extra' }
    const extraKey = threadKey(extraThread)
    h.engine.followForContext(ticketId, extraThread)
    h.engine.markUnrelated(ticketId, extraKey, 'off-topic')
    expect(h.repo.tickets.get(ticketId)!.follows).toEqual([])
    expect(h.engine.unsubscribe(extraKey)).toBe(false)
    expect(h.engine.unsubscribe(mainKey)).toBe(true)

    h.engine.stopTicket(ticketId, 'done')
    const mainThreadAfterStop = h.repo.threads.get(mainKey)!
    const queuedOrEvaluating = [
      ...(mainThreadAfterStop.evaluating?.triggerIds ?? []),
      ...mainThreadAfterStop.pending,
    ]
    expect(queuedOrEvaluating).toContain('tr_h_follow')
  })
})

describe('core engine edge transitions: open follows, attach reopen, decision defaults, and thread promotion', () => {
  it('covers open vs closed follows on ready report, deliveredAt preservation, inputsRead, and deliveryFailed', () => {
    const h = createEngineHarness('2026-12-01T12:00:00.000Z')
    const ticket = h.engine.dispatchCreate({
      title: 'Follow Hold Ticket',
      scope: 'initial work',
    })
    const asg1 = ticket.assignments[0].id
    const in1 = ticket.inputs[0].id
    h.engine.assignmentStarted(ticket.id, asg1)

    // Deliver input at T1, then re-call inputsDelivered at T2 -> original deliveredAt is preserved!
    h.setNow('2026-12-01T12:01:00.000Z')
    h.engine.inputsDelivered(ticket.id, asg1, [in1])
    const firstDeliveredAt = h.repo.tickets.get(ticket.id)!.inputs[0].deliveredAt
    expect(firstDeliveredAt).toBe('2026-12-01T12:01:00.000Z')
    expect(h.repo.tickets.get(ticket.id)!.undelivered).toEqual([])

    h.setNow('2026-12-01T12:02:00.000Z')
    h.engine.inputsDelivered(ticket.id, asg1, [in1])
    expect(h.repo.tickets.get(ticket.id)!.inputs[0].deliveredAt).toBe('2026-12-01T12:01:00.000Z')

    // inputsRead sets both deliveredAt (if missing) and readAt, and removes from undelivered
    const afterNote = h.engine.note(ticket.id, 'owner note')
    const noteId = afterNote.inputs.at(-1)!.id
    h.setNow('2026-12-01T12:03:00.000Z')
    h.engine.inputsRead(ticket.id, [noteId])
    const readInput = h.repo.tickets.get(ticket.id)!.inputs.find(index => index.id === noteId)!
    expect(readInput.deliveredAt).toBe('2026-12-01T12:03:00.000Z')
    expect(readInput.readAt).toBe('2026-12-01T12:03:00.000Z')
    expect(h.repo.tickets.get(ticket.id)!.undelivered).not.toContain(noteId)

    // Attention answeredAt already set is NOT overwritten by subsequent non-attention report
    h.engine.report(ticket.id, { state: 'attention', question: 'confirm?', summary: 'q', at: '2026-12-01T12:03:10.000Z' })
    h.setNow('2026-12-01T12:03:20.000Z')
    h.engine.note(ticket.id, 'confirmed')
    const answeredTimestamp = h.repo.tickets.get(ticket.id)!.attention!.answeredAt
    expect(answeredTimestamp).toBe('2026-12-01T12:03:20.000Z')

    h.setNow('2026-12-01T12:04:00.000Z')
    h.engine.report(ticket.id, { state: 'progress', summary: 'working', at: '2026-12-01T12:04:00.000Z' })
    expect(h.repo.tickets.get(ticket.id)!.attention!.answeredAt).toBe('2026-12-01T12:03:20.000Z')

    // Open follow keeps ticket open on `ready` report!
    const followReference = { source: 'feishu', id: 'oc_obs' }
    h.engine.followForContext(ticket.id, followReference)
    h.engine.followForContext(ticket.id, followReference) // idempotent duplicate follow check
    expect(h.repo.tickets.get(ticket.id)!.follows).toHaveLength(1)

    const stillLive = h.engine.report(ticket.id, { state: 'ready', summary: 'awaiting followed thread', at: '2026-12-01T12:05:00.000Z' })
    expect(stillLive.ended).toBeUndefined()
    expect(stillLive.assignments[0].state).toBe('completed')

    // Removing follow via markUnrelated, resuming, and reporting `ready` now closes the ticket
    h.engine.markUnrelated(ticket.id, threadKey(followReference), 'done watching')
    const resumed = h.engine.dispatchFollowup({ ticketId: ticket.id, text: 'wrap up' })
    h.engine.assignmentStarted(ticket.id, resumed.assignments.at(-1)!.id)
    const closedReady = h.engine.report(ticket.id, { state: 'ready', summary: 'all done', at: '2026-12-01T12:06:00.000Z' })
    expect(closedReady.ended?.reason).toBe('ready')
    expect(() => h.engine.report(ticket.id, { state: 'progress', summary: 'late', at: '2026-12-01T12:07:00.000Z' })).toThrow(/has ended/)
    expect(() => h.engine.note(ticket.id, 'late note')).toThrow(/has ended/)
    expect(h.engine.requestStatus(ticket.id)).toBe(false)
    expect(h.engine.followForContext(ticket.id, followReference)).toBe(false)
  })

  it('covers attach onto ready/stopped/dropped/handedBack tickets, decision reason codes, and bindThread own promotion', () => {
    const h = createEngineHarness('2026-12-01T13:00:00.000Z')

    // 1. Decision outcome default reason codes for stop, ignore, unavailable, direct_reply, and scopeMeta/cell propagation
    const vipThread = { source: 'feishu', id: 'oc_obs' }
    const vipKey = threadKey(vipThread)
    h.engine.receive(makeTrigger({
      id: 'tr_unlisted_vip',
      source: 'feishu',
      actor: { source: 'feishu', id: 'u_outsider' },
      isOwner: false,
      addressed: 'direct',
      threads: [vipThread],
      meta: { chatType: 'group', chatId: 'oc_obs' },
    }))
    // Gate resolved via admission_cell (`unlistedAddressed: explicit` in `vip` row) -> carries `cell` and `scopeMeta` into mandate!
    const vipAccept = h.engine.decide('tr_unlisted_vip', {
      kind: 'accept',
      title: '---VIP---Request---',
      scope: 'vip scope',
      matchedRules: ['r_auto'],
    })
    expect(vipAccept).toMatchObject({
      kind: 'accept',
      matchedRules: ['r_auto'],
      reasons: [{ code: 'accepted' }],
    })
    const vipTicket = h.repo.tickets.get(vipAccept.ticketId!)!
    expect(vipTicket.slug).toBe('vip-request')
    expect(vipTicket.mandate).toMatchObject({
      cell: 'unlistedAddressed',
      scope: 'oc_obs',
      scopeMeta: { chatType: 'group', chatId: 'oc_obs' },
    })
    // Now `vipKey` has an own ticket; close it as `ready` with autonomousHops=2, then `attach` a new trigger to verify reopen + hops reset!
    h.engine.assignmentStarted(vipTicket.id, vipTicket.assignments[0].id)
    vipTicket.autonomousHops = 2
    h.repo.tickets.save(vipTicket)
    h.engine.report(vipTicket.id, { state: 'ready', summary: 'v1 ready', at: '2026-12-01T13:01:00.000Z' })

    // Create triggers for stop, ignore, unavailable, direct_reply
    for (const [id, kind, expectedCode] of [
      ['tr_stop', 'stop', 'stopped'],
      ['tr_ign', 'ignore', 'ignored'],
      ['tr_unavail', 'unavailable', 'unavailable'],
    ] as const) {
      h.engine.receive(makeTrigger({ id, threads: [{ source: 'local', id: `th_${id}` }] }))
      const dec = h.engine.decide(id, { kind })
      expect(dec.reasons).toEqual([{ code: expectedCode }])
    }

    h.engine.receive(makeTrigger({ id: 'tr_dreply', threads: [{ source: 'local', id: 'th_dreply' }] }))
    const replyDec = h.engine.decide('tr_dreply', { kind: 'direct_reply', text: 'quick answer' })
    expect(replyDec).toMatchObject({ kind: 'direct_reply', replyText: 'quick answer', reasons: [{ code: 'direct_reply' }] })

    // Reopen `ready` ticket via `attach` (also promotes context subscription to own subscription!)
    const sharedReference = { source: 'local', id: 'th_attach_reopen' }
    h.engine.receive(makeTrigger({ id: 'tr_to_attach', threads: [sharedReference] }))
    const reopenedViaAttach = h.engine.attach(vipTicket.id, 'tr_to_attach')
    expect(reopenedViaAttach.ended).toBeUndefined()
    expect(reopenedViaAttach.autonomousHops).toBe(0)
    expect(h.repo.threads.get(threadKey(sharedReference))!.subscriptions).toContain(vipTicket.id)

    // Handback prevents re-attaching the same trigger back to the same ticket (`handedBackHere`)
    expect(h.engine.handback(vipTicket.id, 'tr_to_attach', 'wrong ticket')).toBe(true)
    expect(() => h.engine.attach(vipTicket.id, 'tr_to_attach')).toThrow(/handed back/)

    // Stopped and dropped tickets reject `attach` with distinct DomainError codes
    const droppedT = h.engine.dispatchCreate({ title: 'Drop Attach', scope: 's' })
    h.engine.assignmentStarted(droppedT.id, droppedT.assignments[0].id)
    h.engine.report(droppedT.id, { state: 'dropped', summary: 'drop', at: '2026-12-01T13:02:00.000Z' })
    expect(() => h.engine.attach(droppedT.id, 'tr_to_attach')).toThrow(/has ended/)

    const stoppedT = h.engine.dispatchCreate({ title: 'Stop Attach', scope: 's' })
    h.engine.stopTicket(stoppedT.id, 'stop')
    expect(() => h.engine.attach(stoppedT.id, 'tr_to_attach')).toThrow(/was stopped/)

    // End ticket cancels queued/running assignments vs completes on ready
    const queuedCancelT = h.engine.dispatchCreate({ title: 'Queued Cancel', scope: 's' })
    const endedStopped = h.engine.stopTicket(queuedCancelT.id, 'cancel queued')
    expect(endedStopped.assignments[0].state).toBe('cancelled')
    expect(vipKey).toBeTruthy()
  })
})

describe('core part, intake, evals, tickets, and assignments fine-grained boundary killers', () => {
  it('covers part helpers: buildGateFields, effectiveModeForTrigger, isHandedBackFromTicket, hasOwnThreadTickets, and enqueueForEval dedup', () => {
    const h = createEngineHarness('2026-12-01T14:00:00.000Z')
    // Trigger with explicit mode overrides gate & sourceMode
    const modeReference = { source: 'local', id: 'th_mode_ovr' }
    h.engine.receive(makeTrigger({ id: 'tr_mode_ovr', mode: 'observe', threads: [modeReference] }))
    expect(h.engine.candidate('tr_mode_ovr')?.mode).toBe('observe')

    // Denied trigger falls back to sourceMode in candidate if manually enqueued
    const deniedTrigger = makeTrigger({
      id: 'tr_denied_cand',
      source: 'custom',
      actor: { source: 'custom', id: 'u_stranger' },
      isOwner: false,
      threads: [{ source: 'custom', id: 'th_denied_cand' }],
    })
    h.repo.triggers.save(deniedTrigger)
    h.engine.reevaluate('tr_denied_cand')
    expect(h.engine.candidate('tr_denied_cand')?.mode).toBe('auto')

    // enqueueForEval when evaluating is active: ignores duplicate triggerId in triggerIds and in pending
    const dupReference = { source: 'local', id: 'th_dup_eval' }
    const dupKey = threadKey(dupReference)
    h.engine.receive(makeTrigger({ id: 'tr_dup_1', threads: [dupReference] }))
    h.engine.receive(makeTrigger({ id: 'tr_dup_2', threads: [dupReference] }))
    // Re-handback tr_dup_1 and tr_dup_2 onto the same active thread -> neither duplicates in triggerIds or pending!
    const helperTicket = h.engine.dispatchCreate({ title: 'Handback Source', scope: 's' })
    h.engine.handback(helperTicket.id, 'tr_dup_1', 'dup1')
    h.engine.handback(helperTicket.id, 'tr_dup_2', 'dup2')
    expect(h.repo.threads.get(dupKey)!.evaluating!.triggerIds).toEqual(['tr_dup_1'])
    expect(h.repo.threads.get(dupKey)!.pending).toEqual(['tr_dup_2'])

    // hasOwnThreadTickets ignores context-only subscriptions and stopped tickets, recognizes live/ready own tickets
    const contextOnlyReference = { source: 'custom', id: 'th_ctx_only' }
    h.engine.followForContext(helperTicket.id, contextOnlyReference)
    // Stranger unaddressed message on context-only thread does NOT get followup fallback -> filtered!
    expect(h.engine.receive(makeTrigger({
      id: 'tr_stranger_ctx_only',
      source: 'custom',
      actor: { source: 'custom', id: 'u_stranger' },
      isOwner: false,
      threads: [contextOnlyReference],
    }))).toBe('stored') // stored because it fanned out to context ticket, WHILE also filtered from Eval!
    expect(h.repo.triggers.getDisposition('tr_stranger_ctx_only')?.filtered?.[0]?.code).toBe('filtered_not_listed')
    expect(h.repo.threads.get(threadKey(contextOnlyReference))?.evaluating).toBeUndefined()

    // Bind as own -> removes from thread.context, and stopping the ticket makes hasOwnThreadTickets false again
    h.engine.receive(makeTrigger({ id: 'tr_own_bind', source: 'custom', addressed: 'direct', threads: [contextOnlyReference] }))
    h.engine.attach(helperTicket.id, 'tr_own_bind', '') // empty note does NOT append trailing newline!
    expect(h.repo.tickets.get(helperTicket.id)!.inputs.at(-1)!.text).toBe('text for tr_own_bind')
    expect(h.repo.threads.get(threadKey(contextOnlyReference))!.context).toEqual([])
    h.engine.stopTicket(helperTicket.id, 'stop')
    expect(h.engine.receive(makeTrigger({
      id: 'tr_after_stop_stranger',
      source: 'custom',
      actor: { source: 'custom', id: 'u_stranger' },
      isOwner: false,
      threads: [contextOnlyReference],
    }))).toBe('filtered')
  })

  it('covers intake human goal bypass, inferred trusted builtin, idle context non-resume, and eval timeout/finished guards', () => {
    const h = createEngineHarness('2026-12-01T15:00:00.000Z')
    h.repo.goals.create({
      id: 'g_paused',
      slug: 'paused-goal',
      title: 'Paused Goal',
      status: 'paused',
      wikiPath: 'goals/paused.md',
      channel: { source: 'local', thread: { source: 'local', id: 'web-main' } },
      consecutiveFailures: 0,
      createdAt: '2026-12-01T14:00:00.000Z',
      updatedAt: '2026-12-01T14:00:00.000Z',
    })

    // Non-human proactive trigger for paused goal is filtered, while human trigger with goalId is NOT suppressed!
    expect(h.engine.receive(makeTrigger({
      id: 'tr_goal_bot',
      source: 'feishu',
      actor: { source: 'feishu', id: 'bot_ci' },
      isOwner: false,
      human: false,
      meta: { goalId: 'g_paused', chatType: 'group', chatId: 'oc_main' },
    }))).toBe('filtered')
    expect(h.engine.receive(makeTrigger({
      id: 'tr_goal_human',
      source: 'local',
      human: true,
      meta: { goalId: 'g_paused' },
    }))).toBe('stored')
    const goalDec = h.engine.decide('tr_goal_human', { kind: 'accept', title: 'Human Goal Work', scope: 's' })
    expect(h.repo.tickets.get(goalDec.ticketId!)!.goalId).toBe('g_paused')

    // Inferred trigger on builtin local source does NOT get automatic `addressed: 'direct'`
    h.engine.receive(makeTrigger({
      id: 'tr_local_inf',
      source: 'local',
      strength: 'inferred',
      text: 'urgent inferred local',
    }))
    expect(h.repo.triggers.get('tr_local_inf')!.addressed).toBeUndefined()

    // Non-human bot message delivered to an idle context-followed ticket does NOT spawn a new queued assignment!
    const waitingTicket = h.engine.dispatchCreate({ title: 'Waiting Context Ticket', scope: 's' })
    h.engine.assignmentStarted(waitingTicket.id, waitingTicket.assignments[0].id)
    h.engine.report(waitingTicket.id, { state: 'waiting', summary: 'waiting', at: '2026-12-01T15:01:00.000Z' })
    const botContextReference = { source: 'feishu', id: 'oc_obs' }
    h.engine.followForContext(waitingTicket.id, botContextReference)
    h.engine.receive(makeTrigger({
      id: 'tr_bot_ctx_idle',
      source: 'feishu',
      actor: { source: 'feishu', id: 'bot_ci' },
      isOwner: false,
      human: false,
      text: 'urgent bot ctx',
      threads: [botContextReference],
      meta: { chatType: 'group', chatId: 'oc_obs' },
    }))
    // Input added to waitingTicket, but NO 2nd assignment queued because isOwn=false and human=false!
    expect(h.repo.tickets.get(waitingTicket.id)!.assignments).toHaveLength(1)

    // Eval timeout after 2 attempts produces `unavailable` decision with `timeout` reason and cancels assessor
    const toReference = { source: 'local', id: 'th_timeout' }
    h.engine.receive(makeTrigger({ id: 'tr_timeout', threads: [toReference] }))
    h.setNow('2026-12-01T15:01:00.000Z')
    h.engine.evaluateDue() // attempt 1
    const timeoutEvalId = h.repo.threads.get(threadKey(toReference))!.evaluating!.id
    h.setNow('2026-12-01T15:03:00.000Z')
    h.engine.evaluateDue() // attempt 2
    h.setNow('2026-12-01T15:05:00.000Z')
    h.engine.evaluateDue() // timeout!
    expect(h.canceledEvals).toContain(timeoutEvalId)
    const timeoutDecId = h.repo.triggers.getDisposition('tr_timeout')!.decisionId!
    expect(h.repo.decisions.get(timeoutDecId)).toMatchObject({
      kind: 'unavailable',
      reasons: [{ code: 'timeout' }],
    })
    expect(() => h.engine.decide('tr_timeout', { kind: 'ignore' })).toThrow(/No active evaluation/)
    expect(() => h.engine.decide('tr_unknown_xyz', { kind: 'ignore' })).toThrow(/Unknown trigger/)

    // Policy revision mismatch at decide() time triggers reassessForPolicyChange
    const polReference = { source: 'local', id: 'th_pol_decide' }
    h.engine.receive(makeTrigger({ id: 'tr_pol_decide', threads: [polReference] }))
    h.setPolicy({ maxWorkers: 2 }, 99)
    const reassessDec = h.engine.decide('tr_pol_decide', { kind: 'ignore' })
    expect(reassessDec.reasons[0].code).toBe('policy_changed')
    expect(h.repo.threads.get(threadKey(polReference))!.evaluating!.policyRevision).toBe(99)
  })

  it('covers assignments & tickets edge branches: waiting notify, blocked state, ack without channel, and report markRead', () => {
    const h = createEngineHarness('2026-12-01T16:00:00.000Z')

    // Trigger without channel -> ack returns false
    h.engine.receive(makeTrigger({ id: 'tr_no_chan', channel: undefined }))
    const noChanDec = h.engine.decide('tr_no_chan', { kind: 'accept', title: 'No Channel', scope: 's' })
    const noChanTicketId = noChanDec.ticketId!
    expect(h.engine.ack(noChanTicketId, 'tr_no_chan', 'ack')).toBe(false)
    expect(() => h.engine.ack(noChanTicketId, 'tr_missing', 'ack')).toThrow(/Unknown trigger/)
    expect(() => h.engine.handback(noChanTicketId, 'tr_missing', 'hb')).toThrow(/Unknown trigger/)
    expect(() => h.engine.assignmentStarted(noChanTicketId, 'asg_missing')).toThrow(/Unknown assignment/)
    expect(() => h.engine.assignmentInterrupted(noChanTicketId, 'asg_missing')).toThrow(/Unknown assignment/)

    // Waiting report with non-empty summary & notify=true sends proactive outbox AND marks assignment completed
    const chanTicket = h.engine.dispatchCreate({
      title: 'Waiting Notify & Blocked',
      scope: 's',
      channel: { source: 'feishu', thread: { source: 'feishu', id: 'oc_main' }, replyTo: 'om_w1' },
    })
    const asgId = chanTicket.assignments[0].id
    const initInputId = chanTicket.inputs[0].id
    h.engine.assignmentStarted(chanTicket.id, asgId)
    h.engine.inputsDelivered(chanTicket.id, asgId, [initInputId])

    // Calling dispatchFollowup at identical `now` hits deterministic input.id dedup (1 input); advancing `now` adds a 2nd undelivered input!
    const dedupedSameTick = h.engine.dispatchFollowup({ ticketId: chanTicket.id, text: 'deduped at same tick' })
    expect(dedupedSameTick.inputs).toHaveLength(1)
    h.setNow('2026-12-01T16:00:30.000Z')
    const withUnseenNote = h.engine.dispatchFollowup({ ticketId: chanTicket.id, text: 'undelivered second input' })
    expect(withUnseenNote.inputs).toHaveLength(2)

    const afterWait = h.engine.report(chanTicket.id, {
      state: 'waiting',
      summary: 'waiting on CI pipeline',
      notify: true,
      at: '2026-12-01T16:01:00.000Z',
    })
    expect(afterWait.assignments[0].state).toBe('completed')
    expect(afterWait.assignments[0].endedAt).toBe('2026-12-01T16:00:30.000Z')
    expect(afterWait.inputs[0].readAt).toBe('2026-12-01T16:00:30.000Z')
    expect(afterWait.inputs[1].readAt).toBeUndefined()
    expect(afterWait.undelivered).toEqual([afterWait.inputs[1].id])
    expect(h.outbox.at(-1)).toMatchObject({ kind: 'proactive', text: 'waiting on CI pipeline' })

    // Terminal report (`ready` or `blocked`) with notify=true does NOT send duplicate proactive progress notify!
    const outboxBeforeBlocked = h.outbox.length
    const resumed = h.engine.dispatchFollowup({ ticketId: chanTicket.id, text: 'resume for blocked' })
    h.engine.assignmentStarted(chanTicket.id, resumed.assignments[1].id)
    const afterBlocked = h.engine.report(chanTicket.id, {
      state: 'blocked',
      summary: 'missing credentials',
      notify: true,
      at: '2026-12-01T16:02:00.000Z',
    })
    expect(afterBlocked.assignments[1].state).toBe('completed')
    expect(afterBlocked.ended).toBeUndefined()
    expect(h.outbox).toHaveLength(outboxBeforeBlocked)

    // Failed report sets assignment.state = 'failed' (not 'completed')
    const retried = h.engine.retryTicket(chanTicket.id)
    h.engine.assignmentStarted(chanTicket.id, retried.assignments[2].id)
    const afterFailed = h.engine.report(chanTicket.id, {
      state: 'failed',
      summary: 'build crashed',
      at: '2026-12-01T16:03:00.000Z',
    })
    expect(afterFailed.assignments[2].state).toBe('failed')
  })
})

describe('direct unit assertions on Tickets, Part, Slug, and Evals invariants', () => {
  it('tests slugifyTitle maxLength/trimming and part.ts direct helper edge cases', async () => {
    const { slugifyTitle } = await import('../../src/shared/slug.ts')
    const {
      buildGateFields,
      enqueueForEval,
      hasOwnThreadTickets,
      isHandedBackFromTicket,
    } = await import('../../src/core/engine/part.ts')

    expect(slugifyTitle('--Hello--World--', 'fb', 8)).toBe('hello-wo')
    expect(slugifyTitle('a'.repeat(80))).toHaveLength(48)
    expect(slugifyTitle('---', 'custom-fb')).toBe('custom-fb')

    expect(buildGateFields()).toEqual({})
    const emptyGate = buildGateFields({ allow: true, mode: 'auto' })
    expect('strength' in emptyGate).toBe(false)
    expect('basis' in emptyGate).toBe(false)
    expect('cell' in emptyGate).toBe(false)
    expect('scope' in emptyGate).toBe(false)

    const fullGate = buildGateFields({
      allow: true,
      mode: 'observe',
      strength: 'inferred',
      basis: 'admission_cell',
      cell: 'listedUnaddressed',
      scope: 'vip',
    })
    expect(fullGate).toEqual({
      strength: 'inferred',
      basis: 'admission_cell',
      cell: 'listedUnaddressed',
      scope: 'vip',
    })

    const h = createEngineHarness('2026-12-01T17:00:00.000Z')
    // Internal deps via fresh minimal PartDependencies
    const partDependencies = {
      repo: h.repo,
      policy: {
        isPaused: () => false,
        policyRevision: () => 3,
        isOwner: () => true,
        canControlTicket: () => true,
        resolveScope: () => ({ listened: true, observed: true }),
        gate: () => ({ allow: true as const, mode: 'auto' as const }),
        admitsInferred: () => true,
        revalidate: () => ({ ok: true as const }),
        sourceMode: () => 'auto' as const,
        maxConcurrentExecutors: () => 2,
      },
      assessor: { enqueue: () => {}, cancel: () => {} },
      executor: { startTicket: () => {}, resumeTicket: () => {}, deliverInputs: () => {}, stopTicket: () => {} },
      outbox: { enqueue: () => {} },
      events: { emit: () => {} },
      now: () => '2026-12-01T17:00:00.000Z',
      config: { evalWindowMs: 250, evalTimeoutMs: 5000 },
    }

    h.repo.triggers.saveDisposition('', { handbacks: ['t_any'], at: '2026-12-01T17:00:00.000Z' })
    expect(isHandedBackFromTicket(partDependencies, 't_any')).toBe(false)
    expect(isHandedBackFromTicket(partDependencies, 't_any', '')).toBe(false)
    expect(isHandedBackFromTicket(partDependencies, 't_other', 'tr_missing')).toBe(false)

    const evalCreated = enqueueForEval(partDependencies, {
      reference: { source: 'local', id: 'th_part_win' },
      triggerId: 'tr_win',
      at: '2026-12-01T17:00:00.000Z',
    })
    expect(evalCreated.deadlineAt).toBe('2026-12-01T17:00:00.250Z')

    // hasOwnThreadTickets returns false when ticket is ended with byOwner=true even if reason='dropped'
    const byOwnerTicket = h.engine.dispatchCreate({ title: 'ByOwner Ended', scope: 's' })
    const referenceOwn = { source: 'local', id: 'th_by_owner' }
    const keyOwn = threadKey(referenceOwn)
    h.repo.threads.save({
      key: keyOwn,
      ref: referenceOwn,
      createdAt: '2026-12-01T17:00:00.000Z',
      subscriptions: [byOwnerTicket.id],
      pending: [],
      meta: {},
    })
    expect(hasOwnThreadTickets(partDependencies, [referenceOwn])).toBe(true)
    byOwnerTicket.ended = { reason: 'dropped', byOwner: true, at: '2026-12-01T17:00:01.000Z' }
    h.repo.tickets.save(byOwnerTicket)
    expect(hasOwnThreadTickets(partDependencies, [referenceOwn])).toBe(false)
  })

  it('tests Tickets & Evals surgical invariants: multi-channel preservation, unread undelivered cleanup, multi-context filter, and candidateDelivered', async () => {
    const { Tickets } = await import('../../src/core/engine/tickets.ts')
    const { Replies } = await import('../../src/core/engine/replies.ts')

    const h = createEngineHarness('2026-12-01T18:00:00.000Z')
    const partDependencies = {
      repo: h.repo,
      policy: {
        isPaused: () => false,
        policyRevision: () => 1,
        isOwner: () => true,
        canControlTicket: () => true,
        resolveScope: () => ({ listened: true, observed: true }),
        gate: () => ({ allow: true as const, mode: 'auto' as const }),
        admitsInferred: () => true,
        revalidate: () => ({ ok: true as const }),
        sourceMode: () => 'auto' as const,
        maxConcurrentExecutors: () => 2,
      },
      assessor: { enqueue: () => {}, cancel: () => {} },
      executor: { startTicket: () => {}, resumeTicket: () => {}, deliverInputs: () => {}, stopTicket: () => {} },
      outbox: { enqueue: () => {} },
      events: { emit: () => {} },
      now: () => '2026-12-01T18:00:00.000Z',
      config: { evalWindowMs: 100, evalTimeoutMs: 5000 },
    }
    const replies = new Replies(partDependencies)
    const tickets = new Tickets(partDependencies, replies)

    // createFromTrigger with empty triggerIds falls back to [trigger.id], ignores empty goalId '', and handles unsaved trigger fallback
    const unsavedTrigger = makeTrigger({
      id: 'tr_unsaved',
      meta: { goalId: '' },
      channel: { source: 'local', thread: { source: 'local', id: 'th_c1' }, replyTo: 'm1' },
    })
    const created = tickets.createFromTrigger(unsavedTrigger, [], { title: 'Fallback TriggerIds', scope: 's' })
    expect(created.origin.triggerIds).toEqual(['tr_unsaved'])
    expect('goalId' in created).toBe(false)
    expect(created.inputs).toHaveLength(1)

    // appendChannel keeps distinct channels on same thread id if source differs, and adds new thread channel
    tickets.appendChannel(created.id, makeTrigger({
      id: 'tr_diff_src',
      source: 'feishu',
      channel: { source: 'feishu', thread: { source: 'local', id: 'th_c1' }, replyTo: 'om_diff' },
    }))
    expect(h.repo.tickets.get(created.id)!.channels).toHaveLength(2)

    // addInput with empty id '' generates fresh key instead of colliding
    const inEmpty1 = tickets.addInput(created.id, { id: '', kind: 'note', text: 'n1', at: '2026-12-01T18:00:00.000Z', isOwner: true })
    const inEmpty2 = tickets.addInput(created.id, { kind: 'note', text: 'n2', at: '2026-12-01T18:00:01.000Z', isOwner: true })
    expect(inEmpty1.input.id).not.toBe('')
    expect(inEmpty1.input.id).not.toBe(inEmpty2.input.id)

    // Multi-ticket context preservation in bindThread(isOwn=true) and markUnrelated()
    const otherTicket = tickets.createFromTrigger(makeTrigger({ id: 'tr_other' }), ['tr_other'], { title: 'Other', scope: 's' })
    const sharedContext = { source: 'feishu', id: 'oc_shared_ctx' }
    const sharedKey = threadKey(sharedContext)
    tickets.followForContext(created.id, sharedContext)
    tickets.followForContext(otherTicket.id, sharedContext)
    expect(h.repo.threads.get(sharedKey)!.context).toEqual([created.id, otherTicket.id])

    // Promoting `created` to own keeps `otherTicket` in `thread.context`!
    tickets.bindThread(created.id, sharedContext, true)
    expect(h.repo.threads.get(sharedKey)!.context).toEqual([otherTicket.id])

    // Re-adding `created` to context and calling markUnrelated removes ONLY `created`, keeping `otherTicket`!
    tickets.followForContext(created.id, sharedContext)
    tickets.markUnrelated(created.id, sharedKey, 'unrelated')
    expect(h.repo.threads.get(sharedKey)!.context).toEqual([otherTicket.id])

    // Completed assignment state is preserved (not overwritten to 'cancelled') when endTicket('stopped') runs,
    // AND unread non-origin owner trigger is removed from `ticket.undelivered` while non-trigger owner note stays!
    const completedAsg = { id: 'asg_done', state: 'completed' as const, createdAt: '2026-12-01T18:00:00.000Z', endedAt: '2026-12-01T18:00:02.000Z' }
    const runningAsg = { id: 'asg_run', state: 'running' as const, createdAt: '2026-12-01T18:00:03.000Z' }
    const current = h.repo.tickets.get(created.id)!
    current.assignments = [completedAsg, runningAsg]
    h.repo.tickets.save(current)

    const unreadOwnerTr = makeTrigger({ id: 'tr_unread_ret', threads: [{ source: 'local', id: 'th_ret' }] })
    h.repo.triggers.save(unreadOwnerTr)
    const addedTr = tickets.addInput(created.id, {
      id: 'in_unread_tr',
      kind: 'trigger',
      triggerId: 'tr_unread_ret',
      text: 'return me',
      at: '2026-12-01T18:00:04.000Z',
      isOwner: true,
    })
    expect(addedTr.ticket.undelivered).toContain('in_unread_tr')

    const ended = tickets.endTicket(created.id, 'stopped', true)
    expect(ended.assignments[0].state).toBe('completed')
    expect(ended.assignments[1].state).toBe('cancelled')
    expect(ended.undelivered).not.toContain('in_unread_tr')
    expect(ended.undelivered).toContain(inEmpty2.input.id)

    // candidateDelivered only bumps matching active evalId (does NOT bump unrelated thread's active eval!)
    const rA = { source: 'local', id: 'th_cand_a' }
    const rB = { source: 'local', id: 'th_cand_b' }
    h.engine.receive(makeTrigger({ id: 'tr_ca', threads: [rA] }))
    h.engine.receive(makeTrigger({ id: 'tr_cb', threads: [rB] }))
    const evalAId = h.repo.threads.get(threadKey(rA))!.evaluating!.id
    h.engine.candidateDelivered(evalAId)
    expect(h.repo.threads.get(threadKey(rA))!.evaluating!.attempts).toBe(1)
    expect(h.repo.threads.get(threadKey(rB))!.evaluating!.attempts).toBe(0)

    // attach with undefined note keeps exact trigger.text without "\nundefined", and active non-zero autonomousHops resets to 0 even when live
    const hopTicket = h.engine.dispatchCreate({ title: 'Hop Reset', scope: 's', autonomousHops: 3 })
    const hopAttached = h.engine.attach(hopTicket.id, 'tr_cb')
    expect(hopAttached.autonomousHops).toBe(0)
    expect(hopAttached.inputs.at(-1)!.text).toBe('text for tr_cb')
  })
})
