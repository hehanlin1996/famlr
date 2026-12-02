# MCP 工具与 Web HTTP API 参考

本页列出 `famlr-mcp` 结构化桥接工具（`src/mcp/tools.ts`）以及 Web 控制台 HTTP/SSE 接口（`src/web/server.ts`）。

---

## `famlr-mcp` 工具集（`src/mcp/tools.ts`）

`famlr-mcp` 按角色严格隔离暴露 12 个正交工具（`main`：9 个、`executor`：5 个、`cli`：12 个），由 `src/shared/permissions.ts` 中的 `MCP_TOOL_ACCESS_MATRIX` 统一裁决：

| 工具名                   | 可用角色                  | 用途                                                                                                                                                        |
| :----------------------- | :------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `famlr_decide_candidate` | `main`、`cli`             | 裁决活跃的 `[FAMLR CANDIDATE]` 评估批次（必填 `evalId`、`triggerId`、`decision`：`direct_reply` / `accept` / `attach` / `ignore` / `stop` / `unavailable`） |
| `famlr_dispatch_ticket`  | `main`、`cli`             | 无需外部触发器自主创建独立或子工单（必填 `title`、`scope`，可选 `parentTicketId`、`goalId`、`repo`、`deliveryMode`、`silentWhenReady`）                     |
| `famlr_followup_ticket`  | `main`、`cli`             | 向进行中或 `ready` 工单发送续接指令（必填 `ticketId`、`text`，可选 `driver`、`model`）                                                                      |
| `famlr_reply`            | `main`、`cli`             | 向指定渠道或工单入队出站回复（`purpose`：`attention` / `result` / `proactive`，支持 `attachments`、`card`、`idempotencyKey`）                               |
| `famlr_query`            | `main`、`cli`             | 查询状态（`ticket`、默认 `compact: true` 的 `tickets`、`triggers`、`decisions`、`threads`、`sources`、`policy`、`outbox`、`versions`、`trace`）             |
| `famlr_configure`        | `main`、`cli`             | 执行 `patchPolicy`、`upsertSource`、`patchSourceConfig`、`deleteSource`、`unsubscribeThread` 或 `confirmApproval`                                           |
| `famlr_goal`             | `main`、`cli`             | 管理长期目标（`create`、`list`、`get`、`pause`、`resume`、`achieve`、`cancel`），带原子级联停用                                                             |
| `famlr_complete`         | `executor`、`cli`         | 终结当前 Worker 回合（`outcome`：`ready` / `attention` / `blocked` / `failed` / `dropped`，支持 `attachments`、`card`、`requestTicket`）                    |
| `famlr_progress`         | `executor`、`cli`         | 上报阶段里程碑（`milestone`）或预约定时休眠唤醒（`sleep`，必填 `wakeInSec` `1..604800`）                                                                    |
| `famlr_handback`         | `executor`、`cli`         | 将 `[FAMLR WORKER INPUTS]` 中超出范围的 `inputId` 退回 `famlr-main` 或标记线程无关（`handback_to_main` / `ignore_unrelated`）                               |
| `famlr_context`          | `main`、`executor`、`cli` | 按需只读拉取 `messages`、`thread`、`chatHistory` 或下载附件 `downloadAttachment`，返回值自动包裹 `[Untrusted External Data]`                                |
| `famlr_wiki_save`        | `main`、`executor`、`cli` | 在守护进程单队列互斥锁下安全写入并提交 `wikiDir` 笔记（`projects`、`people`、`topics`、`goals`、`memory`）                                                  |

---

## Web 控制台 HTTP 与 SSE 接口（`src/web/server.ts`）

所有接口均挂载在 Web 控制台服务的 `/api/` 下（默认 `http://127.0.0.1:3721`）：

| 方法与路径                                                           | 处理模块           | 说明                                                       |
| :------------------------------------------------------------------- | :----------------- | :--------------------------------------------------------- |
| `GET /api/overview`                                                  | `api-control.ts`   | 守护进程摘要、计数与运行概览                               |
| `GET /api/tickets`、`/api/tickets/*`                                 | `api-tickets.ts`   | 查询工单列表、工单详情或触发工单操作                       |
| `GET /api/chat/messages`、`POST /api/chat`                           | `api-chat.ts`      | 获取本地对话历史与发送新消息                               |
| `GET /api/wiki`、`/api/wiki/file`                                    | `api-wiki-logs.ts` | 浏览 Personal Wiki 目录并读取 Markdown 文件                |
| `GET /api/logs`                                                      | `api-wiki-logs.ts` | 查询结构化守护进程与事件源日志                             |
| `GET /api/goals*`、`POST /api/goals*`                                | `api-control.ts`   | 查询与管理长期目标                                         |
| `GET /api/policy*`、`POST /api/policy*`、`POST /api/policy/rollback` | `api-control.ts`   | 查看、更新或回滚入站准入策略                               |
| `GET /api/sources*`                                                  | `api-control.ts`   | 查看并控制已注册事件源                                     |
| `GET /api/plugins/panels`                                            | `server.ts`        | 获取插件注入的 Web 控制中心面板数据                        |
| `GET /api/hosts/panes`、`/api/hosts/*`                               | `api-herdr.ts`     | 列出终端窗格；终端输入路由受 `allowTerminalInput` 开关保护 |
| `GET /api/events`                                                    | `server.ts`        | 实时 UI 更新的 Server-Sent Events（SSE）事件流             |
