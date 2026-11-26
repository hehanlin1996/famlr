import fs from 'node:fs'
import path from 'node:path'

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
  prepareLaunch(ctx: DriverLaunchContext): DriverLaunchSpec
}

function buildAgentEnv(ctx: DriverLaunchContext): Record<string, string> {
  const env: Record<string, string> = {
    FAMLR_SOCKET: ctx.socketPath,
    FAMLR_ROLE: ctx.role,
  }
  if (ctx.famlrHome) {
    env.FAMLR_HOME = ctx.famlrHome
  }
  if (ctx.ticketId) {
    env.FAMLR_TICKET_ID = ctx.ticketId
  }
  return env
}

function writeCommonRuntimeFiles(
  ctx: DriverLaunchContext,
  hooksPayload: unknown,
): { mcpConfigPath: string; promptPath: string; hooksPath: string; env: Record<string, string> } {
  fs.mkdirSync(ctx.runtimeDir, { recursive: true })
  const env = buildAgentEnv(ctx)
  const mcpCommand = ctx.mcpCommand ?? 'famlr-mcp'
  const mcpArgs = ctx.mcpArgs ?? []

  const mcpConfigPath = path.join(ctx.runtimeDir, 'mcp.json')
  const promptPath = path.join(ctx.runtimeDir, 'prompt.md')
  const hooksPath = path.join(ctx.runtimeDir, 'hooks.json')

  const mcpConfig = {
    mcpServers: {
      famlr: {
        command: mcpCommand,
        args: mcpArgs,
        env,
      },
    },
  }

  fs.writeFileSync(mcpConfigPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, 'utf8')
  fs.writeFileSync(promptPath, ctx.systemPrompt, 'utf8')
  fs.writeFileSync(hooksPath, `${JSON.stringify(hooksPayload, null, 2)}\n`, 'utf8')

  return { mcpConfigPath, promptPath, hooksPath, env }
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

function hookCommand(ctx: DriverLaunchContext, event: string): string {
  const bin = ctx.famlrBin ?? 'famlr'
  return [bin, 'internal', 'hook-event', '--agent', ctx.agentName, '--event', event]
    .map(shellQuote)
    .join(' ')
}

/**
 * Generates launch specs, mcp.json, prompt.md, and Stop/Notification hooks for Claude Code.
 */
export class ClaudeDriver implements AgentDriver {
  readonly kind: DriverKind = 'claude'

  prepareLaunch(ctx: DriverLaunchContext): DriverLaunchSpec {
    const hooksPayload = {
      hooks: {
        Stop: [
          {
            matcher: '',
            hooks: [
              {
                type: 'command',
                command: hookCommand(ctx, 'stop'),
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
                command: hookCommand(ctx, 'notification'),
              },
            ],
          },
        ],
      },
    }

    const { mcpConfigPath, promptPath, hooksPath, env } = writeCommonRuntimeFiles(ctx, hooksPayload)
    const args: string[] = []

    if (ctx.resumeSessionId) {
      args.push('--resume', ctx.resumeSessionId)
    } else if (ctx.sessionId) {
      args.push('--session-id', ctx.sessionId)
    }

    args.push(
      '--mcp-config',
      mcpConfigPath,
      '--strict-mcp-config',
      '--settings',
      hooksPath,
      '--append-system-prompt-file',
      promptPath,
      '--dangerously-skip-permissions',
    )

    if (ctx.model) {
      args.push('--model', ctx.model)
    }

    return {
      herdrKind: 'claude',
      args,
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

  prepareLaunch(ctx: DriverLaunchContext): DriverLaunchSpec {
    const bin = ctx.famlrBin ?? 'famlr'
    const notifyTuple = [bin, 'internal', 'hook-event', '--agent', ctx.agentName, '--event', 'stop']
    const hooksPayload = {
      notify: notifyTuple,
    }

    const { mcpConfigPath, promptPath, hooksPath, env } = writeCommonRuntimeFiles(ctx, hooksPayload)
    const mcpCommand = ctx.mcpCommand ?? 'famlr-mcp'
    const mcpArgs = ctx.mcpArgs ?? []

    const args: string[] = []
    if (ctx.resumeSessionId) {
      args.push('resume', ctx.resumeSessionId)
    }
    if (ctx.autonomous !== false) {
      args.push('--dangerously-bypass-approvals-and-sandbox')
    }

    args.push(
      '-c',
      `mcp_servers.famlr.command=${JSON.stringify(mcpCommand)}`,
      '-c',
      `mcp_servers.famlr.args=${JSON.stringify(mcpArgs)}`,
      '-c',
      `mcp_servers.famlr.env=${JSON.stringify(env)}`,
      '-c',
      `notify=${JSON.stringify(notifyTuple)}`,
      '-c',
      `model_instructions_file=${JSON.stringify(promptPath)}`,
    )

    if (ctx.model) {
      args.push('-c', `model=${JSON.stringify(ctx.model)}`)
    }

    return {
      herdrKind: 'codex',
      args,
      env,
      mcpConfigPath,
      promptPath,
      hooksPath,
    }
  }
}
