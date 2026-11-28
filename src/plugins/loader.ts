import type { FamlrConfig, PluginConfigEntry } from '../config/index.ts'
import type { FamlrPlugin } from './types.ts'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { PluginRegistry } from './registry.ts'

const ENTRY_FILENAMES = ['index.mjs', 'index.js']

function resolvePluginEntryFile(directory: string): string | undefined {
  for (const filename of ENTRY_FILENAMES) {
    const candidate = path.join(directory, filename)
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }
  return undefined
}

function discoverExternalPluginPaths(famlrHome: string): string[] {
  const pluginsRoot = path.join(famlrHome, 'plugins')
  if (!fs.existsSync(pluginsRoot) || !fs.statSync(pluginsRoot).isDirectory()) {
    return []
  }
  const entries = fs.readdirSync(pluginsRoot, { withFileTypes: true })
  const sortedEntries = entries.toSorted((a, b) => a.name.localeCompare(b.name))
  const paths: string[] = []
  for (const entry of sortedEntries) {
    if (!entry.isDirectory()) {
      continue
    }
    const entryFile = resolvePluginEntryFile(path.join(pluginsRoot, entry.name))
    if (entryFile !== undefined) {
      paths.push(entryFile)
    }
  }
  return paths
}

async function importPluginModule(modulePath: string): Promise<FamlrPlugin> {
  const resolved = path.resolve(modulePath)
  const imported = (await import(pathToFileURL(resolved).href)) as {
    default?: FamlrPlugin
    plugin?: FamlrPlugin
  }
  const candidate = imported.default ?? imported.plugin
  if (!candidate || typeof candidate.id !== 'string' || candidate.id.trim() === '') {
    throw new Error(`Invalid famlr plugin module at ${resolved}: missing default/plugin export with id`)
  }
  return candidate
}

function findPluginConfigEntry(
  entries: PluginConfigEntry[],
  pluginId: string,
): PluginConfigEntry | undefined {
  return entries.find(item => item.id === pluginId)
}

function registerIfEnabled(options: {
  registry: PluginRegistry
  plugin: FamlrPlugin
  famlrHome: string
  config: FamlrConfig
}): void {
  const { registry, plugin, famlrHome, config } = options
  const entry = findPluginConfigEntry(config.plugins, plugin.id)
  if (entry?.enabled === false) {
    return
  }
  registry.register(plugin, {
    famlrHome,
    config,
    pluginConfig: entry?.config ?? {},
  })
}

async function registerConfiguredEntries(
  registry: PluginRegistry,
  famlrHome: string,
  config: FamlrConfig,
): Promise<void> {
  for (const entry of config.plugins) {
    if (!entry.enabled || entry.path === undefined || entry.path === '') {
      continue
    }
    const resolvedPath = path.isAbsolute(entry.path)
      ? entry.path
      : path.resolve(famlrHome, entry.path)
    const plugin = await importPluginModule(resolvedPath)
    registry.register(plugin, {
      famlrHome,
      config,
      pluginConfig: entry.config,
    })
  }
}

/**
 * Loads built-in plugins followed by external ESM plugins from `<famlrHome>/plugins`
 * and explicit `config.plugins` entries (later entries override earlier ones).
 */
export async function loadPlugins(options: {
  famlrHome: string
  config: FamlrConfig
  builtinPlugins?: FamlrPlugin[]
}): Promise<PluginRegistry> {
  const { famlrHome, config, builtinPlugins = [] } = options
  const registry = new PluginRegistry()

  for (const plugin of builtinPlugins) {
    registerIfEnabled({ registry, plugin, famlrHome, config })
  }
  for (const discoveredPath of discoverExternalPluginPaths(famlrHome)) {
    const plugin = await importPluginModule(discoveredPath)
    registerIfEnabled({ registry, plugin, famlrHome, config })
  }
  await registerConfiguredEntries(registry, famlrHome, config)

  return registry
}
