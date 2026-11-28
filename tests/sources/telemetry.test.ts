import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BuiltinSourceId, EffectState, OutboxStatusValue } from '../../src/shared/constants.ts'
import {
  createDefaultTelemetrySourceRecord,
  filterAnomaliesByCooldown,
  inspectFamlrHealth,
  TelemetryCursorSchema,
} from '../../src/sources/telemetry/index.ts'
import { DurableOutbox, EffectsQueue, openSqliteStore } from '../../src/store/index.ts'

const temporaryDirectories: string[] = []

function makeTemporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-telemetry-test-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('telemetry watchdog & self-iterate scripts', () => {
  it('detects dead effects, failed outbox, source errors, stuck tickets, and daemon log errors', () => {
    const famlrHome = makeTemporaryDirectory()
    fs.mkdirSync(path.join(famlrHome, 'logs'), { recursive: true })
    fs.writeFileSync(
      path.join(famlrHome, 'logs', 'daemon.log'),
      '[2026-11-28T10:00:00Z] INFO ok\n[2026-11-28T10:01:00Z] ERROR Bus socket error\n',
      'utf8',
    )

    const store = openSqliteStore(path.join(famlrHome, 'state.db'))
    try {
      const nowMs = Date.parse('2026-11-28T12:00:00.000Z')
      const effects = new EffectsQueue(store)
      const outbox = new DurableOutbox(store)

      const effectId = effects.enqueue('main.notice', 'eff-dead-1', { text: 'Dead notice' })
      store.db.prepare('UPDATE effects SET state = ? WHERE id = ?').run(EffectState.Dead, effectId)

      outbox.send({
        idempotencyKey: 'out-fail-1',
        channel: { source: BuiltinSourceId.Local, thread: { source: BuiltinSourceId.Local, id: 't1' } },
        kind: 'result',
        text: 'hi',
        at: new Date(nowMs).toISOString(),
      })
      store.db
        .prepare('UPDATE outbox SET status = ?, last_error = ? WHERE id = ?')
        .run(OutboxStatusValue.Failed, 'network timeout', 'out-fail-1')

      const sourceRecord = createDefaultTelemetrySourceRecord()
      store.sources.save(sourceRecord)
      store.sources.updateHealth(BuiltinSourceId.Telemetry, {
        ok: false,
        status: 'failing',
        lastError: 'exit code 1',
      })

      const staleUpdatedAt = new Date(nowMs - 2_400_000).toISOString()
      const stuckTicketPayload = JSON.stringify({
        id: 'tkt-stuck-1',
        title: 'Stuck ticket',
        scope: 'check',
        slug: 'stuck-ticket',
        ended: false,
        state: 'progress',
        driver: 'claude',
        priority: 0,
        ownerThreadKey: 'th-1',
        createdAt: staleUpdatedAt,
        updatedAt: staleUpdatedAt,
        totalRuns: 1,
        totalDurationMs: 0,
      })
      store.db
        .prepare('INSERT INTO tickets (id, slug, ended, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?)')
        .run('tkt-stuck-1', 'stuck-ticket', 0, staleUpdatedAt, staleUpdatedAt, stuckTicketPayload)

      const anomalies = inspectFamlrHealth({
        famlrHome,
        store,
        nowMs,
        workerTimeoutMs: 1_800_000,
      })

      const categories = new Set(anomalies.map(item => item.category))
      expect(categories.has('dead_effect')).toBe(true)
      expect(categories.has('failed_outbox')).toBe(true)
      expect(categories.has('source_error')).toBe(true)
      expect(categories.has('stuck_ticket')).toBe(true)
      expect(categories.has('daemon_log_error')).toBe(true)

      const cursor = TelemetryCursorSchema.parse({})
      const firstPass = filterAnomaliesByCooldown(anomalies, cursor, { nowMs, cooldownMs: 900_000 })
      expect(firstPass.anomaliesToEmit).toHaveLength(anomalies.length)
      expect(firstPass.isCursorChanged).toBe(true)

      const withinCooldown = filterAnomaliesByCooldown(anomalies, firstPass.nextCursor, {
        nowMs: nowMs + 300_000,
        cooldownMs: 900_000,
      })
      expect(withinCooldown.anomaliesToEmit).toHaveLength(0)
      expect(withinCooldown.isCursorChanged).toBe(false)

      const afterCooldown = filterAnomaliesByCooldown(anomalies, firstPass.nextCursor, {
        nowMs: nowMs + 950_000,
        cooldownMs: 900_000,
      })
      expect(afterCooldown.anomaliesToEmit).toHaveLength(anomalies.length)
      expect(afterCooldown.isCursorChanged).toBe(true)
    }
    finally {
      store.close()
    }
  })

  it('supports safe-release-restart.sh --dry-run', () => {
    const scriptPath = path.resolve('.agents/skills/famlr-self-iterate/scripts/safe-release-restart.sh')
    const output = execFileSync('/bin/bash', [scriptPath, '--dry-run', '--host', '127.0.0.1', '--port', '4310'], {
      encoding: 'utf8',
    })
    expect(output).toContain('[dry-run] would run: pnpm build')
    expect(output).toContain('on failure, would rollback')
  })
})
