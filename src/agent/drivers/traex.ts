import type { AgentDriver, DriverKind, DriverLaunchContext, DriverLaunchSpec } from './types.ts'
import { DriverKindValue } from '../../shared/constants.ts'
import {
  HOOK_EVENT_SUBCOMMAND,
  INTERNAL_SUBCOMMAND,
  resolveCliInvocation,
  resolveTrustedPaths,
  writeCommonRuntimeFiles,
} from './types.ts'

/**
 * Generates launch specs, mcp.json, and prompt.md for TRAE CLI (`traex`).
 */
export class TraexDriver implements AgentDriver {
  readonly kind: DriverKind = DriverKindValue.Traex

  prepareLaunch(context: DriverLaunchContext): DriverLaunchSpec {
    const bin = context.famlrBin ?? 'famlr'
    const notifyTuple = [...resolveCliInvocation(bin), INTERNAL_SUBCOMMAND, HOOK_EVENT_SUBCOMMAND, '--agent', context.agentName, '--event', 'stop']
    const hooksPayload = { notify: notifyTuple }
    const { mcpConfigPath, promptPath, hooksPath, env } = writeCommonRuntimeFiles(context, hooksPayload)
    const mcpCommand = context.mcpCommand ?? 'famlr-mcp'
    const mcpArguments = context.mcpArgs ?? []
    const isAutonomous = context.autonomous !== false

    const arguments_: string[] = []
    if (context.resumeSessionId !== undefined && context.resumeSessionId !== '') {
      arguments_.push('exec', 'resume', context.resumeSessionId)
    }
    if (isAutonomous) {
      arguments_.push('--dangerously-bypass-approvals-and-sandbox')
    }

    arguments_.push(
      '-c',
      'check_for_update_on_startup=false',
      ...(isAutonomous
        ? resolveTrustedPaths(context.cwd).flatMap(trustedPath => [
            '-c',
            `projects.${JSON.stringify(trustedPath)}.trust_level="trusted"`,
          ])
        : []),
      '-c',
      `mcp_servers.famlr.command=${JSON.stringify(mcpCommand)}`,
      '-c',
      `mcp_servers.famlr.args=${JSON.stringify(mcpArguments)}`,
      ...Object.entries(env)
        .filter(([k]) => k !== 'PATH')
        .flatMap(([k, v]) => ['-c', `mcp_servers.famlr.env.${k}=${JSON.stringify(v)}`]),
      '-c',
      `notify=${JSON.stringify(notifyTuple)}`,
      '-c',
      `model_instructions_file=${JSON.stringify(promptPath)}`,
    )

    if (context.model !== undefined && context.model !== '') {
      arguments_.push('-c', `model=${JSON.stringify(context.model)}`)
    }

    return {
      herdrKind: DriverKindValue.Traex,
      args: arguments_,
      env,
      mcpConfigPath,
      promptPath,
      hooksPath,
    }
  }
}
