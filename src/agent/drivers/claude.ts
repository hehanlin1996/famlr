import type { AgentDriver, DriverKind, DriverLaunchContext, DriverLaunchSpec } from './types.ts'
import { DriverKindValue } from '../../shared/constants.ts'
import { hookCommand, writeCommonRuntimeFiles } from './types.ts'

/**
 * Generates launch specs, mcp.json, prompt.md, and Stop/Notification hooks for Claude Code.
 */
export class ClaudeDriver implements AgentDriver {
  readonly kind: DriverKind = DriverKindValue.Claude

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
      herdrKind: DriverKindValue.Claude,
      args: arguments_,
      env,
      mcpConfigPath,
      promptPath,
      hooksPath,
    }
  }
}
