# Plugin Development (`src/plugins/`)

`famlr` exposes a lightweight plugin interface (`FamlrPlugin` in `src/plugins/types.ts`) so you can add custom event sources, prompt injections, and Web Control Center panels without modifying core daemon code.

---

## Plugin Interface

```ts
export interface FamlrPlugin {
  id: string
  version?: string
  sources?: SourcePluginContribution[]
  prompts?: PromptContribution[]
  webPanels?: WebPanelContribution[]
  setup?: (context: FamlrPluginContext) => void | Promise<void>
}
```

### Extension Points

1. **`sources` (`SourcePluginContribution`)**
   - Register a `SourceAdapter` (inbound normalization + outbound channel delivery) and an optional `defaultRecord` factory.
2. **`prompts` (`PromptContribution`)**
   - Inject domain context into `famlr-main` or `worker-<ticket-id>` system/turn prompts.
3. **`webPanels` (`WebPanelContribution`)**
   - Add custom status cards or tables to the Web Control Center (`/api/plugins/panels`).

---

## Example: Custom Web Panel Plugin

```ts
import type { FamlrPlugin } from 'famlr/plugins'

const myPlugin: FamlrPlugin = {
  id: 'custom:build-status',
  version: '1.0.0',
  webPanels: [
    {
      id: 'ci-health',
      title: 'CI Health',
      section: 'control',
      fetchData: async context => ({
        kind: 'cards',
        items: [
          { label: 'Workspace', value: context.famlrHome },
          { label: 'Default Driver', value: context.config.defaultDriver },
        ],
      }),
    },
  ],
}

export default myPlugin
```

---

## Registering an External Plugin

Add the plugin entry to `<FAMLR_HOME>/famlr.config.json`:

```json
{
  "plugins": [
    {
      "path": "./plugins/build-status.mjs",
      "enabled": true,
      "options": {}
    }
  ]
}
```

Relative paths are resolved against `<FAMLR_HOME>`. When the daemon starts, `src/plugins/loader.ts` loads enabled plugins, runs `setup(context)`, and registers their contributions in `PluginRegistry`.
