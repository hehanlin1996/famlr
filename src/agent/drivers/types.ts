import type { PolicyConfig } from '../../store/index.ts'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { DriverKindValue } from '../../shared/constants.ts'
import { resolveExecutable } from '../../shared/runtime.ts'
import { installExecutorSandboxShims } from './executor-sandbox.ts'
import { projectRuntimeSkills } from './skill-injection.ts'

export type DriverKind = 'claude' | 'codex' | 'agy' | 'traex' | 'pi' | 'dsh'

export const DRIVER_KINDS: readonly DriverKind[] = [
  DriverKindValue.Claude,
  DriverKindValue.Codex,
  DriverKindValue.Agy,
  DriverKindValue.Traex,
  DriverKindValue.Pi,
  DriverKindValue.Dsh,
]

export const INTERNAL_SUBCOMMAND = 'internal'
export const HOOK_EVENT_SUBCOMMAND = 'hook-event'

/**
 * Parses a string into a supported DriverKind, or returns undefined if unknown.
 */
export function asDriverKind(value: string): DriverKind | undefined {
  return (DRIVER_KINDS as readonly string[]).includes(value) ? (value as DriverKind) : undefined
}

function isBinaryOnPath(bin: string): boolean {
  return resolveExecutable(bin) !== undefined
}

/**
 * Detects which agent CLI binaries are installed and executable on PATH.
 */
export function detectInstalledDrivers(hasBinary: (bin: string) => boolean = isBinaryOnPath): Set<DriverKind> {
  const installed = new Set<DriverKind>()
  for (const kind of DRIVER_KINDS) {
    if (hasBinary(kind)) {
      installed.add(kind)
    }
  }
  return installed
}

/**
 * Returns executor drivers that are both enabled in policy and installed on the host.
 */
export function resolveAvailableExecutorDrivers(
  policy: PolicyConfig,
  installed: ReadonlySet<DriverKind>,
): DriverKind[] {
  return DRIVER_KINDS.filter(
    kind => installed.has(kind) && policy.executorDrivers?.[kind]?.enabled !== false,
  )
}

/**
 * Validates a requested executor driver (or the policy default when omitted),
 * returning an error message string if unavailable or `undefined` when valid.
 */
export function validateExecutorRouteDriver(
  driver: string | undefined,
  policy: PolicyConfig,
  detectInstalled: () => ReadonlySet<DriverKind> = detectInstalledDrivers,
): string | undefined {
  const available = resolveAvailableExecutorDrivers(policy, detectInstalled())
  const availableList = available.length > 0 ? available.join(', ') : 'none'
  if (driver === undefined) {
    const defaultKind = asDriverKind(policy.defaultExecutorDriver) ?? DriverKindValue.Claude
    if (policy.executorDrivers?.[defaultKind]?.enabled === false) {
      return `Default driver "${defaultKind}" is disabled. Available drivers: ${availableList}`
    }
    return undefined
  }
  const kind = asDriverKind(driver)
  if (kind === undefined || !available.includes(kind)) {
    return `Driver "${driver}" is not available. Available drivers: ${availableList}`
  }
  return undefined
}

function pickNonEmptyModel(...candidates: Array<string | undefined>): string | undefined {
  return candidates.find(candidate => candidate !== undefined && candidate !== '')
}

/**
 * Resolves the model for the main agent launch without leaking defaultMainModel across drivers.
 */
export function resolveMainModel(
  policy: PolicyConfig,
  driver: DriverKind,
): string | undefined {
  return pickNonEmptyModel(
    policy.defaultMainModels?.[driver],
    driver === policy.defaultMainDriver ? policy.defaultMainModel : undefined,
  )
}

/**
 * Resolves the model for an executor launch without leaking defaultExecutorModel across drivers.
 */
export function resolveExecutorModel(
  policy: PolicyConfig,
  driver: DriverKind,
  explicitModel?: string,
): string | undefined {
  return pickNonEmptyModel(
    explicitModel,
    policy.defaultExecutorModels?.[driver],
    policy.executorDrivers?.[driver]?.defaultModel,
    driver === policy.defaultExecutorDriver ? policy.defaultExecutorModel : undefined,
  )
}

/**
 * Returns deduplicated `[cwd, realpath(cwd)]` so workspace trust configs cover symlinked paths.
 */
export function resolveTrustedPaths(cwd: string): string[] {
  try {
    return [...new Set([cwd, fs.realpathSync(cwd)])]
  }
  catch {
    return [cwd]
  }
}

export interface DriverLaunchContext {
  agentName: string
  role: 'main' | 'executor'
  ticketId?: string
  famlrHome?: string
  runtimeDir: string
  socketPath: string
  busToken?: string
  mcpCommand?: string
  mcpArgs?: string[]
  famlrBin?: string
  systemPrompt: string
  resumeSessionId?: string
  sessionId?: string
  model?: string
  autonomous?: boolean
  dshProfile?: string
  cwd: string
}

export interface DriverLaunchSpec {
  herdrKind: DriverKind
  args: string[]
  env: Record<string, string>
  mcpConfigPath: string
  promptPath: string
  hooksPath: string
  mcpReadyFile?: string
  mcpWarmupPrompt?: string
}

export interface AgentDriver {
  readonly kind: DriverKind
  prepareLaunch: (context: DriverLaunchContext) => DriverLaunchSpec
}

function buildAgentEnvironment(context: DriverLaunchContext): Record<string, string> {
  const environment: Record<string, string> = {
    FAMLR_SOCKET: context.socketPath,
    FAMLR_ROLE: context.role,
  }
  if (context.famlrHome !== undefined && context.famlrHome !== '') {
    environment.FAMLR_HOME = context.famlrHome
  }
  if (context.ticketId !== undefined && context.ticketId !== '') {
    environment.FAMLR_TICKET_ID = context.ticketId
  }
  if (context.busToken !== undefined && context.busToken !== '') {
    environment.FAMLR_BUS_TOKEN = context.busToken
  }
  return environment
}

function buildMcpServerEnvironment(baseEnvironment: Record<string, string>): Record<string, string> {
  const nodeBinDirectory = path.dirname(process.execPath)
  const currentPath = process.env.PATH ?? ''
  const segments = currentPath.split(path.delimiter).filter(Boolean)
  const nextPath = segments.includes(nodeBinDirectory)
    ? currentPath
    : [nodeBinDirectory, ...segments].join(path.delimiter)
  return nextPath === '' ? baseEnvironment : { ...baseEnvironment, PATH: nextPath }
}

export function shellQuote(argument: string): string {
  const escaped = argument.replaceAll('\'', String.raw`'\''`)
  return `'${escaped}'`
}

export function resolveCliInvocation(bin: string): string[] {
  return bin.endsWith('.js') || bin.endsWith('.mjs') || bin.endsWith('.cjs')
    ? [process.execPath, bin]
    : [bin]
}

export function hookCommand(context: DriverLaunchContext, event: string): string {
  const bin = context.famlrBin ?? 'famlr'
  return [...resolveCliInvocation(bin), INTERNAL_SUBCOMMAND, HOOK_EVENT_SUBCOMMAND, '--agent', context.agentName, '--event', event]
    .map(argument => shellQuote(argument))
    .join(' ')
}

export function writeCommonRuntimeFiles(
  context: DriverLaunchContext,
  hooksPayload: unknown,
  options?: { driverKind?: DriverKind, extraMcpEnvironment?: Record<string, string> },
): { mcpConfigPath: string, promptPath: string, hooksPath: string, env: Record<string, string> } {
  fs.mkdirSync(context.runtimeDir, { recursive: true })
  projectRuntimeSkills({
    cwd: context.cwd,
    famlrHome: context.famlrHome,
    driverKind: options?.driverKind,
  })
  const baseEnvironment = buildAgentEnvironment(context)
  const mcpEnvironment = options?.extraMcpEnvironment
    ? { ...baseEnvironment, ...options.extraMcpEnvironment }
    : baseEnvironment
  const environment = context.role === 'executor'
    ? {
        ...baseEnvironment,
        PATH: installExecutorSandboxShims({
          runtimeDir: context.runtimeDir,
          famlrInvocation: context.famlrBin === undefined ? undefined : resolveCliInvocation(context.famlrBin),
        }).pathEnv,
      }
    : baseEnvironment
  const mcpCommand = context.mcpCommand ?? 'famlr-mcp'
  const mcpArguments = context.mcpArgs ?? []

  const mcpConfigPath = path.join(context.runtimeDir, 'mcp.json')
  const promptPath = path.join(context.runtimeDir, 'prompt.md')
  const hooksPath = path.join(context.runtimeDir, 'hooks.json')

  const mcpConfig = {
    mcpServers: {
      famlr: {
        type: 'stdio',
        command: mcpCommand,
        args: mcpArguments,
        env: buildMcpServerEnvironment(mcpEnvironment),
      },
    },
  }

  fs.writeFileSync(mcpConfigPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, 'utf8')
  fs.writeFileSync(promptPath, context.systemPrompt, 'utf8')
  fs.writeFileSync(hooksPath, `${JSON.stringify(hooksPayload, null, 2)}\n`, 'utf8')

  return { mcpConfigPath, promptPath, hooksPath, env: environment }
}
