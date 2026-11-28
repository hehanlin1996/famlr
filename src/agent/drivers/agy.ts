import type { AgentDriver, DriverKind, DriverLaunchContext, DriverLaunchSpec } from './types.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DriverKindValue } from '../../shared/constants.ts'
import { HOOK_EVENT_SUBCOMMAND, INTERNAL_SUBCOMMAND, resolveCliInvocation, shellQuote, writeCommonRuntimeFiles } from './types.ts'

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
  readonly kind: DriverKind = DriverKindValue.Agy

  prepareLaunch(context: DriverLaunchContext): DriverLaunchSpec {
    const bin = context.famlrBin ?? 'famlr'
    const command = [...resolveCliInvocation(bin), INTERNAL_SUBCOMMAND, HOOK_EVENT_SUBCOMMAND, '--agent', context.agentName, '--event', 'stop']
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
      herdrKind: DriverKindValue.Agy,
      args: arguments_,
      env,
      mcpConfigPath,
      promptPath,
      hooksPath,
    }
  }
}
