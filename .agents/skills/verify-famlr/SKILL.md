---
name: verify-famlr
description: "End-to-end verification skill for famlr (CLI, daemon, Unix socket bus, famlr-mcp, Herdr + real Agent drivers, and Feishu source). Use after code changes to prove real compiled-artifact behavior in an isolated FAMLR_HOME and FAMLR_HERDR_SESSION without touching ~/.famlr."
---

# Verify famlr

Scripted end-to-end verification for `famlr`. It compiles the real `dist/cli/main.js` and `dist/mcp/bin.js` artifacts, launches an isolated `famlr` daemon inside a disposable `FAMLR_HOME` and `FAMLR_HERDR_SESSION`, exercises the CLI, Unix socket bus, `famlr-mcp` stdio protocol, Herdr + real Agent drivers, and Feishu source daemon, and preserves proof artifacts outside `FAMLR_HOME` after teardown.

## Isolation & Safety Guard

A live production `~/.famlr` daemon and `herdr --session famlr` session may be running on this host.

- **ALWAYS** use a disposable `FAMLR_HOME=/tmp/famlr-verify-<runId>` and `FAMLR_HERDR_SESSION=famlr-verify-<runId>`.
- **NEVER** inspect, mutate, or stop `~/.famlr` or `herdr --session famlr`.
- **NEVER** kill processes by name (`pkill`, `killall`); `cleanup` stops only the daemon in `$FAMLR_HOME` and the `$FAMLR_HERDR_SESSION` Herdr session.
- `scripts/verify-famlr.sh` enforces `assert_isolated()` before every subcommand and aborts if `FAMLR_HOME` resolves to `$HOME/.famlr` or `FAMLR_HERDR_SESSION` is `famlr` or empty.

## Launch

Build the compiled artifacts first, then launch an isolated verification instance:

```bash
pnpm build
.agents/skills/verify-famlr/scripts/verify-famlr.sh launch
```

`launch` performs:
1. Creates disposable directories `/tmp/famlr-verify-<runId>` (`FAMLR_HOME`), `/tmp/famlr-verify-<runId>-bin` (`VERIFY_BIN` with executable symlinks `famlr` -> `dist/cli/main.js` and `famlr-mcp` -> `dist/mcp/bin.js`), and `/tmp/famlr-verify-evidence-<runId>` (`EVIDENCE_DIR`).
2. Writes `$FAMLR_HOME/verify.env` containing `FAMLR_HOME`, `FAMLR_HERDR_SESSION`, `VERIFY_BIN`, `EVIDENCE_DIR`, and `REPO_ROOT`.
3. Runs `famlr --home "$FAMLR_HOME" init --owner-open-id ou_verify_owner`.
4. Starts the background daemon with `FAMLR_HOME` and `FAMLR_HERDR_SESSION` exported and waits until `famlr daemon status` reports `"running": true`.

Pass `--env <path-to-verify.env>` (or export `VERIFY_ENV_FILE=<path-to-verify.env>`) to subsequent subcommands.

## Doctor

Run the read-only health check before driving any feature or whenever an instance looks unhealthy:

```bash
.agents/skills/verify-famlr/scripts/verify-famlr.sh doctor --env /tmp/famlr-verify-<runId>/verify.env
```

`doctor` verifies:
- `dist/cli/main.js` and `dist/mcp/bin.js` exist.
- `FAMLR_HOME` is not `~/.famlr` and `FAMLR_HERDR_SESSION` is not `famlr`.
- `which famlr` and `which famlr-mcp` resolve inside `$VERIFY_BIN`.
- `famlr daemon status` returns `"running": true` and the PID in `famlr.lock` is alive.
- `state.db` is readable and `wiki/` has its initial Git commit.

## Drive (3-Tier Verification Loop)

Read [`features/README.md`](./features/README.md) first, then follow the matching feature recipe.

- **L1 — Real compiled CLI + Bus + MCP + Lifecycle + Retention smoke (0 tokens, ~10s, mandatory every iteration):**
  ```bash
  .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-l1 --env /tmp/famlr-verify-<runId>/verify.env
  ```
  Exercises `famlr doctor --json`, `policy show/pause/(paused send trace)/resume/history/rollback 1`, `sources list/show/enable/disable/logs`, `goals list`, `trace --json`, `daemon restart` (including 7-day attachment retention pruning and `runtime/bus-auth.json` token persistence), `! -d workflows`, `0o600` `famlr.sock`/`runtime/bus.token`/`runtime/bus-auth.json`, `USER.md` `## Repositories` + `wiki/wiki/goals/.gitkeep`, `famlr-mcp --home` (9 `main` tools + `executor` 5-tool/ticket-pinning isolation), and `BusServer` `401`/`403` auth gates.

- **L2 — Real Herdr + Real Agent E2E (default `agy` + `gemini-4-hydrogen-medium`):**
  Configure the isolated policy to use `agy` (or override with `VERIFY_DRIVER` / `VERIFY_MODEL` for `codex`/`claude` spot checks):
  ```bash
  .agents/skills/verify-famlr/scripts/verify-famlr.sh configure-agy --env /tmp/famlr-verify-<runId>/verify.env
  ```
  Then drive the mapped journeys in [`features/`](./features/README.md):
  - [`init-daemon-mcp.md`](./features/init-daemon-mcp.md)
  - [`direct-chat-and-wiki.md`](./features/direct-chat-and-wiki.md)
  - [`ticket-worker-and-drivers.md`](./features/ticket-worker-and-drivers.md)
  - [`restart-recovery-and-policy-gates.md`](./features/restart-recovery-and-policy-gates.md)
  - [`sources-cron-and-feishu.md`](./features/sources-cron-and-feishu.md)
  - [`goals-and-proactive-tracking.md`](./features/goals-and-proactive-tracking.md)
  - [`web-dashboard.md`](./features/web-dashboard.md)

- **Web Dashboard Smoke (0 tokens):**
  ```bash
  .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web --env /tmp/famlr-verify-<runId>/verify.env
  ```
  Launches `famlr --home "$FAMLR_HOME" web` on a probed free localhost port and verifies static assets, `/api/overview`, SSE `/api/events`, `/api/goals`, `/api/policy` + rollback, `/api/sources` toggle, `/api/wiki/file` + Git commit + traversal `400` rejection, `/api/logs`, and paused `POST /api/chat` (`wait: false`).

- **Web Dashboard Browser E2E (Chrome + Playwright, 0 tokens):**
  ```bash
  .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web-browser --env /tmp/famlr-verify-<runId>/verify.env
  ```
  Seeds realistic `active` / `attention` tickets and a `paused` goal into `$FAMLR_HOME/state.db`, starts `famlr --home "$FAMLR_HOME" web start --host 127.0.0.1 --port <port>`, and drives headless Chrome/Chromium (`$CHROME_BIN` or auto-discovered `google-chrome` / `chromium` / macOS Chrome / Playwright Chromium) via Playwright (`scripts/verify-web-browser.py`) across `zh-CN`/`en` i18n persistence, all 8 views (`Board`, `Inbox`, `Goals` with filter pills & reload Wiki persistence, `Chat`, `Terminals` with Read-Only Lock toggle, theme switching & copy button, `Wiki` with file switching & reload persistence, `Control` with plugin panels & rollback, `Logs`), the 3-layer Ticket Modal (including Live Terminal navigation), and mobile drawer/overflow checks, failing on any `pageerror` or `console.error` (`SMOKE_WEB_BROWSER_OK`) and saving screenshots to `$EVIDENCE_DIR/web-browser/`.

- **Mobile Web Poteto-Mode E2E (375x812 touch Chrome + deterministic reply stub, 0 tokens):**
  ```bash
  .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web-mobile --env /tmp/famlr-verify-<runId>/verify.env
  ```
  Seeds adversarial protocol-laden tickets (`[FAMLR WORKER INPUTS]`, `oc_...`, `ticket_...`, `/data00/...`, long scopes), starts `famlr web start`, and drives headless Chrome/Chromium (`$CHROME_BIN` or auto-discovered system/Playwright Chromium) at `375x812` touch (`scripts/verify-web-mobile.py`). Verifies zero horizontal overflow across all 8 views + drawer + modal, Kanban `.card` height `<= 190px`, Inbox `.split-item` height `<= 160px`, zero leaked internal IDs/protocol strings, and real end-to-end mobile chat send -> SSE reply rendering + post-reload persistence via a deterministic Unix-socket BusServer reply stub (`SMOKE_WEB_MOBILE_OK`). Saves screenshots (`mobile-board.png`, `mobile-inbox.png`, `mobile-chat-reply.png`, `mobile-drawer.png`, `mobile-ticket-modal.png`) and `mobile-ux-report.json` to `$EVIDENCE_DIR/web-mobile/`; agents must inspect the screenshots before completing UI/messaging changes.

- **L3a — Automated Feishu Source (`mock lark-cli` driving real `famlr internal source-feishu`):**
  ```bash
  .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-l3a-feishu --env /tmp/famlr-verify-<runId>/verify.env
  ```
  Installs a temporary mock `lark-cli` shim in `$VERIFY_BIN`, enables `feishu` in the isolated `FAMLR_HOME`, confirms real `source-feishu` reaches `[feishu] ws.ready`, ingests text/image (`<20MB` pre-downloaded into `attachments/YYYY-MM-DD/<msgId>/`)/large-file (`>=20MB` `pendingDownload: true`) events into `state.db`, filters bot self-echo, and restores `feishu` to disabled.

- **v0.5 Goals & Probe Gate Smoke (0 tokens):**
  ```bash
  .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-v05-goals --env /tmp/famlr-verify-<runId>/verify.env
  ```
  Creates a `Goal` via `famlr-mcp` (`famlr_goal`), seeds `SILENT` and hitting `probeCommand` cron jobs, runs `famlr internal source-cron`, verifies 0-token suppression vs `[Probe output]` trigger, and tests `famlr goals close --cancel` cascade.

- **v0.6 Platform & Autonomy Smoke (0 tokens):**
  ```bash
  .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-v06 --env /tmp/famlr-verify-<runId>/verify.env
  ```
  Verifies `famlr.config.json`, seeded `telemetry` and `cron` (`proactive-heartbeat`) sources, `famlr internal source-telemetry`, tiered `sourceCrudApproval` enforcement via `famlr-mcp`, and Web endpoints `/api/plugins/panels` and `/api/hosts/sessions` (`SMOKE_V06_OK`).

- **Docker Full-Isolation Install Smoke (bare `ubuntu:24.04`):**
  ```bash
  .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-docker-install
  ```
  Builds a clean `ubuntu:24.04` container with zero pre-installed `node`, `pnpm`, `herdr`, or `git`, runs `scripts/install.sh --from-local /src --non-interactive`, and verifies `famlr doctor --json`, `init`, `daemon start/status/stop`, CLI commands, and `famlr-mcp` stdio JSON-RPC in a fresh login shell (`DOCKER_INSTALL_VERIFY_OK`).

- **L3b — Manual Real Feishu Bot (on-demand only):**
  Used only when changing real Feishu OpenAPI / `lark-cli` integration; see [`features/sources-cron-and-feishu.md`](./features/sources-cron-and-feishu.md).

## Evidence

Proof artifacts are written to `$EVIDENCE_DIR` (outside `$FAMLR_HOME` so `cleanup` never deletes them). Run `capture-evidence` before `cleanup`:

```bash
.agents/skills/verify-famlr/scripts/verify-famlr.sh capture-evidence --env /tmp/famlr-verify-<runId>/verify.env
```

Proof standards:
- Exercise the real compiled `famlr` / `famlr-mcp` entrypoints, never internal test-only setters.
- Capture both the command/action and resulting state (`stdout`, `stderr`, exit code, `state.db` snapshot via `node:sqlite`, `logs/daemon.log`, `famlr trace --json`, and for L2 `herdr --session "$FAMLR_HERDR_SESSION" agent list` + `git -C "$FAMLR_HOME/wiki" diff`).
- Mocks are permitted only at the external `lark-cli` boundary in L3a.

## Cleanup

Always run `cleanup` after verification (including after any failed attempt):

```bash
.agents/skills/verify-famlr/scripts/verify-famlr.sh cleanup --env /tmp/famlr-verify-<runId>/verify.env
```

`cleanup` stops the isolated daemon via `famlr --home "$FAMLR_HOME" daemon stop`, stops and deletes only `$FAMLR_HERDR_SESSION` if present in `herdr session list`, removes `$FAMLR_HOME` and `$VERIFY_BIN`, and prints `$EVIDENCE_DIR` confirming all proof files survived.

## Helpers

| Subcommand | Purpose |
| --- | --- |
| `launch` | Create isolated `FAMLR_HOME`, `VERIFY_BIN`, `EVIDENCE_DIR`, init & start daemon |
| `doctor --env <file>` | Read-only health & isolation check |
| `configure-agy --env <file>` | Insert new policy revision for `VERIFY_DRIVER` (default `agy`) + `VERIFY_MODEL` (default `gemini-4-hydrogen-medium`) |
| `smoke-l1 --env <file>` | Run 0-token L1 CLI, policy, sources, goals list, 7-day attachment pruning, and `famlr-mcp` stdio JSON-RPC suite |
| `smoke-web --env <file>` | Run 0-token HTTP/SSE API, wiki Git, policy rollback, source toggle, & paused chat smoke |
| `smoke-web-browser --env <file>` | Run Chrome + Playwright E2E across `zh-CN`/`en`, all 8 views, & Ticket Modal (`$EVIDENCE_DIR/web-browser/`) |
| `smoke-web-mobile --env <file>` | Run 375x812 touch Chrome E2E, card sanitization/height bounds, & async mobile chat SSE reply (`$EVIDENCE_DIR/web-mobile/`) |
| `smoke-l3a-feishu --env <file>` | Run automated `source-feishu` text, `<20MB`/`>=20MB` media, & self-echo filter smoke with mock `lark-cli` |
| `smoke-v05-goals --env <file>` | Run 0-token `famlr_goal` MCP create, `probeCommand` silent/hit gate, & `famlr goals close` cascade smoke |
| `smoke-v06 --env <file>` | Run 0-token `famlr.config.json`, `telemetry` & `proactive-heartbeat`, `sourceCrudApproval`, & `/api/plugins/panels` + `/api/hosts/sessions` smoke |
| `smoke-docker-install` | Run bare `ubuntu:24.04` Docker full-isolation install & login-shell verification (`scripts/verify-docker-install.sh --cleanup`) |
| `capture-evidence --env <file>` | Snapshot logs, trace, CLI views, and `state.db` summary to `$EVIDENCE_DIR/snapshot/` |
| `cleanup --env <file>` | Stop isolated daemon & Herdr session, delete scratch dirs, preserve `$EVIDENCE_DIR` |
