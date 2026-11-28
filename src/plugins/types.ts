import type { AgentDriver } from '../agent/driver.ts'
import type { TerminalHost } from '../agent/terminal-host.ts'
import type { FamlrConfig } from '../config/index.ts'
import type { SourcePolicyAdapter } from '../shared/source-adapters.ts'
import type { PluginPanelPayload } from '../shared/web-contract.ts'
import type { SourceRecord } from '../store/index.ts'

export interface FamlrPluginContext {
  famlrHome: string
  config: FamlrConfig
  pluginConfig: Record<string, unknown>
}

export interface PromptContribution {
  id: string
  role: 'main' | 'executor' | 'both'
  content: string
}

export interface WebPanelContribution {
  id: string
  title: string
  section?: string
  fetchData: (context: FamlrPluginContext) => Promise<PluginPanelPayload>
}

export interface SourcePluginContribution {
  adapter?: SourcePolicyAdapter
  defaultRecord?: () => SourceRecord
}

export interface FamlrPlugin {
  id: string
  version?: string
  drivers?: AgentDriver[]
  terminalHosts?: Record<string, (context: FamlrPluginContext) => TerminalHost>
  sources?: SourcePluginContribution[]
  prompts?: PromptContribution[]
  webPanels?: WebPanelContribution[]
}
