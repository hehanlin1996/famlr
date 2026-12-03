# Init, Daemon, and MCP

Init, daemon, and MCP lets a user initialize an isolated `famlr` home directory, manage the background daemon over the Unix domain socket, inspect diagnostic traces/logs, and verify `famlr-mcp` exposes role-scoped tools (`12` for `cli` default, `9` for `main`, `5` for `executor`) over stdio JSON-RPC.

## Sub-features

- `init-home` creates `wiki/` (Git-backed, including `USER.md` with `## Repositories` and `wiki/wiki/goals/.gitkeep`, with no obsolete `workflows/` dir), `famlr.config.json`, `state.db` (`policy` rev 1 + default `local`, `cron`, `telemetry`, `feishu` sources + `goals` table), and runtime directories (`logs/sources`, `runtime`, `sources`, `work`); `skillsDir` is resolved from the package's bundled `skills/` directory in prompt workspace paths.
- `env-doctor` checks core dependencies (`node >= 24`, `node:sqlite`, `git`, `herdr`, `famlr-mcp`) and reports optional drivers (`claude`, `codex`, `agy`, `traex`, `pi`, `dsh`), `lark-cli`, and workspace/daemon status via `famlr doctor [--json]`.
- `daemon-lifecycle` starts, reports status, restarts, stops cleanly via `famlr.lock`/`famlr.sock` (`0o600`), persists `admin`/`executor` Bus bearer tokens in `runtime/bus-auth.json` (`0o600`) across restarts (writing `admin` token to `runtime/bus.token` at `0o600`, `401`/`403` enforcement), and prunes `attachments/YYYY-MM-DD/` older than 7 days on startup.
- `mcp-stdio` starts `famlr-mcp` (via `--home`/`--socket`/`--role`/`--ticket-id` CLI flags or `FAMLR_HOME`/`FAMLR_SOCKET`/`FAMLR_ROLE`/`FAMLR_TICKET_ID` env vars) over stdio JSON-RPC; exposes 9 coordinator tools to `main` (`famlr_decide_candidate`, `famlr_dispatch_ticket`, `famlr_followup_ticket`, `famlr_reply`, `famlr_query`, `famlr_configure`, `famlr_goal`, `famlr_wiki_save`, `famlr_context`) and all 12 tools to `cli`, while `FAMLR_ROLE=executor` is restricted to 5 tools (`famlr_progress`, `famlr_complete`, `famlr_handback`, `famlr_wiki_save`, `famlr_context`) with `ticketId` pinned to `FAMLR_TICKET_ID`/`--ticket-id`.
- `trace-and-logs` returns structured JSON trace records and recent daemon logs.

## How to get to it (user POV)

- Run `famlr --home "$FAMLR_HOME" init --owner-open-id ou_verify_owner`.
- Run `famlr --home "$FAMLR_HOME" doctor [--json]`.
- Run `famlr --home "$FAMLR_HOME" daemon <start | status | restart | stop>`.
- Run `famlr --home "$FAMLR_HOME" <start | restart | stop | status>` (unified daemon + web lifecycle) and `famlr --home "$FAMLR_HOME" web <start | stop | restart | status>`.
- Run `famlr --home "$FAMLR_HOME" trace --json` and `famlr --home "$FAMLR_HOME" logs --lines 50`.
- Run `famlr-mcp --home "$FAMLR_HOME"` (or with `FAMLR_HOME="$FAMLR_HOME"`) over stdio JSON-RPC.

## Driving it with verify-famlr.sh

Preconditions:

- `pnpm build` succeeded and `dist/cli/main.js` + `dist/mcp/bin.js` exist.
- `verify-famlr.sh launch` and `verify-famlr.sh doctor --env "$VERIFY_ENV_FILE"` succeeded.

- **Run L1 smoke.** Execute `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-l1 --env "$VERIFY_ENV_FILE"`. Exit code is `0` and stdout prints `SMOKE_L1_OK`.
- **Verify daemon restart and attachment pruning.** Inspect `$EVIDENCE_DIR/l1/daemon-status-after-restart.json` (`"running": true` and live PID) and confirm `attachments/2000-01-01` was pruned while today's attachment remains.
- **Verify MCP handshake, role isolation, and Bus auth.** Inspect `$EVIDENCE_DIR/l1/mcp-tools.jsonl` (12 tools via `famlr-mcp --home "$FAMLR_HOME"` defaulting to role `cli`, and 9 tools when `--role main` / `FAMLR_ROLE=main` is passed). `smoke-l1` also verifies `famlr doctor --json`, `! -d "$FAMLR_HOME/workflows"`, `0o600` perms on `famlr.sock`/`runtime/bus.token`, `FAMLR_ROLE=executor` 5-tool isolation + `ticketId` pinning, and `401`/`403` Bus auth gates.
- **Verify bare-OS installer (Docker).** Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-docker-install` to confirm `scripts/install.sh` bootstraps Node 24, `pnpm`, `herdr`, and `famlr` shims on a clean `ubuntu:24.04` image (`DOCKER_INSTALL_VERIFY_OK`).
- **Capture snapshot.** Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh capture-evidence --env "$VERIFY_ENV_FILE"`. `$EVIDENCE_DIR/snapshot/state-summary.json` confirms `versions >= 1`, `sources >= 4` (`local`, `cron`, `telemetry`, `feishu`), and `goals >= 0`.

## Gotchas

- `famlr-mcp` parses `--home`, `--socket`, `--role`, and `--ticket-id` CLI flags (taking precedence over `FAMLR_HOME`, `FAMLR_SOCKET`, `FAMLR_ROLE`, and `FAMLR_TICKET_ID`) and resolves bearer auth from `FAMLR_BUS_TOKEN`, `<famlrHome>/runtime/bus.token`, `<socketDir>/runtime/bus.token`, or `<socketPath>.token` (the sidecar written when `<famlrHome>/famlr.sock` exceeds 100 bytes and hashes to a shorter socket path) — except when `FAMLR_ROLE=executor`, where `BusClient` explicitly skips `bus.token` file fallback and requires `FAMLR_BUS_TOKEN`.
- Do not skip `pnpm build` after editing `src/`; `VERIFY_BIN` symlinks directly to `dist/`.
