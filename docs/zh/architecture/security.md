# 安全与权限边界

`famlr` 在宿主机上运行具备代码执行能力的 Agent，因此在**主协调器（`admin`）**与**后台执行器（`executor`）**之间建立了多层硬隔离。

## 1. Unix Socket 与持久化 Bearer Token

- `BusServer` 监听的 `$FAMLR_HOME/famlr.sock` 强制权限为 `0600`（仅当前系统用户可读写）。
- 启动时 `FamlrDaemon` 从 `$FAMLR_HOME/runtime/bus-auth.json`（`0600`）加载或生成一对独立的随机令牌（`admin` 与 `executor`），并将 `admin` 令牌写入 `runtime/bus.token`（`0600`）供 CLI、Web 与 Source 使用。
- `bus-auth.json` 跨重启持久化，保证 `Herdr` 中存活的旧终端在 `famlr daemon restart` 后仍持有有效令牌；停止 daemon 时会自动删除 `bus.token`。

```mermaid
flowchart LR
  Main["famlr-main / CLI / Web"] -->|"admin token"| Bus["BusServer (0600)"]
  Wrk["worker-<ticketId>"] -->|"executor token"| Bus
  Bus -->|"完整权限"| All["route, reply, configure, goals, query"]
  Bus -->|"最小受限权限"| ExecOnly["report, ack, hookEvent, subscription（禁止 unsubscribe）"]
```

## 2. MCP 最小权限与工单强绑定

- `famlr-main` 以 `FAMLR_ROLE=main` 运行，拥有全部 8 个 MCP 工具。
- `worker-<ticketId>` 以 `FAMLR_ROLE=executor` 与 `FAMLR_TICKET_ID=<ticketId>` 运行：
  - 仅暴露 **4 个工具**：`famlr_ack`、`famlr_report`、`famlr_subscription`、`famlr_query`。
  - **工单强绑定（Ticket Pinning）**：调用 `famlr_ack`、`famlr_report`、`famlr_subscription` 时若传入不匹配的 `ticketId` 直接报错拦截。
  - `executor` 禁止调用 `famlr_subscription({ action: 'unsubscribe' })`。
  - 即使绕过 MCP 直接请求 Unix Socket，`BusServer` 也会对 `executor` 令牌返回 `403 Forbidden`（拦截 `route`、`configure`、`goals`、`daemonStatus` 等管理接口）。

## 3. 环境变量隔离与敏感操作门禁

- 后台拉起 `famlr daemon` 或 `famlr web` 时通过 `stripAgentEnvironment()` 剥离 `FAMLR_BUS_TOKEN`、`FAMLR_ROLE`、`FAMLR_TICKET_ID`，防止 Worker 环境污染长驻服务。
- `startWebServer()` 使用 `{ ignoreEnvToken: true }` 强制从 `runtime/bus.token` 读取管理员令牌。
- 新增或删除触发源默认受 `policy.sourceCrudApproval: "require_approval"` 门禁保护。
