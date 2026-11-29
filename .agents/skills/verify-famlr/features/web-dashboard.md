# Web Dashboard

Web Dashboard (`famlr web`) runs a lightweight local HTTP + SSE server (`http://127.0.0.1:4310` by default) that fronts a running `famlr` daemon via `BusClient`, serves a bilingual (`zh-CN`/`en`) Claude-warm editorial UI, and exposes `/api/*` endpoints for Board, Inbox, Goals, Chat, Wiki, Control, and Logs.

## Sub-features

- `web-cli-and-assets`: `famlr --home "$FAMLR_HOME" web [start [--foreground] | stop | restart | status] [--host <addr>] [--port <port>]` (and `famlr start|restart|stop|status`) manages the HTTP/SSE dashboard, serves `/`, `/index.html`, `/assets/*`, and persists `zh-CN`/`en` language toggle in `localStorage['famlr.lang']`.
- `web-overview-and-sse`: `GET /api/overview` and `GET /api/events` (`text/event-stream`, immediate `event: overview` + `2500`ms refresh) aggregate daemon status, policy, policy versions, sources, tickets, goals, and `inboxCount`.
- `web-board-inbox-and-tickets`: Board (Kanban/List + Source/Goal filters), Master-Detail Inbox (`attention`/`blocked`/`failed` tickets & `paused` goals), and Ticket Detail (`GET /api/tickets/:id` with traces, best-effort `herdr` terminal snapshot, worktree `git diff`, plus `stop`/`retry`/`followup`).
- `web-goals-and-control`: Master-Detail Goals (`GET/POST /api/goals`, `POST /api/goals/:id/status` cascade) and Control plane (`GET/POST /api/policy`, `POST /api/policy/rollback`, `GET /api/sources`, `POST /api/sources/:id/toggle`).
- `web-chat-wiki-and-logs`: Chat (`POST /api/chat` on `local` thread `web-main`), Wiki (`GET /api/wiki`, `GET/PUT /api/wiki/file` with path-traversal/`.git` `400` rejection and Git commit), and Logs (`GET /api/logs?target=daemon|feishu|cron&lines=150`).

## How to get to it (user POV)

- Run `famlr --home "$FAMLR_HOME" web [start [--foreground] | stop | restart | status] [--host 127.0.0.1] [--port 4310]` against a running daemon and open `http://127.0.0.1:<port>/`.
- Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web --env "$VERIFY_ENV_FILE"`.
- Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web-browser --env "$VERIFY_ENV_FILE"`.
- Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web-mobile --env "$VERIFY_ENV_FILE"`.

## Driving it with verify-famlr.sh

Preconditions:

- `verify-famlr.sh launch` and `doctor` have succeeded.

- **Run Web Dashboard smoke.** Execute `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web --env "$VERIFY_ENV_FILE"`. Exit code is `0` and stdout prints `SMOKE_WEB_OK`.
- **Run Web Dashboard Browser E2E.** Execute `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web-browser --env "$VERIFY_ENV_FILE"`. Exit code is `0` and stdout prints `SMOKE_WEB_BROWSER_OK`.
- **Run Mobile Web Poteto-Mode E2E.** Execute `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web-mobile --env "$VERIFY_ENV_FILE"`. Exit code is `0` and stdout prints `SMOKE_WEB_MOBILE_OK`. Inspect `$EVIDENCE_DIR/web-mobile/mobile-*.png` and `mobile-ux-report.json`.
- **Inspect Web proof.** Check `$EVIDENCE_DIR/web/overview.json` (`daemonStatus.status === "ok"`), `$EVIDENCE_DIR/web/sse-head.txt` (`event: overview`), `$EVIDENCE_DIR/web/wiki-git-log.txt` (`wiki: update notes/smoke-web.md via famlr web`), and `$EVIDENCE_DIR/web-browser/*.png` (`board.png`, `ticket-modal.png`, `inbox.png`, `goals.png`, `chat.png`, `wiki.png`, `control.png`, `logs.png`).

## Gotchas

- `parseWebFlags` rejects `--port 0` (`1..65535` required); probe an ephemeral free port before launching `famlr web`.
- `POST /api/chat` waits `30000`ms for an outbox reply unless `"wait": false` is passed; always pass `"wait": false` in 0-token smoke tests.
- `famlr web` runs in the foreground (not managed by `famlr daemon`); export `FAMLR_HERDR_SESSION` when launching it against an isolated verification home so `herdr` terminal snapshots read the isolated session.
- `PUT /api/wiki/file` returns `committed: false` (HTTP `200`) if the written content is identical to `HEAD`.
