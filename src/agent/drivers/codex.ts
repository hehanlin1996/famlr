import type { AgentDriver, DriverKind, DriverLaunchContext, DriverLaunchSpec } from './types.ts'
import { DriverKindValue } from '../../shared/constants.ts'
import { HOOK_EVENT_SUBCOMMAND, INTERNAL_SUBCOMMAND, resolveCliInvocation, writeCommonRuntimeFiles } from './types.ts'

/**
 * Generates launch specs, mcp.json, prompt.md, and notify hooks for Codex CLI.
 */
export class CodexDriver implements AgentDriver {
  readonly kind: DriverKind = DriverKindValue.Codex

  prepareLaunch(context: DriverLaunchContext): DriverLaunchSpec {
    const bin = context.famlrBin ?? 'famlr'
    const notifyTuple = [...resolveCliInvocation(bin), INTERNAL_SUBCOMMAND, HOOK_EVENT_SUBCOMMAND, '--agent', context.agentName, '--event', 'stop']
    const hooksPayload = { notify: notifyTuple }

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
      herdrKind: DriverKindValue.Codex,
      args: arguments_,
      env,
      mcpConfigPath,
      promptPath,
      hooksPath,
    }
  }
}
