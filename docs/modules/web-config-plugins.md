# Web Console, Config & Plugins (`src/web/`, `src/config/`, `src/plugins/`)

This page documents the HTTP/SSE Web Console server, configuration loader/schema, and the plugin registry.

---

## Web Server (`src/web/`)

```text
src/web/
├── server.ts             # HTTP + SSE server, routing, auth, static asset serving
├── daemon.ts             # `famlr web` lifecycle & daemon attach helpers
├── api-chat.ts           # /api/chat & /api/chat/messages handlers
├── api-tickets.ts        # /api/tickets* handlers
├── api-control.ts        # /api/goals*, /api/policy*, /api/sources*, /api/overview
├── api-herdr.ts          # /api/herdr/* pane listing & terminal input handlers
├── api-wiki-logs.ts      # /api/wiki*, /api/logs handlers
├── herdr-socket.ts       # WebSocket / socket bridge for live terminal output
├── pane-delta.ts         # Incremental pane diffing for SSE updates
├── http-utilities.ts     # JSON response, CORS/CSP, body parsing helpers
└── index.ts              # Public exports
```

### Key Responsibilities

- **Static bundle serving** — Serves the compiled React/Vite frontend (`dist/web/`) for non-`/api/*` requests with path-traversal protection.
- **SSE Event Stream (`/api/events`)** — Pushes real-time updates (ticket transitions, chat messages, log lines, pane deltas) to connected browser tabs.
- **Terminal Safety Gate** — `POST /api/herdr/*` terminal input routes are disabled by default unless `web.allowTerminalInput` (or `FAMLR_ALLOW_TERMINAL_INPUT=true`) is explicitly enabled.
- **Plugin Panels (`/api/plugins/panels`)** — Aggregates `WebPanelContribution` cards/tables from registered plugins into the Control Center UI.

---

## Configuration (`src/config/`)

```text
src/config/
├── schema.ts             # Zod schemas (FamlrConfigSchema and sub-schemas)
├── loader.ts             # Loads <FAMLR_HOME>/famlr.config.json + FAMLR_* overrides
└── index.ts              # Re-exports
```

### Schema Highlights (`src/config/schema.ts`)

| Schema                     | Purpose                       | Key Defaults                                                   |
| :------------------------- | :---------------------------- | :------------------------------------------------------------- |
| `FamlrConfigSchema`        | Root config object            | `terminalHost: 'herdr'`, `defaultDriver: 'claude'`             |
| `WebConfigSchema`          | Web Console binding & safety  | `port: 3721`, `host: '127.0.0.1'`, `allowTerminalInput: false` |
| `LimitsConfigSchema`       | Concurrency & queue bounds    | `maxConcurrentExecutors: 3`, `maxPendingPerThread: 20`         |
| `HeartbeatConfigSchema`    | Periodic health/goal check    | `enabled: true`, `intervalMs: 1800000` (30m)                   |
| `AlertChannelConfigSchema` | Alert routing destination     | `channel: 'feishu'`, `silentHours: null`                       |
| `DriversInfraConfigSchema` | Driver CLI overrides & models | `executorDrivers: {}`                                          |
| `PluginEntrySchema`        | External plugin registration  | `path`, `enabled: true`, `options`                             |

### Environment Overrides (`src/config/loader.ts`)

`loadFamlrConfig()` reads `<famlrHome>/famlr.config.json` (if present) and applies environment overrides including `FAMLR_TERMINAL_HOST`, `FAMLR_DEFAULT_DRIVER`, and `FAMLR_ALLOW_TERMINAL_INPUT` before validating with `FamlrConfigSchema`.

---

## Plugin System (`src/plugins/`)

```text
src/plugins/
├── types.ts              # FamlrPlugin, FamlrPluginContext, contribution interfaces
├── registry.ts           # PluginRegistry (sources, promptContributions, webPanels)
├── builtin.ts            # Built-in plugins: feishu, cron, telemetry, platform-summary
├── loader.ts             # Dynamic plugin loader from famlr.config.json `plugins`
└── index.ts              # Re-exports
```

### Built-in Plugins (`src/plugins/builtin.ts`)

`createBuiltinPlugins()` registers four built-in plugins:

1. `builtin:feishu` — Provides `feishuSourceAdapter` and default Feishu source record.
2. `builtin:cron` — Provides default Cron source record.
3. `builtin:telemetry` — Provides default Telemetry source record.
4. `builtin:platform-summary` — Contributes the **Platform Runtime** card panel (`platform-runtime`) to the Web Control Center (`section: 'control'`), displaying `Terminal Host`, `Default Driver`, `Heartbeat`, and `Terminal Input`.
