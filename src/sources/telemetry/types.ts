import type { SourceRecord } from '../../store/index.ts'
import { z } from 'zod'
import { BuiltinSourceId, SourceKind, SourceMode } from '../../shared/constants.ts'

export const TELEMETRY_DEFAULT_COOLDOWN_MS = 900_000
export const TELEMETRY_DEFAULT_SCHEDULE_MS = '300000'
export const TELEMETRY_COMMAND = 'famlr internal source-telemetry'

export const TelemetryCursorSchema = z.object({
  lastEmittedAt: z.record(z.string(), z.number()).default({}),
})

export type TelemetryCursor = z.infer<typeof TelemetryCursorSchema>

export type TelemetryAnomalyCategory
  = | 'dead_effect'
    | 'failed_outbox'
    | 'source_error'
    | 'source_stale'
    | 'stuck_ticket'
    | 'daemon_log_error'

export type TelemetrySeverity = 'warning' | 'error'

export interface TelemetryAnomaly {
  fingerprint: string
  category: TelemetryAnomalyCategory
  severity: TelemetrySeverity
  summary: string
  details: Record<string, unknown>
}

/**
 * Creates the default built-in `telemetry` watchdog source record.
 */
export function createDefaultTelemetrySourceRecord(): SourceRecord {
  return {
    id: BuiltinSourceId.Telemetry,
    title: 'Telemetry Watchdog',
    kind: SourceKind.Interval,
    command: TELEMETRY_COMMAND,
    schedule: TELEMETRY_DEFAULT_SCHEDULE_MS,
    mode: SourceMode.Auto,
    config: {
      cooldownMs: TELEMETRY_DEFAULT_COOLDOWN_MS,
    },
    enabled: true,
  }
}
