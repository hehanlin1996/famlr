import type { AgentDriver } from '../agent/driver.ts'
import type { TerminalHost } from '../agent/terminal-host.ts'
import type { SourcePolicyAdapter } from '../shared/source-adapters.ts'
import type { PluginPanelDto } from '../shared/web-contract.ts'
import type { SourceRecord } from '../store/index.ts'
import type { FamlrPlugin, FamlrPluginContext, PromptContribution, WebPanelContribution } from './types.ts'
import { registerSourceAdapter } from '../shared/source-adapters.ts'

export interface RegisteredWebPanel {
  pluginId: string
  contribution: WebPanelContribution
  context: FamlrPluginContext
}

function collectMapValues<T>(map: ReadonlyMap<string, T>): T[] {
  const values: T[] = []
  for (const value of map.values()) {
    values.push(value)
  }
  return values
}

/**
 * Central in-process registry for `FamlrPlugin` contributions.
 * Later plugins registering the same `id` override earlier ones cleanly.
 */
export class PluginRegistry {
  private readonly plugins = new Map<string, FamlrPlugin>()
  private readonly drivers = new Map<string, AgentDriver>()
  private readonly terminalHosts = new Map<string, (context: FamlrPluginContext) => TerminalHost>()
  private readonly sourceAdapters = new Map<string, SourcePolicyAdapter>()
  private readonly defaultSources = new Map<string, () => SourceRecord>()
  private readonly prompts = new Map<string, PromptContribution>()
  private readonly webPanels = new Map<string, RegisteredWebPanel>()

  private registerSources(plugin: FamlrPlugin): void {
    const sources = plugin.sources ?? []
    for (const source of sources) {
      if (source.adapter) {
        this.sourceAdapters.set(source.adapter.sourceId, source.adapter)
        registerSourceAdapter(source.adapter)
      }
      if (source.defaultRecord) {
        const record = source.defaultRecord()
        this.defaultSources.set(record.id, source.defaultRecord)
      }
    }
  }

  private registerUiAndPrompts(plugin: FamlrPlugin, context: FamlrPluginContext): void {
    const prompts = plugin.prompts ?? []
    for (const prompt of prompts) {
      this.prompts.set(prompt.id, prompt)
    }
    const panels = plugin.webPanels ?? []
    for (const panel of panels) {
      this.webPanels.set(panel.id, { pluginId: plugin.id, contribution: panel, context })
    }
  }

  register(plugin: FamlrPlugin, context: FamlrPluginContext): void {
    this.plugins.set(plugin.id, plugin)

    const drivers = plugin.drivers ?? []
    for (const driver of drivers) {
      this.drivers.set(driver.kind, driver)
    }

    if (plugin.terminalHosts) {
      const hostEntries = Object.entries(plugin.terminalHosts)
      for (const [hostId, factory] of hostEntries) {
        this.terminalHosts.set(hostId, factory)
      }
    }

    this.registerSources(plugin)
    this.registerUiAndPrompts(plugin, context)
  }

  getPlugin(id: string): FamlrPlugin | undefined {
    return this.plugins.get(id)
  }

  listPlugins(): FamlrPlugin[] {
    return collectMapValues(this.plugins)
  }

  getDriver(kind: string): AgentDriver | undefined {
    return this.drivers.get(kind)
  }

  listDrivers(): AgentDriver[] {
    return collectMapValues(this.drivers)
  }

  getTerminalHostFactory(hostId: string): ((context: FamlrPluginContext) => TerminalHost) | undefined {
    return this.terminalHosts.get(hostId)
  }

  getSourceAdapter(sourceId: string): SourcePolicyAdapter | undefined {
    return this.sourceAdapters.get(sourceId)
  }

  listDefaultSources(): SourceRecord[] {
    return collectMapValues(this.defaultSources).map(factory => factory())
  }

  listPrompts(role?: 'main' | 'executor'): PromptContribution[] {
    const all = collectMapValues(this.prompts)
    if (!role) {
      return all
    }
    return all.filter(item => item.role === role || item.role === 'both')
  }

  async collectWebPanels(): Promise<PluginPanelDto[]> {
    const panels: PluginPanelDto[] = []
    for (const entry of this.webPanels.values()) {
      const payload = await entry.contribution.fetchData(entry.context)
      panels.push({
        id: entry.contribution.id,
        pluginId: entry.pluginId,
        title: entry.contribution.title,
        ...(entry.contribution.section !== undefined && { section: entry.contribution.section }),
        payload,
      })
    }
    return panels
  }
}
