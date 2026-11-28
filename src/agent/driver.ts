import type { PolicyConfig } from '../store/index.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { resolveExecutable } from '../shared/runtime.ts'

export type DriverKind = 'claude' | 'codex' | 'agy'

export const DRIVER_KINDS: readonly DriverKind[] = ['claude', 'codex', 'agy']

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
    const defaultKind = asDriverKind(policy.defaultExecutorDriver) ?? 'claude'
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

/**
 * Resolves the model for an executor launch without leaking defaultExecutorModel across drivers.
 */
export function resolveExecutorModel(
  policy: PolicyConfig,
  driver: DriverKind,
  explicitModel?: string,
): string | undefined {
  if (explicitModel !== undefined && explicitModel !== '') {
    return explicitModel
  }
  const driverDefault = policy.executorDrivers?.[driver]?.defaultModel
  if (driverDefault !== undefined && driverDefault !== '') {
    return driverDefault
  }
  if (driver === policy.defaultExecutorDriver) {
    return policy.defaultExecutorModel
  }
  return undefined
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
  cwd: string
}

export interface DriverLaunchSpec {
  herdrKind: DriverKind
  args: string[]
  env: Record<string, string>
  mcpConfigPath: string
  promptPath: string
  hooksPath: string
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

function writeCommonRuntimeFiles(
  context: DriverLaunchContext,
  hooksPayload: unknown,
): { mcpConfigPath: string, promptPath: string, hooksPath: string, env: Record<string, string> } {
  fs.mkdirSync(context.runtimeDir, { recursive: true })
  const environment = buildAgentEnvironment(context)
  const mcpCommand = context.mcpCommand ?? 'famlr-mcp'
  const mcpArguments = context.mcpArgs ?? []

  const mcpConfigPath = path.join(context.runtimeDir, 'mcp.json')
  const promptPath = path.join(context.runtimeDir, 'prompt.md')
  const hooksPath = path.join(context.runtimeDir, 'hooks.json')

  const mcpConfig = {
    mcpServers: {
      famlr: {
        command: mcpCommand,
        args: mcpArguments,
        env: environment,
      },
    },
  }

  fs.writeFileSync(mcpConfigPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, 'utf8')
  fs.writeFileSync(promptPath, context.systemPrompt, 'utf8')
  fs.writeFileSync(hooksPath, `${JSON.stringify(hooksPayload, null, 2)}\n`, 'utf8')

  return { mcpConfigPath, promptPath, hooksPath, env: environment }
}

function shellQuote(argument: string): string {
  const escaped = argument.replaceAll('\'', String.raw`'\''`)
  return `'${escaped}'`
}

function resolveCliInvocation(bin: string): string[] {
  return bin.endsWith('.js') || bin.endsWith('.mjs') || bin.endsWith('.cjs')
    ? [process.execPath, bin]
    : [bin]
}

function hookCommand(context: DriverLaunchContext, event: string): string {
  const bin = context.famlrBin ?? 'famlr'
  return [...resolveCliInvocation(bin), 'internal', 'hook-event', '--agent', context.agentName, '--event', event]
    .map(argument => shellQuote(argument))
    .join(' ')
}

/**
 * Generates launch specs, mcp.json, prompt.md, and Stop/Notification hooks for Claude Code.
 */
export class ClaudeDriver implements AgentDriver {
  readonly kind: DriverKind = 'claude'

  prepareLaunch(context: DriverLaunchContext): DriverLaunchSpec {
    const hooksPayload = {
      hooks: {
        Stop: [
          {
            matcher: '',
            hooks: [
              {
                type: 'command',
                command: hookCommand(context, 'stop'),
              },
            ],
          },
        ],
        Notification: [
          {
            matcher: '',
            hooks: [
              {
                type: 'command',
                command: hookCommand(context, 'notification'),
              },
            ],
          },
        ],
      },
    }

    const { mcpConfigPath, promptPath, hooksPath, env } = writeCommonRuntimeFiles(context, hooksPayload)
    const arguments_: string[] = []

    if (context.resumeSessionId !== undefined && context.resumeSessionId !== '') {
      arguments_.push('--resume', context.resumeSessionId)
    }
    else if (context.sessionId !== undefined && context.sessionId !== '') {
      arguments_.push('--session-id', context.sessionId)
    }

    arguments_.push(
      '--mcp-config',
      mcpConfigPath,
      '--strict-mcp-config',
      '--settings',
      hooksPath,
      '--append-system-prompt-file',
      promptPath,
      '--dangerously-skip-permissions',
    )

    if (context.model !== undefined && context.model !== '') {
      arguments_.push('--model', context.model)
    }

    return {
      herdrKind: 'claude',
      args: arguments_,
      env,
      mcpConfigPath,
      promptPath,
      hooksPath,
    }
  }
}

/**
 * Generates launch specs, mcp.json, prompt.md, and notify hooks for Codex CLI.
 */
export class CodexDriver implements AgentDriver {
  readonly kind: DriverKind = 'codex'

  prepareLaunch(context: DriverLaunchContext): DriverLaunchSpec {
    const bin = context.famlrBin ?? 'famlr'
    const notifyTuple = [...resolveCliInvocation(bin), 'internal', 'hook-event', '--agent', context.agentName, '--event', 'stop']
    const hooksPayload = {
      notify: notifyTuple,
    }

    const { mcpConfigPath, promptPath, hooksPath, env } = writeCommonRuntimeFiles(context, hooksPayload)
    const mcpCommand = context.mcpCommand ?? 'famlr-mcp'
    const mcpArguments = context.mcpArgs ?? []

    const arguments_: string[] = []
    if (context.resumeSessionId !== undefined && context.resumeSessionId !== '') {
      arguments_.push('resume', context.resumeSessionId)
    }
    if (context.autonomous !== false) {
      arguments_.push('--dangerously-bypass-approvals-and-sandbox')
    }

    arguments_.push(
      '-c',
      `mcp_servers.famlr.command=${JSON.stringify(mcpCommand)}`,
      '-c',
      `mcp_servers.famlr.args=${JSON.stringify(mcpArguments)}`,
      ...Object.entries(env).flatMap(([k, v]) => ['-c', `mcp_servers.famlr.env.${k}=${JSON.stringify(v)}`]),
      '-c',
      `notify=${JSON.stringify(notifyTuple)}`,
      '-c',
      `model_instructions_file=${JSON.stringify(promptPath)}`,
    )

    if (context.model !== undefined && context.model !== '') {
      arguments_.push('-c', `model=${JSON.stringify(context.model)}`)
    }

    return {
      herdrKind: 'codex',
      args: arguments_,
      env,
      mcpConfigPath,
      promptPath,
      hooksPath,
    }
  }
}

function ensurePluginGitignore(cwd: string): void {
  if (!fs.existsSync(path.join(cwd, '.git'))) {
    return
  }
  const gitignorePath = path.join(cwd, '.gitignore')
  const entry = '.agents/plugins/famlr/'
  const current = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : ''
  if (current.split(/\r?\n/).some(line => line.trim() === entry)) {
    return
  }
  const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : ''
  fs.writeFileSync(gitignorePath, `${current}${prefix}${entry}\n`, 'utf8')
}

function writeAgyPluginBundle(options: {
  cwd: string
  mcpConfigPath: string
  hooksPayload: unknown
  systemPrompt: string
}): void {
  const pluginDirectory = path.join(options.cwd, '.agents', 'plugins', 'famlr')
  const rulesDirectory = path.join(pluginDirectory, 'rules')
  fs.mkdirSync(rulesDirectory, { recursive: true })
  fs.writeFileSync(path.join(pluginDirectory, 'plugin.json'), `${JSON.stringify({ name: 'famlr' }, null, 2)}\n`, 'utf8')
  fs.copyFileSync(options.mcpConfigPath, path.join(pluginDirectory, 'mcp_config.json'))
  fs.writeFileSync(path.join(pluginDirectory, 'hooks.json'), `${JSON.stringify(options.hooksPayload, null, 2)}\n`, 'utf8')
  fs.writeFileSync(path.join(rulesDirectory, 'AGENTS.md'), options.systemPrompt, 'utf8')
  ensurePluginGitignore(options.cwd)
}

function readGlobalAgySettings(): Record<string, unknown> {
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  }
  catch {
    return {}
  }
}

function resolveRealCwd(cwd: string): string {
  try {
    return fs.realpathSync(cwd)
  }
  catch {
    return cwd
  }
}

function buildAgySettings(cwd: string, model?: string): Record<string, unknown> {
  const baseSettings = readGlobalAgySettings()
  const existingTrusted = Array.isArray(baseSettings.trustedWorkspaces)
    ? baseSettings.trustedWorkspaces.filter((item): item is string => typeof item === 'string')
    : []
  const nextSettings: Record<string, unknown> = {
    ...baseSettings,
    trustedWorkspaces: [...new Set([...existingTrusted, cwd, resolveRealCwd(cwd)])],
  }
  if (model !== undefined && model !== '') {
    nextSettings.model = model
    if (!model.toLowerCase().includes('orchestrator')) {
      delete nextSettings.orchestrator
    }
  }
  return nextSettings
}

/**
 * Generates launch specs and workspace plugin bundle (`mcp_config.json`, `hooks.json`,
 * and `rules/AGENTS.md`) for Antigravity CLI (`agy`).
 */
export class AgyDriver implements AgentDriver {
  readonly kind: DriverKind = 'agy'

  prepareLaunch(context: DriverLaunchContext): DriverLaunchSpec {
    const bin = context.famlrBin ?? 'famlr'
    const command = [...resolveCliInvocation(bin), 'internal', 'hook-event', '--agent', context.agentName, '--event', 'stop']
      .map(argument => shellQuote(argument))
      .join(' ')
    const hooksPayload = {
      'famlr-stop': {
        Stop: [
          {
            type: 'command',
            command,
          },
        ],
      },
    }

    const { mcpConfigPath, promptPath, hooksPath, env } = writeCommonRuntimeFiles(context, hooksPayload)
    const settingsPath = path.join(context.runtimeDir, 'agy-settings.json')
    fs.writeFileSync(settingsPath, `${JSON.stringify(buildAgySettings(context.cwd, context.model), null, 2)}\n`, 'utf8')
    writeAgyPluginBundle({
      cwd: context.cwd,
      mcpConfigPath,
      hooksPayload,
      systemPrompt: context.systemPrompt,
    })

    const arguments_: string[] = ['--settings', settingsPath]
    if (context.resumeSessionId !== undefined && context.resumeSessionId !== '') {
      arguments_.push('--resume', context.resumeSessionId)
    }
    if (context.autonomous !== false) {
      arguments_.push('--dangerously-skip-permissions')
    }
    if (context.model !== undefined && context.model !== '') {
      arguments_.push('--model', context.model)
    }

    return {
      herdrKind: 'agy',
      args: arguments_,
      env,
      mcpConfigPath,
      promptPath,
      hooksPath,
    }
  }
}
