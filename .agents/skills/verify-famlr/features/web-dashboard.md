# Web Dashboard

Web Dashboard (`famlr web`) runs a lightweight local HTTP + SSE server (`http://127.0.0.1:4310` by default) that fronts a running `famlr` daemon via `BusClient`, serves a bilingual (`zh-CN`/`en`) Claude-warm editorial UI, and exposes `/api/*` endpoints for Board, Inbox, Goals, Chat, Terminals, Wiki, Control, and Logs.

## Sub-features

- `web-cli-and-assets`: `famlr --home "$FAMLR_HOME" web [start [--foreground] | stop | restart | status] [--host <addr>] [--port <port>] [--auth-token <token>]` (and unified `famlr start|restart|stop|status`) manages the HTTP/SSE dashboard (`web.lock`), serves `/`, `/index.html`, `/assets/*`, enforces non-loopback auth tokens (`--auth-token`, `FAMLR_WEB_TOKEN`, or `config.web.authToken`; `famlr_web_token` HttpOnly cookie / `sessionStorage['famlr.webToken']`), rejects cross-site `Origin`/`Sec-Fetch-Site` or unauthenticated non-loopback `Host` (`403`) and form/non-JSON bodies (`415`), validates JSON responses against `WEB_ROUTES` Zod contracts, and persists `zh-CN`/`en` language toggle in `localStorage['famlr.lang']`.
- `web-overview-and-sse`: `GET /api/overview` and `GET /api/events` (`text/event-stream`, immediate `event: overview` + `event: chat`, `2500`ms overview refresh + `500`ms chat drain) aggregate daemon status, policy, policy versions, sources, tickets, goals, and `inboxCount`.
- `web-board-inbox-and-tickets`: Board (Kanban/List + Source/Goal filters, sanitized/line-clamped cards), Master-Detail Inbox (`attention`/`blocked`/`failed` or `waiting` for person tickets & `paused` goals), and Ticket Detail (`GET /api/tickets/:id` with traces, best-effort host terminal snapshot, worktree `git diff`, "Live Terminal" jump, plus `stop`/`retry`/`followup`).
- `web-goals-and-control`: Master-Detail Goals (`GET/POST /api/goals`, `POST /api/goals/:id/status` cascade) and Control plane (`GET/POST /api/policy` including `defaultMainDriver` `#ctrl-main-driver`, `defaultExecutorDriver`, `maxWorkers`, and `acceptMode`, `POST /api/policy/rollback`, `GET /api/sources`, `POST /api/sources/:id/toggle`, `GET /api/plugins/panels`).
- `web-chat-terminals-wiki-and-logs`: Chat (`GET /api/chat/messages`, `POST /api/chat` on `local` thread `web-main` with `bindThread: false`, multiline `Shift+Enter`/`Cmd|Ctrl+Enter` input, `StreamingMarkdown` + `tkt_*` cards), Host Sessions (`GET /api/hosts/sessions`, `GET /api/hosts/sessions/:id/stream` SSE `snapshot`+`delta` stream across `herdr`/`tmux` with zero `Herdr` brand coupling in UI titles, starts read-only locked by default with `config.web.allowTerminalInput === false` hiding `#terminal-lock-toggle` and returning `403` on `POST /api/hosts/sessions/:id/input`, terminal themes in `localStorage['famlr.terminalTheme']`, and Copy Output), Wiki (`GET /api/wiki`, `GET/PUT /api/wiki/file` with path-traversal/`.git` `400` rejection and Git commit), and Logs (`GET /api/logs?target=daemon|feishu|cron&lines=150`).

## How to get to it (user POV)

- Run `famlr --home "$FAMLR_HOME" web [start [--foreground] | stop | restart | status] [--host 127.0.0.1] [--port 4310] [--auth-token <token>]` against a running daemon and open `http://127.0.0.1:<port>/`.
- Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web --env "$VERIFY_ENV_FILE"`.
- Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web-browser --env "$VERIFY_ENV_FILE"`.
- Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web-mobile --env "$VERIFY_ENV_FILE"`.

## Driving it with verify-famlr.sh

Preconditions:

- `verify-famlr.sh launch` and `doctor` have succeeded.

- **Run Web Dashboard smoke.** Execute `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web --env "$VERIFY_ENV_FILE"`. Exit code is `0` and stdout prints `SMOKE_WEB_OK`.
- **Run Web Dashboard Browser E2E.** Execute `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web-browser --env "$VERIFY_ENV_FILE"`. Exit code is `0` and stdout prints `SMOKE_WEB_BROWSER_OK`.
- **Run Mobile Web Poteto-Mode E2E.** Execute `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web-mobile --env "$VERIFY_ENV_FILE"`. Exit code is `0` and stdout prints `SMOKE_WEB_MOBILE_OK`. Inspect `$EVIDENCE_DIR/web-mobile/mobile-*.png` and `mobile-ux-report.json`.
- **Inspect Web proof.** Check `$EVIDENCE_DIR/web/overview.json` (`daemonStatus.status === "ok"`), `$EVIDENCE_DIR/web/sse-head.txt` (`event: overview`), `$EVIDENCE_DIR/web/wiki-git-log.txt` (`wiki: update notes/smoke-web.md via famlr web`), `$EVIDENCE_DIR/web-browser/*.png` (`board.png`, `ticket-modal.png`, `inbox.png`, `goals.png`, `chat.png`, `terminals.png`, `wiki.png`, `control.png`, `logs.png`, `mobile-drawer.png`, `mobile-board.png`, `mobile-terminals.png`), and `$EVIDENCE_DIR/web-mobile/mobile-*.png`.

## Gotchas

- `parsePortNumber` accepts `0..65535` (`--port 0` binds an ephemeral OS port); probe an explicit free port before launching `famlr web start` if you need a deterministic URL in CLI logs.
- `POST /api/chat` waits `30000`ms for an outbox reply unless `"wait": false` is passed; always pass `"wait": false` in 0-token smoke tests.
- `famlr web start` (or unified `famlr start`) runs in the background via `web.lock`, while bare `famlr web` / `famlr web start --foreground` runs in the foreground; export `FAMLR_HERDR_SESSION` when launching against an isolated verification home so `herdr` terminal snapshots/streams read the isolated session.
- `PUT /api/wiki/file` returns `committed: false` (HTTP `200`) if the written content is identical to `HEAD`.
