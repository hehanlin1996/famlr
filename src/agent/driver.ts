import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

export type DriverKind = 'claude' | 'codex'

export interface DriverLaunchContext {
  agentName: string
  role: 'main' | 'executor'
  ticketId?: string
  famlrHome?: string
  runtimeDir: string
  socketPath: string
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
  herdrKind: 'claude' | 'codex'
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
