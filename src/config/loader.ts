import type { FamlrConfig } from './schema.ts'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { FamlrConfigSchema } from './schema.ts'

export const CONFIG_FILENAME = 'famlr.config.json'

/**
 * Resolves the static configuration file path `<famlrHome>/famlr.config.json`.
 */
export function resolveFamlrConfigPath(famlrHome: string): string {
  return path.join(famlrHome, CONFIG_FILENAME)
}

function parseBooleanEnvironment(raw: string | undefined): boolean | undefined {
  if (raw === undefined) {
    return undefined
  }
  const normalized = raw.trim().toLowerCase()
  if (normalized === '1' || normalized === 'true') {
    return true
  }
  if (normalized === '0' || normalized === 'false') {
    return false
  }
  return undefined
}

function applyEnvironmentOverrides(
  raw: Record<string, unknown>,
  environment: NodeJS.ProcessEnv,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...raw }
  if (environment.FAMLR_TERMINAL_HOST !== undefined && environment.FAMLR_TERMINAL_HOST !== '') {
    next.terminalHost = environment.FAMLR_TERMINAL_HOST.trim()
  }
  if (environment.FAMLR_DEFAULT_DRIVER !== undefined && environment.FAMLR_DEFAULT_DRIVER !== '') {
    next.defaultDriver = environment.FAMLR_DEFAULT_DRIVER.trim()
  }
  const allowTerminalInput = parseBooleanEnvironment(environment.FAMLR_ALLOW_TERMINAL_INPUT)
  if (allowTerminalInput !== undefined) {
    const web = typeof next.web === 'object' && next.web !== null ? { ...(next.web as Record<string, unknown>) } : {}
    web.allowTerminalInput = allowTerminalInput
    next.web = web
  }
  return next
}

/**
 * Loads `<famlrHome>/famlr.config.json` (if present), applies `FAMLR_*` env overrides,
 * and validates against `FamlrConfigSchema` with safe defaults.
 */
export function loadFamlrConfig(
  famlrHome: string,
  environment: NodeJS.ProcessEnv = process.env,
): FamlrConfig {
  const configPath = resolveFamlrConfigPath(famlrHome)
  let raw: Record<string, unknown> = {}
  if (fs.existsSync(configPath)) {
    const content = fs.readFileSync(configPath, 'utf8').trim()
    if (content !== '') {
      const parsed = JSON.parse(content) as unknown
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        raw = parsed as Record<string, unknown>
      }
    }
  }
  return FamlrConfigSchema.parse(applyEnvironmentOverrides(raw, environment))
}

/**
 * Writes a default `famlr.config.json` into `famlrHome` if one does not already exist.
 */
export function seedDefaultFamlrConfig(famlrHome: string): string {
  const configPath = resolveFamlrConfigPath(famlrHome)
  if (!fs.existsSync(configPath)) {
    const defaults = FamlrConfigSchema.parse({})
    fs.mkdirSync(famlrHome, { recursive: true })
    fs.writeFileSync(configPath, `${JSON.stringify(defaults, null, 2)}\n`, 'utf8')
  }
  return configPath
}
