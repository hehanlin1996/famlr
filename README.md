<div align="center">

# famlr

**Always-on Personal Agent & Task Orchestrator (BYOC)**

English | [简体中文](./README.zh-CN.md) | [Documentation Wiki](https://hehanlin1996.github.io/famlr/) | [中文文档](https://hehanlin1996.github.io/famlr/zh/)

![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0.0-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)
![VitePress Wiki](https://img.shields.io/badge/Docs-VitePress%20Wiki-646CFF?logo=vitepress&logoColor=white)

<br />

<img src="./docs/public/images/hero-architecture.jpg" alt="famlr Architecture Hero" width="860" />

<p>
  <a href="https://hehanlin1996.github.io/famlr/#product-demo-video"><strong>Watch the 1080p Product Demo Video on the Wiki</strong></a>
  ·
  <a href="https://hehanlin1996.github.io/famlr/videos/famlr-promo.mp4">Direct MP4 Download</a>
</p>

</div>

`famlr` (short for _Familiar_) is a **true Personal Agent**—not a cloud black-box chatbox, but an always-on companion running 24/7 on your own machine that understands your habits, reuses your existing tooling, and keeps pushing tasks and long-term goals forward.

---

## Why `famlr`? (Core Advantages)

<div align="center">
  <img src="./docs/public/images/concept-orchestration.jpg" alt="famlr Main-Worker Split-Plane Orchestration" width="820" />
</div>

1. **Built on Codex / Claude Code — 100% Asset Reuse**
   Instead of reinventing an agent loop, `famlr` drives your local `claude`, `codex`, `agy`, `traex`, `pi`, or `dsh` CLIs directly inside persistent `Herdr` or `tmux` panes—**natively inheriting all your existing `AGENTS.md` rules and accumulated Skills** with zero migration cost.
2. **Main-Worker Async Architecture — Chat & Execute Without Blocking**
   Foreground `famlr-main` stays responsive for instant Q&A; multi-step requests are split into **Tickets** and dispatched to isolated background **Workers** (`work/<ticket-id>-<slug>`). Keep chatting, following up, or adding tasks while workers run concurrently.
3. **Beyond One-Off Tasks — Long-Term Goals & Proactive Heartbeat**
   Track every task end-to-end with Ticket lifecycles, and pair it with **Goals** + a **30-minute proactive heartbeat** to steadily advance multi-day and multi-week objectives—no more "chat and forget".
4. **Dispatch in Feishu Groups, Monitor Everything on the Web Board**
   Mention `@famlr` or send error screenshots directly in Feishu DMs or engineering groups with threaded replies and **Owner-Only interactive approval cards**; open the responsive **Web Console** (desktop & mobile) to see all ticket progress, goals, and live terminal logs at a glance.
5. **All Memory Persisted on Your Own Machine**
   Preferences, decisions, and long-term context are stored in a **local Git-backed Markdown Personal Wiki** (`wiki/`), while code and SQLite WAL state (`state.db`) stay 100% on your host—transparent, inspectable, and rollback-safe.

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/public/images/feishu-group-collab.jpg" alt="Feishu Group Dispatch" /><br />
      <sub><strong>Feishu Group Dispatch</strong> — Mention <code>@famlr</code> in team chats with threaded replies</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/public/images/feishu-card-approval.jpg" alt="Owner-Only Feishu Approval Card" /><br />
      <sub><strong>Owner-Only Approval Cards</strong> — High-stakes control verified against <code>ownerOpenId</code></sub>
    </td>
  </tr>
</table>

---

## Web Console & Mobile Showcase

`famlr` ships with a built-in React + Vite dashboard (`famlr start` / `famlr web`) featuring real-time SSE updates, Personal Wiki editing, plugin-contributed control panels, and a mobile-ready layout.

### Desktop Console

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/public/images/web-board-desktop.png" alt="Ticket Board" /><br />
      <sub><strong>Ticket Board</strong> — Kanban & list views across ticket states</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/public/images/web-chat-desktop.png" alt="Local Chat" /><br />
      <sub><strong>Continuous Chat</strong> — Direct Q&A and ticket follow-ups</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/public/images/web-wiki-desktop.png" alt="Personal Wiki" /><br />
      <sub><strong>Personal Wiki</strong> — Git-backed identity & memory files</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/public/images/web-control-desktop.png" alt="Control Center" /><br />
      <sub><strong>Control Center</strong> — Policy, sources, and plugin panels</sub>
    </td>
  </tr>
</table>

### Mobile Viewport (`375×812`)

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/public/images/web-mobile-inbox.png" alt="Mobile Inbox" width="260" /><br />
      <sub><strong>Mobile Inbox</strong> — Triage triggers and active tickets on the go</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/public/images/web-mobile-chat.png" alt="Mobile Chat" width="260" /><br />
      <sub><strong>Mobile Chat</strong> — Real-time SSE replies in a touch-friendly view</sub>
    </td>
  </tr>
</table>

---

## Key Features

- **Continuous Chat & Git-Backed Personal Wiki**: Chat via Feishu, Web Console, or local CLI with persistent context. Quick questions and preferences reply directly without creating tickets and persist in `wiki/` (`IDENTITY.md`, `USER.md`, `MEMORY.md`, `memory/`, `wiki/`).
- **Non-Blocking Background Tickets**: Multi-step engineering or research tasks run as `Ticket`s in isolated `worker-<ticket-id>` workspaces (`work/<ticket-id>-<slug>`), while `famlr-main` stays responsive for concurrent chat, follow-ups, or cancellation.
- **Multi-Driver & Multi-Terminal Orchestration**: Route each ticket to `claude`, `codex`, `agy`, `traex`, `pi`, or `dsh` (with optional `model`), backed by per-driver `executorDrivers` policy, host `PATH` detection, and pluggable `HerdrHost` (`herdr`) or `TmuxHost` (`tmux`) backends.
- **Dual-Layer Config & ESM Plugin System**: Static infrastructure lives in `$FAMLR_HOME/famlr.config.json` (with `FAMLR_*` env overrides), while runtime governance lives in SQLite `policy` with hot-reload & rollback. ESM plugins can register sources, prompt contributions, and `webPanels`.
- **Web Dashboard & Live Terminals**: Built-in Web Console with Board, Inbox, Goals, Chat, Wiki, Control + Plugin Panels, Logs, and live terminal panes over SSE with a default **Read-Only Lock**.
- **Proactive Heartbeat, Tiered Source CRUD & Telemetry Watchdog**: Built-in `local`, `cron` (30m heartbeat with quiet hours), `feishu`, and `telemetry` watchdog sources, plus a PR-gated self-iteration workflow with automatic rollback.
- **Feishu Integration**: Long-connection event ingestion via `lark-cli`, threaded replies, `OnIt`/`DONE` emoji reactions, owner-only interactive cards, and group chat admission control.
- **Crash & Restart Recovery**: State, deduplicated triggers, subscriptions, durable outbox, and effects live in SQLite WAL (`state.db`). Restarting `famlr` reconciles live `Herdr` panes without killing active agents, and `famlr attach` lets you inspect or take over any pane live.
- **Full Observability**: Built-in `famlr trace` (`--json`), `famlr logs`, and structured lifecycle logging across daemon, supervisor, and sources.

---

## Architecture

```mermaid
flowchart TB
  subgraph L1["1. External Sources (SourceSupervisor)"]
    S_Local["local (CLI / Web)"]
    S_Feishu["feishu (lark-cli)"]
    S_Cron["cron (Schedule / Heartbeat)"]
    S_Custom["telemetry & custom probes"]
  end

  subgraph L2["2. Deterministic Control Plane (famlr daemon)"]
    API["Unix Socket Bus (famlr.sock)"]
    Engine["Core Engine (Intake · Eval · Tickets · Replies)"]
    Effects["Durable Effects & Outbox"]
  end

  subgraph L3["3. Agent Plane (TerminalHost × AgentDriver × CallbackBridge)"]
    Herdr["Terminal Session (herdr / tmux)"]
    Main["famlr-main (Router Agent)"]
    Exec["worker-<ticketId> (Isolated Workspaces)"]
    Bridge["famlr-mcp + Stop/Notify Hooks"]
  end

  subgraph L4["4. Storage & Memory (~/.famlr)"]
    DB[("state.db (SQLite WAL)")]
    FS["wiki/ (Git) · work/ · sources/ · runtime/"]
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
# 1. Install dependencies and build dist/ & dist/web/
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

| Command                                                               | Description                                                   |
| :-------------------------------------------------------------------- | :------------------------------------------------------------ |
| `famlr init [--owner-open-id <ou_xxx>] [--enable-feishu]`             | Initialize home directory, Git-backed `wiki/`, and `state.db` |
| `famlr doctor [--json]`                                               | Check runtime dependencies, agent drivers, and daemon status  |
| `famlr start [--host <addr>] [--port <port>] [--no-web]`              | Start `daemon` and `web` in background                        |
| `famlr stop` / `famlr restart` / `famlr status`                       | Stop, restart, or inspect unified `daemon` and `web` status   |
| `famlr send "<message>" [--thread <id>]`                              | Send a local trigger and optionally wait for replies          |
| `famlr tickets [list \| show <id> \| stop <id> \| retry <id>]`        | Inspect or control background tickets                         |
| `famlr goals [list \| create \| pause \| resume \| achieve]`          | Manage long-running goals                                     |
| `famlr sources [list \| show <id> \| logs <id> \| enable \| disable]` | Manage event sources                                          |
| `famlr policy [show \| pause \| resume \| history \| rollback <rev>]` | View, pause/resume, or roll back policy revisions             |
| `famlr trace [<id>] [--limit <n>] [--json]`                           | Inspect evaluation, ticket, and driver trace timeline         |
| `famlr logs [<target>] [--lines <n>] [-f \| --follow]`                | View daemon or source logs                                    |
| `famlr web [start \| stop \| restart \| status]`                      | Manage local Web Dashboard                                    |
| `famlr attach [main \| <ticket-id>]`                                  | Attach interactively to a running agent terminal pane         |

Key environment variables: `FAMLR_HOME` (data directory, default `~/.famlr`), `FAMLR_SOCKET` (Unix socket override), `FAMLR_HERDR_SESSION` (isolated `Herdr` session name), `FAMLR_TERMINAL_HOST`, `FAMLR_DEFAULT_DRIVER`, `FAMLR_ALLOW_TERMINAL_INPUT`. See the [CLI & Env Reference](https://hehanlin1996.github.io/famlr/reference/cli-and-env) for full details.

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

## How `famlr` Compares

| Tool        | Layer & Positioning                          | Deployment & Data                                       | Primary Interface                              |
| :---------- | :------------------------------------------- | :------------------------------------------------------ | :--------------------------------------------- |
| **`famlr`** | Always-on personal agent & task orchestrator | **100% local BYOC** (SQLite + Git Wiki)                 | **Feishu (DM/Group/Cards)** + Web/Mobile + CLI |
| **Herdr**   | Agent-native Rust terminal multiplexer       | Local binary (used as `famlr`'s default `TerminalHost`) | Terminal TUI + CLI / Socket API                |
| **Orca**    | Multi-agent coding IDE & fleet orchestrator  | Local desktop/mobile app + worktrees                    | Desktop GUI + Mobile companion                 |
| **Muse**    | Cloud always-on consumer personal agent      | Cloud **Muse Secure VM** (Meta Spark)                   | WhatsApp + Consumer Mobile/Desktop Apps        |

See the full [Ecosystem & Comparison](https://hehanlin1996.github.io/famlr/guide/comparison) guide for a detailed breakdown.

---

## Documentation Wiki

Full bilingual documentation is hosted on GitHub Pages at **[hehanlin1996.github.io/famlr](https://hehanlin1996.github.io/famlr/)** ([中文版](https://hehanlin1996.github.io/famlr/zh/)):

| Section          | Topics                                                                                                                                                                                                                           | Link                                                                         |
| :--------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------- |
| **User Guide**   | Getting Started, Core Concepts, [Comparison](https://hehanlin1996.github.io/famlr/guide/comparison), CLI, Web Console, Sources, [Feishu Scenarios](https://hehanlin1996.github.io/famlr/guide/feishu), Configuration, Operations | [Guide](https://hehanlin1996.github.io/famlr/guide/getting-started)          |
| **Architecture** | System Overview, Data Flow, Security & Isolation, Drivers & Terminals                                                                                                                                                            | [Architecture](https://hehanlin1996.github.io/famlr/architecture/overview)   |
| **Modules**      | `core/` & `store/`, `daemon/` & `bus/` & `mcp/`, `agent/` & `sources/`, `web/` & `config/` & `plugins/`                                                                                                                          | [Modules](https://hehanlin1996.github.io/famlr/modules/)                     |
| **Development**  | Contributing, Plugin SDK, Testing & Verification, Self-Iteration Workflow                                                                                                                                                        | [Development](https://hehanlin1996.github.io/famlr/development/contributing) |
| **Reference**    | CLI Commands & Environment Variables, `famlr-mcp` Tools & Web HTTP/SSE API                                                                                                                                                       | [Reference](https://hehanlin1996.github.io/famlr/reference/cli-and-env)      |

---

## Development & Verification

```bash
pnpm build      # Build TypeScript backend (dist/) and Web frontend (dist/web/)
pnpm lint       # ESLint (--max-warnings=0) + structure/privacy/UX guardrails
pnpm typecheck  # TypeScript check (tsc --noEmit)
pnpm test       # Vitest unit & integration suite
pnpm check      # typecheck + lint + test
pnpm docs:build # Build the VitePress Wiki static site (dist/docs/)
```

For isolated end-to-end verification of compiled artifacts (`dist/`), Unix socket bus, `famlr-mcp`, `Herdr`, and `source-feishu` without touching `~/.famlr`, see [`.agents/skills/verify-famlr/SKILL.md`](./.agents/skills/verify-famlr/SKILL.md).
