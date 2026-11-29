# Daemon、Bus 与 MCP 模块

## `src/daemon/`

- **`daemon.ts`（`FamlrDaemon`）**：顶层运行时中枢，负责获取 `famlr.lock` 文件锁、加载持久化令牌（`auth-tokens.ts`）、执行崩溃恢复、串联 `BusServer` / `SourceSupervisor` / `SessionManager`，并驱动 `runPass()` 与高精度 `nextEvalTimer`。
- **`notices.ts`**：将 `assignment.reported` 与 `goal.auto_paused` 领域事件翻译为 `famlr-main` 通知，并生成结构化的 `ReportReplyFallback` 兜底载荷。
- **`helpers.ts`**：锁管理、副作用队列注册、结构化日志与 `wiki/goals/<slug>.md` 锚点初始化。

## `src/bus/`

- **`server.ts`（`BusServer`）**：监听 `0600` Unix Socket 的本地 HTTP JSON 总线，严格校验 `admin` 与 `executor` 令牌角色；提供 `/v1/triggers`、`/v1/sources/:id/cursor`、`/v1/outbox/*` 与 `/v1/rpc`。
- **`rpc-handlers.ts`**：强类型 RPC 分发器（`route`、`reply`、`ack`、`report`、`subscription`、`query`、`configure`、`policyAction`、`goals`、`hookEvent`、`daemonStatus`）。
- **`client.ts`（`BusClient`）**：类型安全的客户端 SDK，支持显式令牌、环境变量与 `runtime/bus.token` 自动读取（`famlr web` 使用 `{ ignoreEnvToken: true }` 隔离）。
- **`local-chat.ts`**：支撑本地 CLI 与 Web Chat 的对话历史存储。

## `src/mcp/`

- **`bin.ts` 与 `config.ts`**：`famlr-mcp` 可执行入口，解析 `--home`/`--socket`、角色与工单绑定环境变量。
- **`server.ts`（`McpServer`）**：极简换行分隔 JSON-RPC 2.0 stdio 服务，确保 `stdout` 仅输出合法协议帧。
- **`tools.ts`**：注册 8 个 `famlr_*` 工具，执行 Zod 参数校验、角色裁剪与 `ticketId` 绑定校验。
