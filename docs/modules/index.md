# Module Map & Boundaries

`famlr` enforces strict dependency boundaries across `src/` and `web/src/` via ESLint (`ts/no-restricted-imports`) and `scripts/check-structure.mjs` (maximum 15 source files per directory).

```mermaid
flowchart LR
  CLI["cli/"] --> Bus["bus/"]
  WebSrv["web/ (server)"] --> Bus
  WebUI["web/src/ (React)"] -->|"HTTP + SSE"| WebSrv
  MCP["mcp/"] --> Bus
  Sources["sources/"] --> Bus
  Bus --> Daemon["daemon/"]
  Daemon --> Core["core/"]
  Daemon --> Store["store/"]
  Daemon --> Agent["agent/"]
  Daemon --> Sup["supervisor/"]
  Agent --> Core
  Store -.->|"import type only"| Core
  Plugins["plugins/"] --> Config["config/"]
```

## Key Boundary Rules

- **`src/sources/*`** must never import `src/daemon/*`.
- **`src/bus/*`** must never import `src/agent/*`.
- **`src/store/*`** must never runtime-import `src/core/*` (`import type` or `src/shared/*` only).
- **`src/core/*`** and **`src/agent/*`** must never import `src/sources/*`.
- **`src/web/*`** communicates with the daemon over `BusClient` (`famlr.sock`) without importing `src/daemon/*` internals.

## Module Groups

- [Core & Store](/modules/core-and-store): Domain models, `Engine`, `PolicyView`, `SqliteStore`, `DurableOutbox`, `EffectsQueue`
- [Daemon, Bus & MCP](/modules/daemon-bus-mcp): `FamlrDaemon`, `BusServer` / `BusClient`, `famlr-mcp` stdio server
- [Agent & Sources](/modules/agent-and-sources): `SessionManager`, `DeliveryQueue`, `PaneLifecycle`, `AgentDriver`, `HerdrHost`/`TmuxHost`, `feishu`/`cron`/`telemetry`
- [Web, Config & Plugins](/modules/web-config-plugins): `WebServer`, React SPA, `FamlrConfigSchema`, `PluginRegistry`
