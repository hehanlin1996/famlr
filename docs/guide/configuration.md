# Configuration & Personal Wiki

`famlr` separates **static infrastructure configuration** (`famlr.config.json` + `FAMLR_*` env) from **runtime governance policy** (SQLite `policy` with revisions and rollback).

## Layer 1: Infrastructure (`famlr.config.json`)

Located at `$FAMLR_HOME/famlr.config.json` (seeded on `init` or first `start`):

```json
{
  "terminalHost": "herdr",
  "defaultDriver": "claude",
  "web": {
    "host": "127.0.0.1",
    "port": 4310,
    "allowTerminalInput": true
  },
  "limits": {
    "maxWorkers": 4,
    "workerTimeoutMs": 1800000,
    "pollIntervalMs": 5000,
    "logRetentionDays": 7
  },
  "heartbeat": {
    "enabled": true,
    "intervalMs": 1800000,
    "quietHours": { "start": "22:00", "end": "08:00" }
  },
  "drivers": {
    "dshProfile": "headless"
  },
  "plugins": []
}
```

Key environment variable overrides:

- `FAMLR_HOME`: workspace directory (default `~/.famlr`)
- `FAMLR_SOCKET`: Unix socket path (default `$FAMLR_HOME/famlr.sock`)
- `FAMLR_TERMINAL_HOST`: `herdr` or `tmux`
- `FAMLR_WEB_HOST` / `FAMLR_WEB_PORT`: Web Console bind address & port

## Layer 2: Runtime Policy (SQLite)

Managed via `famlr policy`, the Web Console Control tab, or `famlr_configure`:

- **`maxConcurrentExecutors`**: max parallel background worker slots
- **`defaultMainDriver` / `defaultMainModel`**: driver & model for `famlr-main` (recycling automatically on idle when changed)
- **`defaultExecutorDriver` / `executorDrivers`**: per-driver enablement, default model, and routing description
- **`acceptMode`**: `auto` | `observe` | `manual`
- **`evalTimeoutMs`**: candidate evaluation deadline
- **`sourceCrudApproval`**: `require_approval` | `auto`

Every policy update creates an immutable revision; roll back anytime with:

```bash
famlr policy history
famlr policy rollback <revision>
```

## Git-Backed Personal Wiki (`~/.famlr/wiki/`)

`famlr-main` runs inside `~/.famlr/wiki/` and persists long-term context as plain Markdown files committed to Git:

- `IDENTITY.md`: assistant persona & reply style
- `USER.md`: user preferences, repo aliases, quiet hours
- `MEMORY.md`: curated durable facts & conventions
- `memory/`: dated notes & episodic logs
- `wiki/`: project knowledge pages
- `goals/<slug>.md`: Goal anchor files managed via `famlr_goal`
