# MCP Tools & Web HTTP API Reference

Reference for the `famlr-mcp` structured bridge (`src/mcp/tools.ts`) and the Web Console HTTP/SSE API (`src/web/server.ts`).

---

## `famlr-mcp` Tools (`src/mcp/tools.ts`)

`famlr-mcp` exposes narrow, role-scoped tools over MCP (`main`, `executor`, `cli`):

| Tool                 | Roles                     | Purpose                                                                                                                    |
| :------------------- | :------------------------ | :------------------------------------------------------------------------------------------------------------------------- |
| `famlr_reply`        | `main`, `executor`, `cli` | Enqueue an outbound reply (`purpose`: `direct_reply`, `ack`, `attention`, `result`, `proactive`) to a channel/ticket       |
| `famlr_route`        | `main`                    | Record routing decision for a trigger (`outcome`, optional `attachTicketId`, `note`)                                       |
| `famlr_ack`          | `main`, `executor`        | Send a fast acknowledgement for a trigger                                                                                  |
| `famlr_report`       | `executor`                | Report worker state (`progress`, `waiting`, `attention`, `ready`, `blocked`, `failed`, `dropped`) + `summary` / `question` |
| `famlr_subscription` | `main`, `executor`, `cli` | Manage thread subscriptions (`unsubscribe`, `followForContext`, `markUnrelated`, `handback`)                               |
| `famlr_query`        | `main`, `executor`, `cli` | Query state (`tickets`, `triggers`, `decisions`, `threads`, `ticket`, `sources`, `policy`, `outbox`, `versions`)           |
| `famlr_configure`    | `main`, `cli`             | Update persisted `policy`, upsert a `source`, or `deleteSource`                                                            |
| `famlr_goal`         | `main`, `executor`, `cli` | Manage goals (`create`, `list`, `get`, `pause`, `resume`, `achieve`, `cancel`)                                             |

---

## Web Console HTTP & SSE Endpoints (`src/web/server.ts`)

All API routes live under `/api/` on the Web Console server (default `http://127.0.0.1:3721`):

| Method & Path                                                        | Handler Module     | Description                                                     |
| :------------------------------------------------------------------- | :----------------- | :-------------------------------------------------------------- |
| `GET /api/overview`                                                  | `api-control.ts`   | Daemon summary, counts, and runtime overview                    |
| `GET /api/tickets`, `/api/tickets/*`                                 | `api-tickets.ts`   | List tickets, inspect ticket detail, or trigger ticket actions  |
| `GET /api/chat/messages`, `POST /api/chat`                           | `api-chat.ts`      | Fetch local chat history and send a new chat prompt             |
| `GET /api/wiki`, `/api/wiki/file`                                    | `api-wiki-logs.ts` | Browse Personal Wiki tree and read/inspect Markdown files       |
| `GET /api/logs`                                                      | `api-wiki-logs.ts` | Query structured daemon/source logs                             |
| `GET /api/goals*`, `POST /api/goals*`                                | `api-control.ts`   | List and manage goals                                           |
| `GET /api/policy*`, `POST /api/policy*`, `POST /api/policy/rollback` | `api-control.ts`   | Inspect, update, or rollback admission policy                   |
| `GET /api/sources*`                                                  | `api-control.ts`   | Inspect and control registered event sources                    |
| `GET /api/plugins/panels`                                            | `server.ts`        | Fetch plugin-contributed Web Control Center panels              |
| `GET /api/herdr/panes`, `/api/herdr/*`                               | `api-herdr.ts`     | List terminal panes; input routes gated by `allowTerminalInput` |
| `GET /api/events`                                                    | `server.ts`        | Server-Sent Events (SSE) stream for live UI updates             |
