import type { FamlrPlugin } from './types.ts'
import { BuiltinSourceId } from '../shared/constants.ts'
import { createDefaultCronSourceRecord } from '../sources/cron.ts'
import { feishuSourceAdapter } from '../sources/feishu-policy.ts'
import { createDefaultFeishuSourceRecord } from '../sources/feishu.ts'
import { createDefaultTelemetrySourceRecord } from '../sources/telemetry/index.ts'

/**
 * Returns the built-in Famlr plugins (Feishu, Cron, and Platform Summary panel).
 */
export function createBuiltinPlugins(): FamlrPlugin[] {
  return [
    {
      id: `builtin:${BuiltinSourceId.Feishu}`,
      version: '0.6.0',
      sources: [
        {
          adapter: feishuSourceAdapter,
          defaultRecord: createDefaultFeishuSourceRecord,
        },
      ],
    },
    {
      id: `builtin:${BuiltinSourceId.Cron}`,
      version: '0.6.0',
      sources: [
        {
          defaultRecord: createDefaultCronSourceRecord,
        },
      ],
    },
    {
      id: `builtin:${BuiltinSourceId.Telemetry}`,
      version: '0.6.0',
      sources: [
        {
          defaultRecord: createDefaultTelemetrySourceRecord,
        },
      ],
    },
    {
      id: 'builtin:platform-summary',
      version: '0.6.0',
      webPanels: [
        {
          id: 'platform-runtime',
          title: 'Platform Runtime',
          section: 'control',
          fetchData: async context => ({
            kind: 'cards',
            items: [
              { label: 'Terminal Host', value: context.config.terminalHost },
              { label: 'Default Driver', value: context.config.defaultDriver },
              { label: 'Heartbeat', value: context.config.heartbeat.enabled ? `${Math.round(context.config.heartbeat.intervalMs / 60_000)}m` : 'disabled' },
              { label: 'Terminal Input', value: context.config.web.allowTerminalInput ? 'allowed' : 'locked' },
            ],
          }),
        },
      ],
    },
  ]
}
