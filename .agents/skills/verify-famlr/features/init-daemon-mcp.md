# Init, Daemon, and MCP

Init, daemon, and MCP lets a user initialize an isolated `famlr` home directory, manage the background daemon over the Unix domain socket, inspect diagnostic traces/logs, and verify `famlr-mcp` exposes all 8 tools over stdio JSON-RPC.

## Sub-features

- `init-home` creates `wiki/` (Git-backed, including `USER.md` with `## Repositories` and `wiki/wiki/goals/.gitkeep`), `state.db` (`policy` rev 1 + default `sources` + `goals` table), and runtime directories.
- `daemon-lifecycle` starts, reports status, restarts, stops cleanly via `famlr.lock`/`famlr.sock`, and prunes `attachments/YYYY-MM-DD/` older than 7 days on startup.
- `mcp-stdio` starts `famlr-mcp` (configured via `FAMLR_HOME` / `FAMLR_SOCKET` env vars) over stdio JSON-RPC and exposes `famlr_route`, `famlr_reply`, `famlr_report`, `famlr_ack`, `famlr_subscription`, `famlr_query`, `famlr_configure`, and `famlr_goal`.
- `trace-and-logs` returns structured JSON trace records and recent daemon logs.

## How to get to it (user POV)

- Run `famlr --home "$FAMLR_HOME" init --owner-open-id ou_verify_owner`.
- Run `famlr --home "$FAMLR_HOME" daemon <start | status | restart | stop>`.
- Run `famlr --home "$FAMLR_HOME" trace --json` and `famlr --home "$FAMLR_HOME" logs --lines 50`.
- Run `FAMLR_HOME="$FAMLR_HOME" famlr-mcp` over stdio JSON-RPC.

## Driving it with verify-famlr.sh

Preconditions:

- `pnpm build` succeeded and `dist/cli/main.js` + `dist/mcp/bin.js` exist.
- `verify-famlr.sh launch` and `verify-famlr.sh doctor --env "$VERIFY_ENV_FILE"` succeeded.

- **Run L1 smoke.** Execute `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-l1 --env "$VERIFY_ENV_FILE"`. Exit code is `0` and stdout prints `SMOKE_L1_OK`.
- **Verify daemon restart and attachment pruning.** Inspect `$EVIDENCE_DIR/l1/daemon-status-after-restart.json` (`"running": true` and live PID) and confirm `attachments/2000-01-01` was pruned while today's attachment remains.
- **Verify MCP handshake and tool list.** Inspect `$EVIDENCE_DIR/l1/mcp-tools.jsonl`. Both `"id":1` (`initialize`) and `"id":3` (`tools/list` containing `famlr_route` and `famlr_goal`) are present.
- **Verify bare-OS installer (Docker).** Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-docker-install` to confirm `scripts/install.sh` bootstraps Node 24, `pnpm`, `herdr`, and `famlr` shims on a clean `ubuntu:24.04` image (`DOCKER_INSTALL_VERIFY_OK`).
- **Capture snapshot.** Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh capture-evidence --env "$VERIFY_ENV_FILE"`. `$EVIDENCE_DIR/snapshot/state-summary.json` confirms `versions >= 1`, `sources >= 3`, and `goals >= 0`.

## Gotchas

- `famlr-mcp` reads `FAMLR_HOME` and `FAMLR_SOCKET` from environment variables and ignores `--home` CLI flags.
- Do not skip `pnpm build` after editing `src/`; `VERIFY_BIN` symlinks directly to `dist/`.
