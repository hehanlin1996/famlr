import type { AgentDriver, DriverKind, DriverLaunchContext, DriverLaunchSpec } from './types.ts'
import { DriverKindValue } from '../../shared/constants.ts'
import { writeCommonRuntimeFiles } from './types.ts'

/**
 * Generates launch specs, mcp.json, and prompt.md for `pi` coding assistant.
 */
export class PiDriver implements AgentDriver {
  readonly kind: DriverKind = DriverKindValue.Pi

  prepareLaunch(context: DriverLaunchContext): DriverLaunchSpec {
    const { mcpConfigPath, promptPath, hooksPath, env } = writeCommonRuntimeFiles(context, {})
    const arguments_: string[] = ['--append-system-prompt', promptPath]

    if (context.resumeSessionId !== undefined && context.resumeSessionId !== '') {
      arguments_.push('--session', context.resumeSessionId)
    }
    else if (context.sessionId !== undefined && context.sessionId !== '') {
      arguments_.push('--session-id', context.sessionId)
    }

    if (context.model !== undefined && context.model !== '') {
      arguments_.push('--model', context.model)
    }

    return {
      herdrKind: DriverKindValue.Pi,
      args: arguments_,
      env: {
        ...env,
        PI_MCP_CONFIG: mcpConfigPath,
      },
      mcpConfigPath,
      promptPath,
      hooksPath,
    }
  }
}
