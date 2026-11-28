import type { TelemetryAnomaly } from './types.ts'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { BusClient } from '../../bus/client.ts'
import { loadFamlrConfig } from '../../config/index.ts'
import { BuiltinSourceId } from '../../shared/constants.ts'
import { resolveFamlrHome, resolveSocketPath } from '../../shared/runtime.ts'
import { openSqliteStore } from '../../store/store.ts'
import { filterAnomaliesByCooldown, inspectFamlrHealth } from './inspector.ts'
import { TELEMETRY_DEFAULT_COOLDOWN_MS, TelemetryCursorSchema } from './types.ts'

const WATCHDOG_THREAD_ID = 'watchdog'
const WATCHDOG_ACTOR_NAME = 'Telemetry Watchdog'

export interface TelemetryTickOptions {
  famlrHome: string
  socketPath?: string
  nowMs?: number
  cooldownMs?: number
}

export interface TelemetryTickResult {
  inspectedCount: number
  emittedCount: number
  anomaliesToEmit: TelemetryAnomaly[]
}

function formatTelemetryAlert(anomalies: TelemetryAnomaly[]): string {
  const lines = [
    `[Telemetry Watchdog] Detected ${anomalies.length} operational anomaly(ies):`,
    ...anomalies.map(anomaly => `- [${anomaly.severity}] (${anomaly.category}) ${anomaly.summary}`),
    '',
    'Inspect the details and use famlr-self-iterate if a code fix or recovery is needed.',
  ]
  return lines.join('\n')
}

function readFlagValue(arguments_: string[], flag: string): string | undefined {
  const index = arguments_.indexOf(flag)
  if (index !== -1 && arguments_[index + 1] !== undefined) {
    return arguments_[index + 1]
  }
  const prefix = `${flag}=`
  const matched = arguments_.find(argument => argument.startsWith(prefix))
  return matched === undefined ? undefined : matched.slice(prefix.length)
}

/**
 * Runs one telemetry health inspection tick and submits a deduplicated trigger if anomalies exist.
 */
export async function runTelemetryTick(options: TelemetryTickOptions): Promise<TelemetryTickResult> {
  const nowMs = options.nowMs ?? Date.now()
  const databasePath = path.join(options.famlrHome, 'state.db')
  if (!fs.existsSync(databasePath)) {
    return { inspectedCount: 0, emittedCount: 0, anomaliesToEmit: [] }
  }

  const config = loadFamlrConfig(options.famlrHome)
  const store = openSqliteStore(databasePath)
  try {
    const anomalies = inspectFamlrHealth({
      famlrHome: options.famlrHome,
      store,
      nowMs,
      workerTimeoutMs: config.limits.workerTimeoutMs,
    })

    const client = new BusClient(options.socketPath ?? resolveSocketPath(options.famlrHome))
    const rawCursor = await client.getCursor(BuiltinSourceId.Telemetry)
    const cursor = TelemetryCursorSchema.parse(rawCursor ?? {})
    const cooldownMs = options.cooldownMs ?? TELEMETRY_DEFAULT_COOLDOWN_MS
    const { anomaliesToEmit, nextCursor, isCursorChanged } = filterAnomaliesByCooldown(anomalies, cursor, {
      nowMs,
      cooldownMs,
    })

    if (anomaliesToEmit.length > 0) {
      await client.submitTrigger({
        id: `telemetry-${nowMs}`,
        source: BuiltinSourceId.Telemetry,
        threads: [{ source: BuiltinSourceId.Telemetry, id: WATCHDOG_THREAD_ID }],
        actor: {
          source: BuiltinSourceId.Telemetry,
          id: WATCHDOG_THREAD_ID,
          name: WATCHDOG_ACTOR_NAME,
        },
        isOwner: false,
        addressed: 'direct',
        strength: 'explicit',
        human: false,
        text: formatTelemetryAlert(anomaliesToEmit),
        meta: {
          anomalyCount: anomaliesToEmit.length,
          fingerprints: anomaliesToEmit.map(item => item.fingerprint),
          anomalies: anomaliesToEmit,
        },
      })
    }

    if (isCursorChanged) {
      await client.setCursor(BuiltinSourceId.Telemetry, nextCursor)
    }

    return {
      inspectedCount: anomalies.length,
      emittedCount: anomaliesToEmit.length,
      anomaliesToEmit,
    }
  }
  finally {
    store.close()
  }
}

/**
 * CLI entry point for `famlr internal source-telemetry`.
 */
export async function runTelemetrySourceCli(arguments_: string[] = process.argv.slice(2)): Promise<number> {
  const famlrHome = resolveFamlrHome(readFlagValue(arguments_, '--home'))
  const socketPath = readFlagValue(arguments_, '--socket')
  const result = await runTelemetryTick({ famlrHome, socketPath })
  process.stdout.write(`${JSON.stringify(result)}\n`)
  return 0
}
