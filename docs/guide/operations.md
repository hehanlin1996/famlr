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
