import type { BusClient } from '../../src/bus/client.ts'
import type { Goal } from '../../src/core/index.ts'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { verifyWebMutationOriginAndHost } from '../../src/shared/permissions.ts'
import {
  queryMappedRows,
  queryPayloadStrings,
  readSqliteNullableString,
  readSqliteNumber,
  readSqliteString,
} from '../../src/store/sqlite-rows.ts'
import { createGoal, rollbackPolicy, toggleSource, updatePolicy } from '../../src/web/api-control.ts'
import { subscribeHostSessionStream } from '../../src/web/api-hosts.ts'
import { ApiError, readJsonBody, sendForbidden, sendUnauthorized } from '../../src/web/http-utilities.ts'
import { findMatchingWebRoute, WEB_ROUTES } from '../../src/web/routes.ts'

async function* chunksFromText(raw: string): AsyncGenerator<string> {
  yield raw
}

describe('web CSRF/Host guards, SQLite typed row readers, and declarative route contracts', () => {
  it('blocks DNS rebinding on unauthenticated loopback while allowing IPv4, IPv6, and localhost hosts', () => {
    const loopbackHostPort = `${['127', '0', '0', '1'].join('.')}:4310`
    expect(verifyWebMutationOriginAndHost({
      method: 'GET',
      isTokenConfigured: false,
      hostHeader: loopbackHostPort,
    })).toEqual({ allowed: true })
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
      method: 'GET',
      isTokenConfigured: false,
      hostHeader: 'localhost',
    })).toEqual({ allowed: true })
    expect(verifyWebMutationOriginAndHost({
      method: 'GET',
      isTokenConfigured: false,
      hostHeader: '',
    })).toEqual({ allowed: true })

    const rebinding = verifyWebMutationOriginAndHost({
      method: 'GET',
      isTokenConfigured: false,
      hostHeader: 'rebind.attacker.example:4310',
    })
    expect(rebinding.allowed).toBe(false)
    expect(rebinding.reason).toContain('DNS rebinding')

    expect(verifyWebMutationOriginAndHost({
      method: 'GET',
      isTokenConfigured: true,
      hostHeader: 'famlr.internal.corp:4310',
    })).toEqual({ allowed: true })
  })

  it('enforces Origin and Sec-Fetch-Site checks on mutating HTTP methods', () => {
    const loopbackHostPort = `${['127', '0', '0', '1'].join('.')}:4310`
    const loopbackOrigin = `http://${loopbackHostPort}`
    expect(verifyWebMutationOriginAndHost({
      method: 'POST',
      isTokenConfigured: false,
      hostHeader: loopbackHostPort,
      originHeader: loopbackOrigin,
      secFetchSiteHeader: 'same-origin',
    })).toEqual({ allowed: true })

    expect(verifyWebMutationOriginAndHost({
      method: 'PUT',
      isTokenConfigured: false,
      hostHeader: loopbackHostPort,
      secFetchSiteHeader: 'none',
    })).toEqual({ allowed: true })

    expect(verifyWebMutationOriginAndHost({
      method: 'POST',
      isTokenConfigured: false,
      hostHeader: loopbackHostPort,
      secFetchSiteHeader: 'cross-site',
    }).allowed).toBe(false)

    expect(verifyWebMutationOriginAndHost({
      method: 'POST',
      isTokenConfigured: false,
      hostHeader: loopbackHostPort,
      originHeader: 'null',
    }).allowed).toBe(false)

    expect(verifyWebMutationOriginAndHost({
      method: 'POST',
      isTokenConfigured: false,
      originHeader: loopbackOrigin,
    }).allowed).toBe(false)

    expect(verifyWebMutationOriginAndHost({
      method: 'DELETE',
      isTokenConfigured: true,
      hostHeader: loopbackHostPort,
      originHeader: 'not-a-valid-url',
    }).allowed).toBe(false)

    expect(verifyWebMutationOriginAndHost({
      method: 'PATCH',
      isTokenConfigured: true,
      hostHeader: loopbackHostPort,
      originHeader: 'https://evil.example',
    }).allowed).toBe(false)
  })

  it('rejects form-encoded CSRF payloads and non-JSON browser mutation bodies with 415', async () => {
    const loopbackOrigin = `http://${['127', '0', '0', '1'].join('.')}:4310`
    const formRequest = Object.assign(chunksFromText('text=injected'), {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })
    await expect(readJsonBody(formRequest)).rejects.toMatchObject({ statusCode: 415 })

    const browserPlainText = Object.assign(chunksFromText('{"text":"x"}'), {
      headers: { 'origin': loopbackOrigin, 'content-type': 'text/plain' },
    })
    await expect(readJsonBody(browserPlainText)).rejects.toBeInstanceOf(ApiError)

    const validBrowserJson = Object.assign(chunksFromText('{"ok":true}'), {
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json; charset=utf-8' },
    })
    await expect(readJsonBody(validBrowserJson)).resolves.toEqual({ ok: true })

    let statusWritten = 0
    let headerWritten = ''
    const sink = {
      setHeader: (name: string, value: string) => { headerWritten = `${name}:${value}` },
      writeHead: (code: number) => { statusWritten = code },
      end: () => {},
    }
    sendForbidden(sink as Parameters<typeof sendForbidden>[0], 'Origin blocked')
    expect(statusWritten).toBe(403)
    sendUnauthorized(sink as Parameters<typeof sendUnauthorized>[0])
    expect(statusWritten).toBe(401)
    expect(headerWritten).toContain('Bearer')
  })

  it('reads SQLite string, nullable-string, bigint/number columns and verifies declarative route contracts', () => {
    expect(readSqliteString({ col: 'abc' }, 'col')).toBe('abc')
    expect(readSqliteString({ col: 42 }, 'col')).toBe('42')
    expect(readSqliteString({}, 'missing')).toBe('')

    expect(readSqliteNullableString({}, 'missing')).toBeNull()
    expect(readSqliteNullableString({ col: null }, 'col')).toBeNull()
    expect(readSqliteNullableString({ col: 'text' }, 'col')).toBe('text')
    expect(readSqliteNullableString({ col: 99 }, 'col')).toBe('99')

    expect(readSqliteNumber({ n: 7 }, 'n')).toBe(7)
    expect(readSqliteNumber({ n: 12n }, 'n')).toBe(12)
    expect(readSqliteNumber({ n: '15' }, 'n')).toBe(15)
    expect(readSqliteNumber({}, 'missing')).toBe(0)

    const database = new DatabaseSync(':memory:')
    database.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);')
    database.prepare('INSERT INTO items (id, payload) VALUES (?, ?)').run(1, '{"a":1}')
    const payloadRows = queryPayloadStrings(database.prepare('SELECT payload FROM items WHERE id = ?'), 1)
    expect(payloadRows).toEqual(['{"a":1}'])
    const mapped = queryMappedRows(
      database.prepare('SELECT id, payload FROM items'),
      row => ({ id: readSqliteNumber(row, 'id'), payload: readSqliteString(row, 'payload') }),
    )
    expect(mapped).toEqual([{ id: 1, payload: '{"a":1}' }])
    database.close()

    for (const route of WEB_ROUTES) {
      if (route.kind !== 'sse') {
        expect(route.responseSchema).toBeDefined()
      }
    }
    expect(findMatchingWebRoute('GET', '/api/tickets/tkt%2F1')?.params).toEqual(['tkt/1'])
    expect(findMatchingWebRoute('DELETE', '/api/unknown')).toBeUndefined()
  })

  it('verifies api-control boundary invariants for goal slug, nested policy patch, revision 0, and idempotent toggle', async () => {
    const recordedRpcCalls: Array<Record<string, unknown>> = []
    const recordedGoals: Array<{ title: string, slug?: string, id?: string }> = []
    const stubClient: Pick<BusClient, 'createGoal' | 'rpc'> = {
      createGoal: async (input): Promise<Goal> => {
        recordedGoals.push(input)
        return {
          id: input.id ?? 'goal_1',
          slug: input.slug ?? 'auto-slug',
          title: input.title,
          status: 'active',
          wikiPath: 'wiki/goals/g.md',
          channel: { source: 'local', thread: { source: 'local', id: 'th_1' } },
          consecutiveFailures: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }
      },
      rpc: async <T>(payload: Record<string, unknown>): Promise<T> => {
        recordedRpcCalls.push(payload)
        if (payload.method === 'query' && payload.target === 'sources') {
          return {
            items: [{ id: 'cron', title: 'Cron', kind: 'interval', command: 'x', mode: 'auto', config: {}, enabled: true }],
          } as T
        }
        return { ok: true, source: payload.source } as T
      },
    }
    const client = stubClient as BusClient

    const created = await createGoal(client, { title: 'Goal Title', slug: 'my-custom-slug', id: 'goal_custom' })
    expect(created.slug).toBe('my-custom-slug')
    expect(recordedGoals[0]).toEqual({ title: 'Goal Title', slug: 'my-custom-slug', id: 'goal_custom' })
    await createGoal(client, { title: 'Numeric Slug Ignored', slug: 42 })
    expect(recordedGoals[1]).toEqual({ title: 'Numeric Slug Ignored', slug: undefined, id: undefined })

    await updatePolicy(client, { policy: { maxWorkers: 7 } })
    expect(recordedRpcCalls[0]?.policy).toEqual({ maxWorkers: 7 })

    await expect(rollbackPolicy(client, { revision: 0 })).rejects.toBeInstanceOf(ApiError)
    await expect(rollbackPolicy(client, { revision: -1 })).rejects.toBeInstanceOf(ApiError)

    const toggled = await toggleSource(client, 'cron', { enabled: true })
    expect(toggled.source.enabled).toBe(true)

    await expect(updatePolicy(client, { maxWorkers: -3 })).rejects.toBeInstanceOf(ApiError)
    await expect(updatePolicy(client, { unknownInjectedField: true })).rejects.toBeInstanceOf(ApiError)

    let writtenStatus = 0
    let writtenHeaders: Record<string, unknown> = {}
    const responseCloseCallbacks: Array<() => void> = []
    let captureCount = 0
    subscribeHostSessionStream({
      sessionId: 'pane-sec-1',
      pollIntervalMs: 25,
      hostBridge: {
        backend: 'tmux',
        capabilities: { ansiStream: true, interactiveInput: true, structuredEvents: false },
        listSessions: async () => ({ available: true, sessions: [] }),
        captureSession: async () => {
          captureCount += 1
          return `line-${captureCount}\n`
        },
        sendInput: async () => true,
        sendKeys: async () => true,
      },
      request: { on: () => {} },
      response: {
        writeHead: (code, headers) => {
          writtenStatus = code
          writtenHeaders = { ...headers }
        },
        write: () => {},
        on: (_event, listener) => {
          responseCloseCallbacks.push(listener)
        },
      },
    })
    expect(writtenStatus).toBe(200)
    expect(writtenHeaders['x-frame-options']).toBe('DENY')
    expect(writtenHeaders['x-content-type-options']).toBe('nosniff')
    expect(responseCloseCallbacks).toHaveLength(1)
    responseCloseCallbacks[0]()
    const countAtClose = captureCount
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(captureCount).toBe(countAtClose)
  })
})
