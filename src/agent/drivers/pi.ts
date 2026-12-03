import type { AgentDriver, DriverKind, DriverLaunchContext, DriverLaunchSpec } from './types.ts'
import fs from 'node:fs'
import path from 'node:path'
import { DriverKindValue } from '../../shared/constants.ts'
import { ensureGitInfoExclude } from './skill-injection.ts'
import { hookCommand, writeCommonRuntimeFiles } from './types.ts'

function stagePiProjectMcpConfig(cwd: string, mcpConfigPath: string): void {
  const piDirectory = path.join(cwd, '.pi')
  fs.mkdirSync(piDirectory, { recursive: true })
  fs.copyFileSync(mcpConfigPath, path.join(piDirectory, 'mcp.json'))
  ensureGitInfoExclude(cwd)
}

/**
 * Generates launch specs, mcp.json, prompt.md, and symmetric stop hooks for `pi` coding assistant.
 */
export class PiDriver implements AgentDriver {
  readonly kind: DriverKind = DriverKindValue.Pi

  prepareLaunch(context: DriverLaunchContext): DriverLaunchSpec {
    const hooksPayload = { stop: hookCommand(context, 'stop') }
    const { mcpConfigPath, promptPath, hooksPath, env } = writeCommonRuntimeFiles(context, hooksPayload)
    stagePiProjectMcpConfig(context.cwd, mcpConfigPath)

    const arguments_: string[] = ['--append-system-prompt', promptPath]
    if (context.autonomous !== false) {
      arguments_.push('--approve')
    }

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
