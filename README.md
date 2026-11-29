# famlr

English | [简体中文](./README.zh-CN.md) | [Documentation Wiki](https://hehanlin1996.github.io/famlr/) | [中文文档](https://hehanlin1996.github.io/famlr/zh/)

`famlr` (short for _Familiar_) is a single-user, self-hosted (BYOC) **Always-on Personal Agent & Task Orchestrator**.

Instead of re-inventing a coding agent loop, `famlr` runs mature interactive coding CLIs (`claude`, `codex`, `agy`, `traex`, `pi`, `dsh`) inside persistent [`Herdr`](https://github.com/hehanlin1996/famlr) or `tmux` terminal panes behind a deterministic, SQLite-backed `Engine` microkernel, a local Unix domain socket bus, and a narrow `famlr-mcp` callback bridge (no fragile terminal screen scraping).

---

## Key Features

- **Continuous Chat & Git-Backed Personal Wiki**: Chat via Feishu or local CLI with persistent context. Quick questions and preferences reply directly without creating tickets and are persisted in `wiki/` (`IDENTITY.md`, `USER.md`, `MEMORY.md`, `memory/`, `wiki/`).
- **Non-Blocking Background Tickets**: Multi-step engineering or research tasks are accepted as `Ticket`s and dispatched to isolated `worker-<ticket-id>` workspaces (`work/<ticket-id>-<slug>`), while the foreground `famlr-main` session stays responsive for concurrent chat, follow-ups, or cancellation.
- **Multi-Driver & Multi-Terminal Orchestration (`v0.4`–`v0.6`)**: `famlr-main` can route each ticket to `claude`, `codex`, `agy`, `traex`, `pi`, or `dsh` (with optional `model`), backed by per-driver `executorDrivers` policy, host `PATH` detection, and pluggable `HerdrHost` (`herdr`) or `TmuxHost` (`tmux`) backends.
- **Dual-Layer Config & ESM Plugin System (`v0.6`)**: Static infrastructure lives in `$FAMLR_HOME/famlr.config.json` (with `FAMLR_*` env overrides), while runtime governance lives in SQLite `policy` with hot-reload & rollback. In-process ESM plugins (`~/.famlr/plugins/*/index.{js,mjs}`) can register sources, drivers, terminal hosts, alert channels, and declarative `webPanels`.
- **Web Dashboard & Live Herdr Terminals (`v0.6`)**: React + Vite local dashboard (`famlr web` / `famlr start`) with Kanban/List Board, Inbox, Goals, Chat, Wiki editor, Control + Plugin Panels, Logs, and real-time **Herdr Terminals** over SSE `pane-delta` streaming with a default **Read-Only Lock**.
- **Proactive Heartbeat, Tiered Source CRUD & Telemetry Watchdog (`v0.6`)**: Ships with `local`, `cron` (including a 30m `proactive-heartbeat` with quiet hours & silent upkeep), `feishu`, and a built-in `telemetry` watchdog source (`famlr internal source-telemetry`) that inspects dead effects, failed outbox, source errors/staleness, stuck tickets, and daemon logs. Source creation/deletion is governed by `policy.sourceCrudApproval` (default `require_approval`), and `.agents/skills/famlr-self-iterate` provides a closed-loop PR-gated self-iteration workflow with auto-rollback.
- **Feishu Integration**: Long-connection event ingestion via `lark-cli`, threaded replies, `OnIt`/`DONE` emoji reactions, owner-only interactive cards, and group chat admission control.
- **Crash & Restart Recovery**: System state, deduplicated triggers, subscriptions, durable outbox, and effects queue live in SQLite WAL (`state.db`). Restarting `famlr` reconciles live `Herdr` panes without killing active agents, and `famlr attach` lets you inspect or take over any pane live.
- **Observability**: Built-in `famlr trace` (`--json`), `famlr logs`, and structured lifecycle logging across daemon, supervisor, and sources.

---

## Architecture

```mermaid
flowchart TB
  subgraph L1["1. External Sources (SourceSupervisor)"]
    S_Local["local (CLI)"]
    S_Feishu["feishu (lark-cli)"]
    S_Cron["cron (Schedule / Heartbeat)"]
    S_Custom["custom probes"]
  end

  subgraph L2["2. Deterministic Control Plane (famlr daemon)"]
    API["Unix Socket Bus (famlr.sock)"]
    Engine["Core Engine (Intake · Eval · Tickets · Replies)"]
    Effects["Durable Effects & Outbox"]
  end

  subgraph L3["3. Agent Plane (HerdrHost × AgentDriver × CallbackBridge)"]
    Herdr["Herdr Session (herdr --session famlr)"]
    Main["famlr-main (Claude / Codex / Agy)"]
    Exec["worker-<ticketId> (Isolated Workspaces)"]
    Bridge["famlr-mcp + Stop/Notify Hooks"]
  end

  subgraph L4["4. Storage & Memory (~/.famlr)"]
    DB[("state.db (SQLite WAL)")]
    FS["wiki/ (Git) · work/ · sources/ · workflows/"]
  end

  S_Local & S_Feishu & S_Cron & S_Custom <-->|"Triggers / Outbox"| API
  API <--> Engine
  Engine <--> DB
  Engine <--> Effects
  Effects -->|"Deliver / Spawn"| Herdr
  Herdr --> Main & Exec
  Main & Exec -->|"famlr_route / famlr_reply / famlr_report"| Bridge
  Bridge --> API
  Main & Exec <--> FS
```

---

## Prerequisites

- **Node.js** `>= 24.0.0` (uses built-in `node:sqlite`)
- **pnpm**
- **herdr** (default) or **tmux** on `PATH`
- At least one supported coding agent CLI on `PATH`: `claude`, `codex`, `agy`, `traex`, `pi`, or `dsh`
- _(Optional)_ **lark-cli** (authenticated) for Feishu integration

---

## Quick Start

### One-Click Install (Recommended)

```bash
# Remote install (auto-installs Node >= 24, pnpm, herdr, and famlr/famlr-mcp shims)
curl -fsSL https://raw.githubusercontent.com/hehanlin1996/famlr/master/scripts/install.sh | bash

# Or from a local checkout
./scripts/install.sh

# Verify runtime dependencies and workspace status
famlr doctor
```

### Manual / From Source

```bash
# 1. Install dependencies and build dist/cli/main.js & dist/mcp/bin.js
pnpm install
pnpm build

# 2. Verify dependencies
node dist/cli/main.js doctor

# 3. Initialize ~/.famlr (or pass --home <dir>)
node dist/cli/main.js init --owner-open-id <ou_xxx>
# With Feishu enabled:
# node dist/cli/main.js init --owner-open-id <ou_xxx> --enable-feishu [--lark-profile <profile>]

# 4. Start the background daemon and Web Dashboard
node dist/cli/main.js start

# 5. Send a message
node dist/cli/main.js send "Remember that I prefer concise conclusions first." --thread chat-1

# 6. Inspect tickets, traces, or attach to a live agent pane
node dist/cli/main.js tickets list
node dist/cli/main.js trace
node dist/cli/main.js attach main
```

---

## CLI & Environment Variables

| Command                                                                                         | Description                                                   |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `famlr init [--owner-open-id <ou_xxx>] [--enable-feishu] [--lark-profile <profile>]`            | Initialize home directory, Git-backed `wiki/`, and `state.db` |
| `famlr doctor [--json]`                                                                         | Check core runtime dependencies, agent drivers, and daemon    |
| `famlr start [--host <addr>] [--port <port>] [--no-web]`                                        | Start `daemon` and `web` in background                        |
| `famlr stop`                                                                                    | Stop `web` and `daemon`                                       |
| `famlr restart [--host <addr>] [--port <port>] [--no-web]`                                      | Restart `daemon` and `web` (preserving prior host/port)       |
| `famlr status`                                                                                  | Show unified `daemon` and `web` status                        |
| `famlr daemon <start [--foreground] \| stop \| restart \| status>`                              | Manage the `famlr` daemon process                             |
| `famlr send "<message>" [--thread <id>] [--wait \| --no-wait] [--timeout <ms>]`                 | Send a local trigger and optionally wait for replies          |
| `famlr tickets [list \| show <id> \| stop <id> \| retry <id>]`                                  | Inspect or control background tickets                         |
| `famlr sources [list \| show <id> \| logs <id> \| enable <id> \| disable <id>]`                 | Manage event sources                                          |
| `famlr policy [show \| pause \| resume \| history \| rollback <rev>]`                           | View, pause/resume, or roll back policy revisions             |
| `famlr trace [<id>] [--limit <n>] [--json]`                                                     | Inspect evaluation, ticket, and driver trace timeline         |
| `famlr logs [<target>] [--lines <n>] [-f \| --follow]`                                          | View daemon or source logs                                    |
| `famlr web [start [--foreground] \| stop \| restart \| status] [--host <addr>] [--port <port>]` | Manage local Web Dashboard (`http://127.0.0.1:4310`)          |
| `famlr attach [main \| <ticket-id>]`                                                            | Attach interactively to a running `Herdr` agent pane          |

Environment variables:

- `FAMLR_HOME`: Override the default data directory (`~/.famlr`).
- `FAMLR_SOCKET`: Override the Unix socket path (`$FAMLR_HOME/famlr.sock`).
- `FAMLR_HERDR_SESSION`: Override the `Herdr` session name (default `famlr`), useful for running isolated test/verification instances side by side.

---

## Runtime Data Layout

```text
~/.famlr/
├── famlr.config.json   # Static infrastructure config (terminalHost, defaultDriver, web, limits, heartbeat, plugins)
├── famlr.lock          # Single-instance daemon lockfile
├── web.lock            # Web dashboard lockfile (pid, host, port, url)
├── famlr.sock          # Local Unix domain socket bus
├── state.db            # SQLite WAL state store (triggers, tickets, outbox, policy versions)
├── plugins/            # Optional local ESM plugins (<id>/index.{js,mjs})
├── logs/               # daemon.log, web.log & sources/<id>.log
├── runtime/            # Generated per-session MCP configs, prompts, and hook scripts
├── wiki/               # Git-backed Personal Wiki (IDENTITY.md, USER.md, MEMORY.md, memory/, wiki/)
├── sources/            # Custom monitoring probes
└── work/               # Per-ticket isolated working directories (<ticket-id>-<slug>/)
```

---

## Development & Verification

```bash
pnpm lint       # ESLint (--max-warnings=0)
pnpm typecheck  # TypeScript check (tsc --noEmit)
pnpm test       # Vitest suite
pnpm check      # typecheck + test
pnpm build      # Build dist/cli/main.js and dist/mcp/bin.js via tsdown
```

For isolated end-to-end verification of compiled artifacts (`dist/`), Unix socket bus, `famlr-mcp`, `Herdr`, and `source-feishu` without touching `~/.famlr`, see [`.agents/skills/verify-famlr/SKILL.md`](./.agents/skills/verify-famlr/SKILL.md).

---

## Design Docs

- [v0.1 Architecture & Core Design](./docs/superpowers/specs/2026-11-26-famlr-personal-agent-design.md)
- [v0.2 Group Chat & DSH Routing](./docs/superpowers/specs/2026-11-27-famlr-v0.2-group-chat-and-dsh-routing-design.md)
- [v0.3 Context, Reactions, Trace & Wiki](./docs/superpowers/specs/2026-11-27-famlr-v0.3-context-reactions-trace-wiki-design.md)
- [v0.4 Dynamic Worker Driver Selection](./docs/superpowers/specs/2026-11-28-famlr-v0.4-dynamic-worker-driver-design.md)
- [v0.6 Platform & Autonomy Design](./docs/superpowers/specs/2026-11-28-famlr-v0.6-platform-and-autonomy-design.md)
