# Daemon、Bus 与 MCP 模块

## `src/daemon/`

- **`daemon.ts`（`FamlrDaemon`）**：顶层运行时中枢，负责获取 `famlr.lock` 文件锁、加载持久化令牌（`auth-tokens.ts`）、执行崩溃恢复、向 `BusServer` 注入 `famlrHome` 与 `wikiDir`、串联 `SourceSupervisor` / `SessionManager`，并驱动 `runPass()` 与高精度 `nextEvalTimer`。
- **`notices.ts`**：将 `assignment.reported` 与 `goal.auto_paused` 领域事件翻译为 `famlr-main` 通知，并生成结构化的 `ReportReplyFallback` 兜底载荷。
- **`helpers.ts`**：锁管理、副作用队列注册、结构化日志与 `wiki/goals/<slug>.md` 锚点初始化。

## `src/bus/`

- **`server.ts`（`BusServer`）**：监听 `0600` Unix Socket 的本地 HTTP JSON 总线，严格校验 `admin` / `executor` 令牌角色与 `x-famlr-origin` 来源头，并将 `DomainError` 精确映射为 HTTP 状态码（`unknownTrigger`、`unknownTicket`、`unknownInput` → `404`；`noActiveCandidate` 等冲突 → `409`）。
- **`rpc-handlers.ts`、`rpc-candidate-handback.ts` 与 `rpc-dispatch.ts`**：强类型 RPC 分发器（`decideCandidate`、`route`、`reply`、`ack`、`report`、`handback`、`subscription`、支持 `compact` 摘要的 `query`、`configure`、`policyAction`、`goals`、`dispatch`、`wikiSave`、`fetchContext`、`hookEvent`、`daemonStatus`）。
- **`rpc-approvals.ts`**：服务端绑定的 `sourceCrudApproval` 待确认审批单（`approvalId` / `confirmApproval`）闭环与局部深合并 `patchSourceConfig`。
- **`wiki-save.ts` 与 `fetch-context.ts`**：单队列互斥防路径穿越的 `<wikiDir>` 原子写入提交器，以及自动包裹 `[Untrusted External Data]` 边界的只读 `lark-cli` 上下文拉取器。
- **`client.ts`（`BusClient`）**：类型安全客户端 SDK，携带 `x-famlr-origin` 来源标记，并在 `FAMLR_ROLE=executor` 时硬性阻断回退读取本地 `runtime/bus.token`。
- **`local-chat.ts`**：支撑本地 CLI 与 Web Chat 的对话历史存储。

## `src/mcp/`

- **`bin.ts` 与 `config.ts`**：`famlr-mcp` 可执行入口，解析 `--home`/`--socket`、角色与工单绑定环境变量，并标记 `clientOrigin: 'mcp'`。
- **`server.ts`（`McpServer`）**：支持换行分隔与 `Content-Length` 帧的 JSON-RPC 2.0 stdio 服务，确保 `stdout` 仅输出合法协议帧。
- **`schema-utilities.ts`、`schemas.ts` 与 `tools.ts`**：定义按角色严格正交隔离的 12 个 `famlr_*` 工具（`main`：9 个、`executor`：5 个、`cli`：12 个），修复 Draft-07 `toMcpInputSchema` 字面量空对象默认值保留与 `oneOf` 顶层 `type: "object"` 兼容，并对 `executor` 强制执行 `ticketId` 绑定校验。
