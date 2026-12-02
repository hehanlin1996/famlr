import type { Ticket, Trigger } from '../../src/core/index.ts'
import { describe, expect, it } from 'vitest'
import { ZodError } from 'zod'
import { resolveExecutorModel, resolveMainModel } from '../../src/agent/driver.ts'
import {
  canRetry,
  DomainError,
  followupOwners,
  isLiveTicket,
  isoTime,
  isWaitingForPerson,
  key,
  MemoryRepositories,
  runningAssignment,
  threadKey,
  ticketStage,
} from '../../src/core/index.ts'
import { mergePolicyConfig, PolicyConfigSchema } from '../../src/store/index.ts'

describe('core primitives, followupOwners, ticketStage, and MemoryRepositories', () => {
  it('computes deterministic ids and rolls back nested MemoryRepositories.atomic on error', () => {
    expect(key('feishu', 'om_1')).toBe(key('feishu', 'om_1'))
    expect(key('a', 'bc')).not.toBe(key('ab', 'c'))
    expect(isoTime('2026-11-26T10:00:00+02:00')).toBe('2026-11-26T08:00:00.000Z')
    expect(() => isoTime('not-a-date')).toThrow(RangeError)

    const repo = new MemoryRepositories()
    const t: Trigger = {
      id: key('local', '1'),
      source: 'local',
      threads: [{ source: 'local', id: 'th1' }],
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      strength: 'explicit',
      at: '2026-11-26T10:00:00.000Z',
      text: 'hello',
      meta: {},
    }
    repo.atomic(() => {
      repo.triggers.save(t)
      expect(() => repo.atomic(() => {
        repo.triggers.save({ ...t, id: key('local', '2') })
        throw new DomainError('unknownTicket')
      })).toThrow(DomainError)
    })
    expect(repo.triggers.get(key('local', '1'))).toBeDefined()
    expect(repo.triggers.get(key('local', '2'))).toBeUndefined()
  })

  it('assigns followupOwners only to isOwner triggers on non-context subscribed live or resumable tickets', () => {
    const repo = new MemoryRepositories()
    const tk: Ticket = {
      id: 'tk_1',
      slug: 'fix-bug',
      title: 'Fix bug',
      scope: 'Fix X',
      origin: { triggerId: 'tr_0', triggerIds: ['tr_0'] },
      channels: [],
      inputs: [{ id: 'in_1', kind: 'trigger', triggerId: 'tr_1', at: '2026-11-26T10:01:00.000Z', isOwner: true }],
      undelivered: ['in_1'],
      assignments: [],
      createdAt: '2026-11-26T10:00:00.000Z',
      updatedAt: '2026-11-26T10:01:00.000Z',
    }
    const stoppedTk: Ticket = {
      ...tk,
      id: 'tk_stopped',
      ended: { reason: 'stopped', at: '2026-11-26T10:02:00.000Z', byOwner: true },
    }
    const readyTk: Ticket = {
      ...tk,
      id: 'tk_ready',
      ended: { reason: 'ready', at: '2026-11-26T10:02:00.000Z' },
    }
    repo.tickets.save(tk)
    repo.tickets.save(stoppedTk)
    repo.tickets.save(readyTk)
    repo.threads.save({
      key: threadKey({ source: 'feishu', id: 'c1:m1' }),
      ref: { source: 'feishu', id: 'c1:m1' },
      createdAt: tk.createdAt,
      subscriptions: ['tk_1', 'tk_stopped', 'tk_ready'],
      context: ['tk_ready'],
      pending: [],
      meta: {},
    })
    repo.triggers.saveDisposition('tr_1', { fanout: ['tk_1'], at: tk.updatedAt })
    repo.triggers.saveDisposition('tr_hb', { handbacks: ['tk_1'], at: tk.updatedAt })

    expect(followupOwners({ id: 'tr_1', human: true, threads: [{ source: 'feishu', id: 'c1:m1' }] }, repo)).toEqual(['tk_1'])
    expect(followupOwners({ id: 'tr_1', human: false, threads: [{ source: 'feishu', id: 'c1:m1' }] }, repo)).toEqual([])
    expect(followupOwners({ id: 'tr_hb', human: true, threads: [{ source: 'feishu', id: 'c1:m1' }] }, repo)).toEqual([])
  })

  it('ranks ticketStage strictly in precedence order and computes canRetry and predicates', () => {
    const base: Ticket = {
      id: 'tk_1',
      slug: 'work',
      title: 'Work',
      scope: 'Scope',
      origin: { triggerId: 'tr_0', triggerIds: ['tr_0'] },
      channels: [],
      inputs: [],
      undelivered: [],
      assignments: [{ id: 'as_1', state: 'running', createdAt: '2026-11-26T10:00:00.000Z', report: { state: 'blocked', summary: 'stuck', at: '2026-11-26T10:05:00.000Z' } }],
      createdAt: '2026-11-26T10:00:00.000Z',
      updatedAt: '2026-11-26T10:05:00.000Z',
    }
    expect(isLiveTicket(base)).toBe(true)
    expect(runningAssignment(base)?.id).toBe('as_1')
    expect(isWaitingForPerson(base)).toBe(true)
    expect(ticketStage(base)).toEqual({ stage: 'person', action: 'blocked' })
    expect(canRetry(base)).toBe(true)
    expect(ticketStage({ ...base, attention: { id: 'att_1', question: 'Which DB?', at: '2026-11-26T10:06:00.000Z' } }))
      .toEqual({ stage: 'person', action: 'answer' })
    expect(ticketStage({ ...base, delivery: { error: 'pane missing', at: '2026-11-26T10:07:00.000Z' } }))
      .toEqual({ stage: 'person', action: 'delivery' })
    expect(ticketStage({ ...base, ended: { reason: 'stopped', at: '2026-11-26T10:08:00.000Z', byOwner: true } }))
      .toEqual({ stage: 'ended', reason: 'stopped' })
    expect(ticketStage({ ...base, assignments: [{ id: 'as_2', state: 'completed', createdAt: '2026-11-26T10:00:00.000Z', report: { state: 'waiting', summary: 'waiting PR', at: '2026-11-26T10:01:00.000Z' } }] }))
      .toEqual({ stage: 'idle' })
    expect(ticketStage({ ...base, undelivered: ['in_1'], assignments: [] }))
      .toEqual({ stage: 'working', action: 'queued' })
    expect(ticketStage({ ...base, assignments: [{ id: 'as_3', state: 'running', createdAt: '2026-11-26T10:00:00.000Z' }] }))
      .toEqual({ stage: 'working' })
  })

  it('supports partial executorDrivers via z.partialRecord and merges per-key in mergePolicyConfig', () => {
    const initial = PolicyConfigSchema.parse({
      executorDrivers: {
        codex: { enabled: false, defaultModel: 'o3' },
      },
      sourcePolicies: {
        feishu: { allowedActors: ['u_1'], allowedBots: ['bot_1'] },
      },
    })
    expect(initial.executorDrivers?.codex).toEqual({ enabled: false, defaultModel: 'o3' })
    expect(initial.executorDrivers?.claude).toBeUndefined()

    const updated = mergePolicyConfig(initial, {
      executorDrivers: {
        codex: { description: 'Unit tests' },
        agy: { defaultModel: 'gemini-2.5-pro' },
      },
      sourcePolicies: {
        feishu: { allowedActors: ['u_1', 'u_2'] },
      },
    })
    expect(updated.executorDrivers?.codex).toEqual({
      enabled: false,
      defaultModel: 'o3',
      description: 'Unit tests',
    })
    expect(updated.executorDrivers?.agy).toEqual({
      enabled: true,
      defaultModel: 'gemini-2.5-pro',
    })
    expect(updated.sourcePolicies.feishu?.allowedBots).toEqual(['bot_1'])
    expect(updated.sourcePolicies.feishu?.allowedActors).toEqual(['u_1', 'u_2'])

    expect(() => mergePolicyConfig(initial, { executorDrivers: 'invalid' })).toThrow(ZodError)
    expect(() => mergePolicyConfig(initial, { executorDrivers: { codex: null } })).toThrow(ZodError)
    expect(() => mergePolicyConfig(initial, { sourcePolicies: ['invalid'] })).toThrow(ZodError)
  })

  it('scopes defaultMainModels and defaultExecutorModels per driver and preserves models across driver switches', () => {
    const initial = PolicyConfigSchema.parse({
      defaultMainDriver: 'agy',
      defaultMainModel: 'gemini-4-hydrogen-medium',
      defaultExecutorDriver: 'codex',
      defaultExecutorModel: 'o3',
      executorDrivers: {
        pi: { defaultModel: 'pi-fallback' },
      },
    })

    // Unrelated patch keeps existing models
    const sameDrivers = mergePolicyConfig(initial, { maxWorkers: 5 })
    expect(sameDrivers.defaultMainModel).toBe('gemini-4-hydrogen-medium')
    expect(sameDrivers.defaultExecutorModel).toBe('o3')
    expect(resolveMainModel(sameDrivers, 'agy')).toBe('gemini-4-hydrogen-medium')
    expect(resolveMainModel(sameDrivers, 'traex')).toBeUndefined()

    // Switching drivers without explicit model migrates old legacy model into per-driver map & clears legacy field
    const switchedToTraex = mergePolicyConfig(initial, {
      defaultMainDriver: 'traex',
      defaultExecutorDriver: 'traex',
    })
    expect(switchedToTraex.defaultMainDriver).toBe('traex')
    expect(switchedToTraex.defaultMainModel).toBeUndefined()
    expect(switchedToTraex.defaultMainModels).toEqual({ agy: 'gemini-4-hydrogen-medium' })
    expect(switchedToTraex.defaultExecutorDriver).toBe('traex')
    expect(switchedToTraex.defaultExecutorModel).toBeUndefined()
    expect(switchedToTraex.defaultExecutorModels).toEqual({ codex: 'o3' })
    expect(resolveMainModel(switchedToTraex, 'traex')).toBeUndefined()
    expect(resolveMainModel(switchedToTraex, 'agy')).toBe('gemini-4-hydrogen-medium')
    expect(resolveExecutorModel(switchedToTraex, 'traex')).toBeUndefined()
    expect(resolveExecutorModel(switchedToTraex, 'codex')).toBe('o3')
    expect(resolveExecutorModel(switchedToTraex, 'pi')).toBe('pi-fallback')

    // Switching back restores agy's remembered model; explicit legacy model writes into the active driver's map
    const switchedBackWithNew = mergePolicyConfig(switchedToTraex, {
      defaultMainDriver: 'agy',
      defaultExecutorModels: { traex: 'glm-5.4', pi: 'pi-scoped' },
    })
    expect(resolveMainModel(switchedBackWithNew, 'agy')).toBe('gemini-4-hydrogen-medium')
    expect(resolveExecutorModel(switchedBackWithNew, 'traex')).toBe('glm-5.4')
    expect(resolveExecutorModel(switchedBackWithNew, 'pi')).toBe('pi-scoped')
    expect(resolveExecutorModel(switchedBackWithNew, 'pi', 'explicit-model')).toBe('explicit-model')

    // Clearing a driver's model via null or '' removes it and clears legacy field if active
    const withLegacyAndScoped = mergePolicyConfig(switchedBackWithNew, {
      defaultMainDriver: 'codex',
      defaultMainModel: 'gpt-5',
    })
    expect(withLegacyAndScoped.defaultMainModels?.codex).toBe('gpt-5')
    const cleared = mergePolicyConfig(withLegacyAndScoped, {
      defaultMainModels: { codex: null, agy: '' },
      defaultExecutorModels: { traex: null, codex: null },
    })
    expect(cleared.defaultMainModel).toBeUndefined()
    expect(cleared.defaultMainModels).toBeUndefined()
    expect(cleared.defaultExecutorModels).toEqual({ pi: 'pi-scoped' })
  })
})
