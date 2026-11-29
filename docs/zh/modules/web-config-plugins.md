# Web 控制台、配置与插件（`src/web/`、`src/config/`、`src/plugins/`）

本页介绍 HTTP/SSE Web 控制台服务端、配置加载与校验体系，以及插件注册中心。

---

## Web 服务端（`src/web/`）

```text
src/web/
├── server.ts             # HTTP + SSE 服务、路由分发、鉴权与静态资源托管
├── daemon.ts             # `famlr web` 生命周期与守护进程连接辅助
├── api-chat.ts           # /api/chat 与 /api/chat/messages 处理器
├── api-tickets.ts        # /api/tickets* 处理器
├── api-control.ts        # /api/goals*、/api/policy*、/api/sources*、/api/overview
├── api-herdr.ts          # /api/herdr/* 窗格列表与终端输入处理器
├── api-wiki-logs.ts      # /api/wiki*、/api/logs 处理器
├── herdr-socket.ts       # 实时终端输出桥接
├── pane-delta.ts         # 面向 SSE 推送的窗格增量计算
├── http-utilities.ts     # JSON 响应、请求体解析等 HTTP 工具
└── index.ts              # 模块导出
```

### 核心职责

- **静态资源托管** — 为非 `/api/*` 请求提供编译后的 React/Vite 前端（`dist/web/`），并内置路径穿越防护。
- **SSE 事件流（`/api/events`）** — 向已连接的浏览器标签页实时推送工单状态变更、对话消息、日志行与窗格增量。
- **终端输入安全闸门** — `POST /api/herdr/*` 终端输入接口默认关闭，仅在显式配置 `web.allowTerminalInput`（或 `FAMLR_ALLOW_TERMINAL_INPUT=true`）时放行。
- **插件面板聚合（`/api/plugins/panels`）** — 汇总各插件注册的 `WebPanelContribution`，渲染到控制中心页面。

---

## 配置系统（`src/config/`）

```text
src/config/
├── schema.ts             # Zod 校验 Schema（FamlrConfigSchema 及子 Schema）
├── loader.ts             # 加载 <FAMLR_HOME>/famlr.config.json 与 FAMLR_* 环境变量覆盖
└── index.ts              # 模块导出
```

### 核心 Schema（`src/config/schema.ts`）

| Schema                     | 用途                     | 关键默认值                                                     |
| :------------------------- | :----------------------- | :------------------------------------------------------------- |
| `FamlrConfigSchema`        | 根配置对象               | `terminalHost: 'herdr'`、`defaultDriver: 'claude'`             |
| `WebConfigSchema`          | Web 控制台绑定与安全开关 | `port: 3721`、`host: '127.0.0.1'`、`allowTerminalInput: false` |
| `LimitsConfigSchema`       | 并发与队列上限           | `maxConcurrentExecutors: 3`、`maxPendingPerThread: 20`         |
| `HeartbeatConfigSchema`    | 周期健康与目标检查       | `enabled: true`、`intervalMs: 1800000`（30 分钟）              |
| `AlertChannelConfigSchema` | 告警投递目标             | `channel: 'feishu'`、`silentHours: null`                       |
| `DriversInfraConfigSchema` | Driver CLI 与模型覆盖    | `executorDrivers: {}`                                          |
| `PluginEntrySchema`        | 外部插件注册项           | `path`、`enabled: true`、`options`                             |

### 环境变量覆盖（`src/config/loader.ts`）

`loadFamlrConfig()` 会先读取 `<famlrHome>/famlr.config.json`（若存在），再应用 `FAMLR_TERMINAL_HOST`、`FAMLR_DEFAULT_DRIVER`、`FAMLR_ALLOW_TERMINAL_INPUT` 等环境变量覆盖，最后通过 `FamlrConfigSchema` 完成严格校验。

---

## 插件系统（`src/plugins/`）

```text
src/plugins/
├── types.ts              # FamlrPlugin、FamlrPluginContext 与扩展点接口
├── registry.ts           # PluginRegistry（sources、promptContributions、webPanels）
├── builtin.ts            # 内置插件：feishu、cron、telemetry、platform-summary
├── loader.ts             # 从 famlr.config.json `plugins` 动态加载外部插件
└── index.ts              # 模块导出
```

### 内置插件（`src/plugins/builtin.ts`）

`createBuiltinPlugins()` 注册了四个内置插件：

1. `builtin:feishu` — 提供 `feishuSourceAdapter` 与默认飞书源记录。
2. `builtin:cron` — 提供默认 Cron 源记录。
3. `builtin:telemetry` — 提供默认 Telemetry 源记录。
4. `builtin:platform-summary` — 向 Web 控制中心（`section: 'control'`）注入 **Platform Runtime** 卡片面板（`platform-runtime`），展示 `Terminal Host`、`Default Driver`、`Heartbeat` 与 `Terminal Input` 状态。
