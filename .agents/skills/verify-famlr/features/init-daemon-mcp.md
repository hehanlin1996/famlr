# Init, Daemon, and MCP

Init, daemon, and MCP lets a user initialize an isolated `famlr` home directory, manage the background daemon over the Unix domain socket, inspect diagnostic traces/logs, and verify `famlr-mcp` exposes its tools over stdio JSON-RPC.

## Sub-features

- `init-home` creates `wiki/` (Git-backed), `state.db` (policy rev 1 + default sources), and runtime directories.
- `daemon-lifecycle` starts, reports status, restarts, and stops cleanly via `famlr.lock` and `famlr.sock`.
- `mcp-stdio` starts `famlr-mcp` over stdio JSON-RPC and exposes `famlr_route`, `famlr_reply`, `famlr_report`, and `famlr_configure`.
- `trace-and-logs` returns structured JSON trace records and recent daemon logs.

## How to get to it (user POV)

- Run `famlr --home "$FAMLR_HOME" init --owner-open-id ou_verify_owner`.
- Run `famlr --home "$FAMLR_HOME" daemon <start | status | restart | stop>`.
- Run `famlr --home "$FAMLR_HOME" trace --json` and `famlr --home "$FAMLR_HOME" logs --lines 50`.
- Run `famlr-mcp --home "$FAMLR_HOME"` over stdio JSON-RPC.

## Driving it with verify-famlr.sh

Preconditions:

- `pnpm build` succeeded and `dist/cli/main.js` + `dist/mcp/bin.js` exist.
- `verify-famlr.sh launch` and `verify-famlr.sh doctor --env "$VERIFY_ENV_FILE"` succeeded.

- **Run L1 smoke.** Execute `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-l1 --env "$VERIFY_ENV_FILE"`. Exit code is `0` and stdout prints `SMOKE_L1_OK`.
- **Verify daemon restart.** Inspect `$EVIDENCE_DIR/l1/daemon-status-after-restart.json`. It reports `"running": true` and a live PID.
- **Verify MCP handshake and tool list.** Inspect `$EVIDENCE_DIR/l1/mcp-tools.jsonl`. Both `"id":1` (`initialize`) and `"id":3` (`tools/list` containing `famlr_route`) are present.
- **Capture snapshot.** Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh capture-evidence --env "$VERIFY_ENV_FILE"`. `$EVIDENCE_DIR/snapshot/state-summary.json` confirms `policy_revisions >= 1` and `sources >= 3`.

## Gotchas

- `famlr-mcp` requires `--home "$FAMLR_HOME"` (or `FAMLR_HOME` exported) so it connects to the isolated `famlr.sock`.
- Do not skip `pnpm build` after editing `src/`; `VERIFY_BIN` symlinks directly to `dist/`.
