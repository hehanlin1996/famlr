import { z } from 'zod'
import { DriverKindValue, TerminalHostKind } from '../shared/constants.ts'

const DEFAULT_QUIET_START = '22:00'
const DEFAULT_QUIET_END = '08:00'
const DEFAULT_DSH_PROFILE = 'headless'
const DEFAULT_WEB_HOST = '127.0.0.1'

export const PluginEntrySchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
  config: z.record(z.string(), z.unknown()).default({}),
})

export type PluginConfigEntry = z.infer<typeof PluginEntrySchema>

export const WebConfigSchema = z.object({
  host: z.string().min(1).default(DEFAULT_WEB_HOST),
  port: z.number().int().positive().max(65_535).default(4310),
  allowTerminalInput: z.boolean().default(true),
  authToken: z.string().min(1).optional(),
})

export const LimitsConfigSchema = z.object({
  maxWorkers: z.number().int().positive().default(4),
  workerTimeoutMs: z.number().int().positive().default(1_800_000),
  pollIntervalMs: z.number().int().positive().default(5000),
  logRetentionDays: z.number().int().positive().default(7),
})

export const HeartbeatConfigSchema = z.object({
  enabled: z.boolean().default(true),
  intervalMs: z.number().int().positive().default(1_800_000),
  quietHours: z.object({
    start: z.string().regex(/^\d{2}:\d{2}$/).default(DEFAULT_QUIET_START),
    end: z.string().regex(/^\d{2}:\d{2}$/).default(DEFAULT_QUIET_END),
    timezone: z.string().optional(),
  }).default({ start: DEFAULT_QUIET_START, end: DEFAULT_QUIET_END }),
})

export const AlertChannelConfigSchema = z.object({
  source: z.string().min(1),
  threadId: z.string().min(1),
  meta: z.record(z.string(), z.unknown()).optional(),
})

export const DriversInfraConfigSchema = z.object({
  dshProfile: z.string().min(1).default(DEFAULT_DSH_PROFILE),
}).default({ dshProfile: DEFAULT_DSH_PROFILE })

export const FamlrConfigSchema = z.object({
  terminalHost: z.enum([TerminalHostKind.Herdr, TerminalHostKind.Tmux]).default(TerminalHostKind.Herdr),
  defaultDriver: z.enum([
    DriverKindValue.Claude,
    DriverKindValue.Codex,
    DriverKindValue.Agy,
    DriverKindValue.Traex,
    DriverKindValue.Pi,
    DriverKindValue.Dsh,
  ]).default(DriverKindValue.Claude),
  web: WebConfigSchema.default({ host: DEFAULT_WEB_HOST, port: 4310, allowTerminalInput: true }),
  limits: LimitsConfigSchema.default({
    maxWorkers: 4,
    workerTimeoutMs: 1_800_000,
    pollIntervalMs: 5000,
    logRetentionDays: 7,
  }),
  heartbeat: HeartbeatConfigSchema.default({
    enabled: true,
    intervalMs: 1_800_000,
    quietHours: { start: DEFAULT_QUIET_START, end: DEFAULT_QUIET_END },
  }),
  alertChannel: AlertChannelConfigSchema.optional(),
  drivers: DriversInfraConfigSchema,
  plugins: z.array(PluginEntrySchema).default([]),
})

export type FamlrConfig = z.infer<typeof FamlrConfigSchema>
