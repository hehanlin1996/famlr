# 插件开发（`src/plugins/`）

`famlr` 提供轻量级的插件接口（定义于 `src/plugins/types.ts` 中的 `FamlrPlugin`），允许在不改动内核代码的前提下扩展自定义事件源、Prompt 注入与 Web 控制中心面板。

---

## 插件接口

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

### 扩展点说明

1. **`sources`（`SourcePluginContribution`）**
   - 注册 `SourceAdapter`（入站标准化 + 出站渠道投递）以及可选的 `defaultRecord` 默认记录工厂。
2. **`prompts`（`PromptContribution`）**
   - 向 `famlr-main` 或 `worker-<ticket-id>` 的系统/轮次 Prompt 注入领域上下文。
3. **`webPanels`（`WebPanelContribution`）**
   - 向 Web 控制中心（`/api/plugins/panels`）添加自定义状态卡片或数据表。

---

## 示例：自定义 Web 面板插件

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

## 注册外部插件

在 `<FAMLR_HOME>/famlr.config.json` 中添加插件条目：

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

相对路径会基于 `<FAMLR_HOME>` 解析。守护进程启动时，`src/plugins/loader.ts` 会加载已启用的插件，执行 `setup(context)`，并将所有扩展项注册到 `PluginRegistry`。
