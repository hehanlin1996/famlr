import type { AgentDriver, DriverKind, DriverLaunchContext, DriverLaunchSpec } from './types.ts'
import { DriverKindValue } from '../../shared/constants.ts'
import { hookCommand, writeCommonRuntimeFiles } from './types.ts'

/**
 * Generates launch specs, mcp.json, prompt.md, and symmetric stop hooks for DeepSeek Harness (`dsh`).
 */
export class DshDriver implements AgentDriver {
  readonly kind: DriverKind = DriverKindValue.Dsh

  prepareLaunch(context: DriverLaunchContext): DriverLaunchSpec {
    const hooksPayload = { stop: hookCommand(context, 'stop') }
    const { mcpConfigPath, promptPath, hooksPath, env } = writeCommonRuntimeFiles(context, hooksPayload)
    const profile = context.dshProfile ?? 'tui'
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
