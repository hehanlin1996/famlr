import type { AgentDriver, DriverKind, DriverLaunchContext, DriverLaunchSpec } from './types.ts'
import { DriverKindValue } from '../../shared/constants.ts'
import { writeCommonRuntimeFiles } from './types.ts'

/**
 * Generates launch specs, mcp.json, and prompt.md for DeepSeek Harness (`dsh`).
 */
export class DshDriver implements AgentDriver {
  readonly kind: DriverKind = DriverKindValue.Dsh

  prepareLaunch(context: DriverLaunchContext): DriverLaunchSpec {
    const { mcpConfigPath, promptPath, hooksPath, env } = writeCommonRuntimeFiles(context, {})
    const profile = context.dshProfile ?? 'headless'
    const arguments_: string[] = ['--profile', profile]

    if (context.resumeSessionId !== undefined && context.resumeSessionId !== '') {
      arguments_.push('--session-id', context.resumeSessionId)
    }
    if (context.autonomous !== false) {
      arguments_.push('--approval-policy', 'never')
    }
    if (context.model !== undefined && context.model !== '') {
      arguments_.push('--model', context.model)
    }

    return {
      herdrKind: DriverKindValue.Dsh,
      args: arguments_,
      env: {
        ...env,
        DSH_MCP_CONFIG: mcpConfigPath,
        DSH_SYSTEM_PROMPT_FILE: promptPath,
      },
      mcpConfigPath,
      promptPath,
      hooksPath,
    }
  }
}
