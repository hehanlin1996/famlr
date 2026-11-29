# MCP 工具与 Web HTTP API 参考

本页列出 `famlr-mcp` 结构化桥接工具（`src/mcp/tools.ts`）以及 Web 控制台 HTTP/SSE 接口（`src/web/server.ts`）。

---

## `famlr-mcp` 工具集（`src/mcp/tools.ts`）

`famlr-mcp` 按角色（`main`、`executor`、`cli`）暴露极窄的结构化工具：

| 工具名               | 可用角色                  | 用途                                                                                                                     |
| :------------------- | :------------------------ | :----------------------------------------------------------------------------------------------------------------------- |
| `famlr_reply`        | `main`、`executor`、`cli` | 向指定渠道或工单入队出站回复（`purpose`：`direct_reply`、`ack`、`attention`、`result`、`proactive`）                     |
| `famlr_route`        | `main`                    | 为触发器记录路由决策（`outcome`、可选 `attachTicketId`、`note`）                                                         |
| `famlr_ack`          | `main`、`executor`        | 为触发器发送快速确认回复                                                                                                 |
| `famlr_report`       | `executor`                | 上报 Worker 状态（`progress`、`waiting`、`attention`、`ready`、`blocked`、`failed`、`dropped`）及 `summary` / `question` |
| `famlr_subscription` | `main`、`executor`、`cli` | 管理会话线程订阅关系（`unsubscribe`、`followForContext`、`markUnrelated`、`handback`）                                   |
| `famlr_query`        | `main`、`executor`、`cli` | 查询运行状态（`tickets`、`triggers`、`decisions`、`threads`、`ticket`、`sources`、`policy`、`outbox`、`versions`）       |
| `famlr_configure`    | `main`、`cli`             | 更新持久化 `policy`、新增/更新 `source` 或执行 `deleteSource`                                                            |
| `famlr_goal`         | `main`、`executor`、`cli` | 管理长期目标（`create`、`list`、`get`、`pause`、`resume`、`achieve`、`cancel`）                                          |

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
| `GET /api/herdr/panes`、`/api/herdr/*`                               | `api-herdr.ts`     | 列出终端窗格；终端输入路由受 `allowTerminalInput` 开关保护 |
| `GET /api/events`                                                    | `server.ts`        | 实时 UI 更新的 Server-Sent Events（SSE）事件流             |
