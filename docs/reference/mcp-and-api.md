# MCP Tools & Web HTTP API Reference

Reference for the `famlr-mcp` structured bridge (`src/mcp/tools.ts`) and the Web Console HTTP/SSE API (`src/web/server.ts`).

---

## `famlr-mcp` Tools (`src/mcp/tools.ts`)

`famlr-mcp` exposes 12 orthogonal, role-isolated tools over MCP (`main`: 9, `executor`: 5, `cli`: 12), governed by `MCP_TOOL_ACCESS_MATRIX` in `src/shared/permissions.ts`:

| Tool                     | Roles                     | Purpose                                                                                                                                                       |
| :----------------------- | :------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `famlr_decide_candidate` | `main`, `cli`             | Decide an active `[FAMLR CANDIDATE]` evaluation (`evalId`, `triggerId`, `decision`: `direct_reply` / `accept` / `attach` / `ignore` / `stop` / `unavailable`) |
| `famlr_dispatch_ticket`  | `main`, `cli`             | Autonomously create a standalone or child Ticket (`title`, `scope`, optional `parentTicketId`, `goalId`, `repo`, `deliveryMode`, `silentWhenReady`)           |
| `famlr_followup_ticket`  | `main`, `cli`             | Send follow-up instructions to an open or `ready` Ticket (`ticketId`, `text`, optional `driver`, `model`)                                                     |
| `famlr_reply`            | `main`, `cli`             | Enqueue an outbound message (`purpose`: `attention` / `result` / `proactive`, optional `attachments`, `card`, `idempotencyKey`)                               |
| `famlr_query`            | `main`, `cli`             | Query daemon state (`ticket`, `tickets` with default `compact: true`, `triggers`, `decisions`, `threads`, `sources`, `policy`, `outbox`, `versions`, `trace`) |
| `famlr_configure`        | `main`, `cli`             | Execute `patchPolicy`, `upsertSource`, `patchSourceConfig`, `deleteSource`, `unsubscribeThread`, or `confirmApproval`                                         |
| `famlr_goal`             | `main`, `cli`             | Manage long-running goals (`create`, `list`, `get`, `pause`, `resume`, `achieve`, `cancel`) with atomic cascade                                               |
| `famlr_complete`         | `executor`, `cli`         | Complete the worker turn (`outcome`: `ready` / `attention` / `blocked` / `failed` / `dropped`, optional `attachments`, `card`, `requestTicket`)               |
| `famlr_progress`         | `executor`, `cli`         | Report a mid-turn `milestone` (`notifyUser?`) or schedule a timed `sleep` wakeup (`wakeInSec` `1..604800`)                                                    |
| `famlr_handback`         | `executor`, `cli`         | Return an out-of-scope `inputId` from `[FAMLR WORKER INPUTS]` back to `famlr-main` (`handback_to_main` or `ignore_unrelated`)                                 |
| `famlr_context`          | `main`, `executor`, `cli` | Fetch read-only upstream `messages`, `thread`, `chatHistory`, or `downloadAttachment` wrapped in `[Untrusted External Data]` tags                             |
| `famlr_wiki_save`        | `main`, `executor`, `cli` | Atomically write and git-commit a Markdown note under `wikiDir` (`projects`, `people`, `topics`, `goals`, `memory`)                                           |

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
| `GET /api/hosts/panes`, `/api/hosts/*`                               | `api-herdr.ts`     | List terminal panes; input routes gated by `allowTerminalInput` |
| `GET /api/events`                                                    | `server.ts`        | Server-Sent Events (SSE) stream for live UI updates             |
