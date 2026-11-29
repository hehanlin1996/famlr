# CLI & Environment Reference

Complete reference for `famlr` CLI commands and `FAMLR_*` environment variables.

---

## CLI Commands (`src/cli/`)

| Command                 | Description                                                                            |
| :---------------------- | :------------------------------------------------------------------------------------- |
| `famlr init`            | Initialize `<FAMLR_HOME>` (`state.db`, Personal Wiki templates, `famlr.config.json`)   |
| `famlr start`           | Start the `famlr` daemon, `SourceSupervisor`, and `famlr-main` terminal session        |
| `famlr stop`            | Gracefully stop the running daemon                                                     |
| `famlr restart`         | Restart the daemon without losing active `Herdr` agent panes                           |
| `famlr status`          | Print daemon status, active tickets, and source health                                 |
| `famlr ask <prompt>`    | Send a prompt/question through the `local` source and stream/wait for reply            |
| `famlr web`             | Launch or attach to the Web Console HTTP/SSE server (default `127.0.0.1:3721`)         |
| `famlr attach [target]` | Attach interactively to `famlr-main` or a `worker-<ticket-id>` terminal pane           |
| `famlr tickets`         | List tickets (`--ended`, `--limit`) or inspect ticket details                          |
| `famlr goals`           | Manage long-running goals (`list`, `create`, `pause`, `resume`, `achieve`, `cancel`)   |
| `famlr sources`         | Inspect or manage registered event sources                                             |
| `famlr policy`          | View or update inbound admission policy (`ownerOpenId`, `groupMode`, `groupAllowlist`) |
| `famlr logs`            | Tail or query structured daemon/supervisor/source logs                                 |
| `famlr trace`           | Trace trigger -> decision -> ticket -> outbox causality (supports `--json`)            |
| `famlr doctor`          | Run preflight diagnostics (Node, `herdr`, drivers in `PATH`, `lark-cli`, config, home) |

---

## Environment Variables

| Variable                     | Default    | Description                                                                          |
| :--------------------------- | :--------- | :----------------------------------------------------------------------------------- |
| `FAMLR_HOME`                 | `~/.famlr` | Root state directory (`state.db`, `famlr.config.json`, `wiki/`, `logs/`, `sources/`) |
| `FAMLR_TERMINAL_HOST`        | `herdr`    | Overrides `terminalHost` (`herdr`, `tmux`, or `null`)                                |
| `FAMLR_DEFAULT_DRIVER`       | `claude`   | Overrides `defaultDriver` (`claude`, `codex`, `agy`)                                 |
| `FAMLR_ALLOW_TERMINAL_INPUT` | `false`    | Enables `POST /api/herdr/*` terminal input from the Web Console when `true`          |
| `FAMLR_HERDR_SESSION`        | —          | Overrides the `Herdr` session name (used heavily in isolated `verify-famlr` runs)    |
