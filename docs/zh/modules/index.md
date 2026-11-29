# 模块依赖与边界

`famlr` 通过 ESLint `ts/no-restricted-imports` 与 `scripts/check-structure.mjs`（每个目录最多 15 个源文件）强制守护各模块边界，防止循环依赖与上帝文件膨胀。

```mermaid
flowchart LR
  CLI["cli/"] --> Bus["bus/"]
  WebSrv["web/ (服务端)"] --> Bus
  WebUI["web/src/ (React)"] -->|"HTTP + SSE"| WebSrv
  MCP["mcp/"] --> Bus
  Sources["sources/"] --> Bus
  Bus --> Daemon["daemon/"]
  Daemon --> Core["core/"]
  Daemon --> Store["store/"]
  Daemon --> Agent["agent/"]
  Daemon --> Sup["supervisor/"]
  Agent --> Core
  Store -.->|"仅 import type"| Core
  Plugins["plugins/"] --> Config["config/"]
```

## 硬性分层约束

- **`src/sources/*`** 禁止引用 `src/daemon/*`。
- **`src/bus/*`** 禁止引用 `src/agent/*`。
- **`src/store/*`** 禁止运行时引用 `src/core/*`（仅允许 `import type` 或引用 `src/shared/*`）。
- **`src/core/*`** 与 **`src/agent/*`** 禁止引用 `src/sources/*`。
- **`src/web/*`** 通过 `BusClient`（Unix Socket）与 daemon 通信，保持控制面解耦。

## 模块分组文档

- [Core 与 Store](/zh/modules/core-and-store)：领域模型、`Engine`、策略视图、`SqliteStore`、`DurableOutbox`、`EffectsQueue`
- [Daemon、Bus 与 MCP](/zh/modules/daemon-bus-mcp)：`FamlrDaemon`、`BusServer` / `BusClient`、`famlr-mcp` 标准输入输出服务
- [Agent 与 Sources](/zh/modules/agent-and-sources)：会话编排、投递队列、多驱动适配、终端宿主与飞书/定时/遥测源
- [Web、Config 与 Plugins](/zh/modules/web-config-plugins)：Web 控制台服务端与前端、双层配置与 ESM 插件注册中心
