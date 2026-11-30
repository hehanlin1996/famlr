# Operations & Troubleshooting

## Crash & Restart Recovery

- All tickets, triggers, evals, outbox rows, and effects live in `~/.famlr/state.db` (SQLite WAL).
- Restarting `famlr` (`famlr restart` or `famlr daemon restart`) **does not kill** live `Herdr` or `tmux` panes.
- On startup, `FamlrDaemon` runs `runCrashRecoverySweep()` and `reconcileInterruptedAssignments()` to recover expired evals and resume any interrupted worker whose pane vanished (`--resume <sessionId>`).
- Bus auth tokens (`runtime/bus-auth.json`) persist across daemon restarts so surviving panes remain authenticated.

## Inspecting Logs & Traces

```bash
# Service status (daemon + web)
famlr status --json

# Trace a specific trigger, eval, or ticket
famlr trace <id> --json

# Stream daemon or source logs
famlr logs daemon -f
famlr logs web --lines 100
famlr sources logs feishu -f

# Attach live to famlr-main or a worker pane
famlr attach main
famlr attach <ticket-id>
```

## Common Issues

### `famlr doctor` reports missing `herdr` or `famlr-mcp`

Ensure `~/.local/bin` is on your `PATH` (or run `./scripts/install.sh`). When running from source, `famlr` also resolves sibling `dist/mcp/bin.js`.

### Worker pane is waiting on an interactive prompt

Run `famlr attach <ticket-id>` (or open **Terminals** in the Web Console and unlock Read-Only Lock) to inspect and respond directly.

### Feishu source stops receiving messages

Check `famlr sources logs feishu --lines 50` and verify `lark-cli --profile <profile> event status`.

## Remote Web Console Access & Trust Boundary

By default, `famlr web` binds strictly to `127.0.0.1:4310`. Because the Web server connects to the local Bus with owner privileges, binding to any non-loopback address (`0.0.0.0`, `::`, or a LAN/Tailscale IP) **refuses to start** unless an explicit HTTP gateway token is configured via one of:

- `web.authToken` in `~/.famlr/config.json`
- `--auth-token <token>` on `famlr web start` / `famlr up`
- `FAMLR_WEB_TOKEN=<token>` environment variable

When `authToken` is configured (recommended whenever exposing Famlr behind a reverse proxy even on `127.0.0.1`), every `/api/*` route defaults to `owner` authentication (`Authorization: Bearer <token>`, `X-Famlr-Token: <token>`, or an `HttpOnly; SameSite=Strict` session cookie bootstrapped once via `/?token=<token>`).

## Delivery & Crash-Recovery Guarantees

Famlr provides **at-least-once** orchestration with explicit deduplication boundaries rather than claiming distributed exactly-once execution:

- **Daemon Lifecycle (`DaemonResourceStack`)**: Startup transitions through `idle -> starting -> recovering -> running -> stopping -> stopped | failed`. Resources register LIFO cleanup callbacks upon acquisition so partial startup failures release lockfiles, tokens, sockets, and child processes deterministically. Retryable pass errors are logged and isolated to the current pass; fatal storage corruption (`SQLITE_CORRUPT` / `SQLITE_NOTADB`) triggers graceful daemon shutdown.
- **Effects Queue (`effects`)**: `recoverInflight()` resets `running` effects back to `pending` on restart. If the process crashes after dispatching an agent prompt to `Herdr`/`tmux` before marking `effects` done, `SessionManager` checks live pane state (`working` / `starting` or `assignment.startedAt`) and reconciles local bookkeeping instead of re-submitting a duplicate prompt.
- **Durable Outbox (`outbox`)**: `enqueue()` deduplicates on `idempotencyKey` (`INSERT OR IGNORE`). `recoverInflight()` resets `sending` rows back to `pending`. If the process crashes after an external source (e.g. Feishu) accepted the HTTP call but before `outbox.settle('sent')`, the row will be retried once on restart with the same `idempotencyKey` (`uuid`) so downstream adapters that honor idempotency keys deduplicate it; adapters without server-side idempotency may see one duplicate delivery in that crash window.
