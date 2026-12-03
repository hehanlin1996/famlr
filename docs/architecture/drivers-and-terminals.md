# Drivers & Terminal Hosts

`famlr` decouples **how an agent CLI is configured & resumed** (`AgentDriver`) from **how its PTY terminal pane is managed** (`TerminalHost`).

## Supported Agent Drivers

| Driver   | CLI Binary | MCP Config                                  | Hook / Turn-End                                   | Session Resume                        |
| -------- | ---------- | ------------------------------------------- | ------------------------------------------------- | ------------------------------------- |
| `claude` | `claude`   | `--mcp-config mcp.json --strict-mcp-config` | `--settings hooks.json` (`Stop` / `Notification`) | `--session-id <id>` / `--resume <id>` |
| `codex`  | `codex`    | `-c mcp_servers.famlr.*`                    | `-c notify=[...]`                                 | `codex resume <id>`                   |
| `agy`    | `agy`      | `.agents/plugins/famlr/mcp_config.json`     | `.agents/plugins/famlr/hooks.json`                | `--resume <id>`                       |
| `traex`  | `traex`    | Workspace MCP config                        | Lifecycle hooks                                   | `--resume <id>`                       |
| `pi`     | `pi`       | Extension MCP config                        | Lifecycle hooks                                   | Session resume                        |
| `dsh`    | `dsh`      | Headless profile (`drivers.dshProfile`)     | Non-interactive / profile                         | Session resume                        |

### Driver Selection & Model Routing

- `famlr-main` reads `policy.defaultMainDriver` and `policy.defaultMainModel`. Updating either in `policy` triggers `maybeRecycleMainAfterTurn()` when `famlr-main` becomes idle.
- For each ticket, `famlr-main` can choose a specific `driver` (and optional `model` / `repo`) in `famlr_decide_candidate` (`decision.kind: 'accept'`) or `famlr_dispatch_ticket`.
- `validateExecutorRouteDriver()` checks both `policy.executorDrivers[driver].enabled` and live host `PATH` availability.
- Session IDs are isolated per driver (`findSavedSessionId`) so a Claude session UUID is never passed to Codex or Agy.

## Terminal Host Backends

- **`HerdrHost` (`terminalHost: "herdr"`, default)**:
  - Runs all panes inside `herdr --session famlr`.
  - Provides structured `agent get`, `agent state`, `agent start`, `agent prompt`, `pane list`, `pane read`, and live SSE `pane-delta` streaming for the Web Console.
- **`TmuxHost` (`terminalHost: "tmux"`)**:
  - Lightweight fallback backend using standard `tmux` sessions/panes when `herdr` is unavailable.
