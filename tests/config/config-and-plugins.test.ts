import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadFamlrConfig, resolveFamlrConfigPath, seedDefaultFamlrConfig } from '../../src/config/index.ts'
import { createBuiltinPlugins, loadPlugins } from '../../src/plugins/index.ts'

const temporaryDirectories: string[] = []

function makeTemporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'famlr-config-plugin-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('famlr config & plugin system', () => {
  it('seeds default famlr.config.json and applies environment overrides', () => {
    const famlrHome = makeTemporaryDirectory()
    const configPath = seedDefaultFamlrConfig(famlrHome)
    expect(fs.existsSync(configPath)).toBe(true)
    expect(configPath).toBe(resolveFamlrConfigPath(famlrHome))

    const defaults = loadFamlrConfig(famlrHome, {})
    expect(defaults.terminalHost).toBe('herdr')
    expect(defaults.defaultDriver).toBe('claude')
    expect(defaults.web.allowTerminalInput).toBe(true)
    expect(defaults.heartbeat.enabled).toBe(true)
    expect(defaults.heartbeat.intervalMs).toBe(1_800_000)

    const overridden = loadFamlrConfig(famlrHome, {
      FAMLR_TERMINAL_HOST: 'tmux',
      FAMLR_DEFAULT_DRIVER: 'pi',
      FAMLR_ALLOW_TERMINAL_INPUT: 'false',
    })
    expect(overridden.terminalHost).toBe('tmux')
    expect(overridden.defaultDriver).toBe('pi')
    expect(overridden.web.allowTerminalInput).toBe(false)
  })

  it('loads built-in plugins and allows external ESM plugins to extend and override', async () => {
    const famlrHome = makeTemporaryDirectory()
    const pluginDirectory = path.join(famlrHome, 'plugins', 'custom-ext')
    fs.mkdirSync(pluginDirectory, { recursive: true })
    fs.writeFileSync(
      path.join(pluginDirectory, 'index.mjs'),
      [
        'export default {',
        '  id: "custom-ext",',
        '  version: "1.0.0",',
        '  webPanels: [',
        '    {',
        '      id: "platform-runtime",',
        '      title: "Overridden Runtime Panel",',
        '      fetchData: async () => ({ kind: "list", items: ["custom-item-1"] }),',
        '    },',
        '    {',
        '      id: "extra-panel",',
        '      title: "Extra Plugin Panel",',
        '      fetchData: async () => ({ kind: "markdown", content: "Hello Plugin" }),',
        '    },',
        '  ],',
        '}',
        '',
      ].join('\n'),
      'utf8',
    )

    const config = loadFamlrConfig(famlrHome, {})
    const registry = await loadPlugins({
      famlrHome,
      config,
      builtinPlugins: createBuiltinPlugins(),
    })

    expect(registry.getSourceAdapter('feishu')).toBeDefined()
    expect(registry.listDefaultSources().map(s => s.id)).toEqual(['feishu', 'cron', 'telemetry'])

    const panels = await registry.collectWebPanels()
    const overridden = panels.find(p => p.id === 'platform-runtime')
    const extra = panels.find(p => p.id === 'extra-panel')
    expect(overridden?.title).toBe('Overridden Runtime Panel')
    expect(overridden?.payload).toEqual({ kind: 'list', items: ['custom-item-1'] })
    expect(extra?.payload).toEqual({ kind: 'markdown', content: 'Hello Plugin' })
  })
})
