# Ecosystem & Comparison

The AI agent tooling landscape spans three distinct layers: **agent-native terminal multiplexers**, **multi-agent coding IDEs**, and **always-on personal agents**. Understanding where `famlr` sits alongside **Herdr**, **Orca**, and **Muse** clarifies what each tool solves best.

---

## Ecosystem Layering

```mermaid
flowchart TB
  subgraph L3["Always-On Personal Agent Layer (IM · Memory · Proactive Service)"]
    Muse["Muse (Meta)\nCloud Secure VM · Consumer Chief of Staff"]
    Famlr["famlr\nBYOC Self-Hosted · Feishu/Web · Personal & Dev Orchestrator"]
  end

  subgraph L2["Multi-Agent Coding IDE Layer (Worktrees · Task DAG · GUI)"]
    Orca["Orca (stablyai/orca)\nDesktop & Mobile Coding Agent Fleet IDE"]
  end

  subgraph L1["Agent-Native Terminal Multiplexer Layer (PTY · Pane Awareness)"]
    Herdr["Herdr (herdrdev/herdr)\nRust Multiplexer · Socket API"]
  end

  Famlr -. "Default TerminalHost (Complementary)" .-> Herdr
```

- **Herdr (`herdrdev/herdr`)** — An agent-native Rust terminal multiplexer (`tmux` successor for coding CLIs). `famlr` uses `Herdr` as its default `TerminalHost` backend rather than competing with it.
- **Orca (`stablyai/orca`, `orcatui`)** — A multi-agent coding IDE and fleet orchestrator built around split terminals, Git worktrees, and task dependency DAGs.
- **Muse (Meta Muse)** — A cloud-hosted, always-on personal agent running inside a remote **Muse Secure VM** with WhatsApp and native consumer apps.
- **`famlr`** — A single-user, self-hosted (**BYOC**) always-on personal agent & task orchestrator bridging **Orca-style CLI reuse** with **Muse-style persistent memory, IM access, and proactive execution**.

---

## Feature & Architecture Matrix

| Dimension                 | `famlr`                                                                                        | `Herdr`                                                           | `Orca` (`stablyai/orca`)                                          | `Muse` (Meta)                                                                |
| :------------------------ | :--------------------------------------------------------------------------------------------- | :---------------------------------------------------------------- | :---------------------------------------------------------------- | :--------------------------------------------------------------------------- |
| **Core Positioning**      | Self-hosted always-on personal agent & task orchestrator                                       | Agent-native terminal multiplexer (infra layer)                   | Multi-agent coding IDE & fleet orchestrator                       | Cloud-hosted always-on consumer chief of staff                               |
| **Deployment & Privacy**  | **100% local BYOC** (code, SQLite, memory stay on your host)                                   | Local Rust binary, no cloud dependency                            | Local desktop app + mobile companion using your CLI subscriptions | **Cloud-hosted (Muse Secure VM)**; data & credentials reside in vendor cloud |
| **Agent Runtime**         | Reuses `claude`, `codex`, `agy`, `traex`, `pi`, `dsh` (dynamic per-ticket driver)              | Runs any terminal CLI in managed panes                            | Supports 35+ coding CLIs in parallel                              | Coupled to Meta **Muse Spark** models & managed tools                        |
| **State & Callbacks**     | **Deterministic SQLite WAL + `famlr-mcp` structured bridge + hooks**                           | Socket API reads pane output to infer `working/blocked/idle/done` | Built-in PTY management, worktree tracking, and task DAGs         | Cloud-native agent runtime & browser/app sandbox                             |
| **Primary Interfaces**    | **Feishu (DM / Group / Cards)** + **Web & Mobile Console** + CLI                               | Terminal TUI + CLI / Socket API                                   | Desktop GUI (Electron) + Mobile companion (or `orcatui`)          | WhatsApp + iOS / Android / Mac native apps                                   |
| **Concurrency Model**     | **Foreground `famlr-main` chat + isolated `worker-<id>` workspaces**                           | Multi-pane / worktree via CLI or scripts                          | Parallel worktrees + dependency DAGs + inline diff review         | Cloud background task queue across apps                                      |
| **Memory & Proactivity**  | **Git-backed Personal Wiki** + 30m heartbeat + 0-token probes + telemetry watchdog             | None built-in (pane lifecycle only)                               | Project/task-focused; no personal Wiki or heartbeat               | Persistent personal preferences, goals & proactive scheduling                |
| **Governance & Security** | `ownerOpenId` enforcement, group admission matrix, card approvals, read-only Web terminal lock | Local OS/terminal permissions                                     | Local workspace & branch isolation                                | Human confirmation prompts for high-stakes actions                           |
| **Extensibility**         | Dual-layer config + ESM plugins (sources, prompts, `webPanels`) + custom probes                | CLI / Socket API for higher-level orchestrators                   | Broad CLI adapters + browser design mode                          | Platform-managed integrations & tool synthesis                               |

---

## Deep-Dive Comparisons

### `famlr` vs. Herdr (Complementary Layers)

- **Where Herdr shines**: Written in Rust, ultra-fast PTY multiplexing, session persistence across disconnects, and pane-level agent state detection.
- **What `famlr` adds on top**: Herdr focuses purely on terminal multiplexing; it does not include IM channels, deduplicated trigger queues, durable outbox delivery, owner-verified approval cards, Git-backed personal memory, or cron/telemetry watchdogs. `famlr` wraps `Herdr` (and `tmux`) behind `TerminalHost` to provide the complete control, memory, and delivery planes.

### `famlr` vs. Orca (`stablyai/orca`)

- **Where Orca shines**: Rich desktop IDE ergonomics for developers sitting at their workstation—managing 35+ CLI agents simultaneously with visual task DAGs, worktree automation, and an integrated browser design mode.
- **Where `famlr` shines**:
  - **IM-first mobility**: Operate directly from Feishu (`OnIt`/`DONE` reactions, threaded group replies, owner-only approval cards) without opening a heavy desktop IDE.
  - **Continuous personal assistant**: `famlr-main` handles quick Q&A and updates your Git-backed Personal Wiki immediately without spinning up a workspace, while dispatching heavy tasks to background workers.
  - **Deterministic structured callbacks**: `famlr-mcp` + SQLite WAL eliminates fragile terminal-output scraping for completion/approval states.

### `famlr` vs. Muse (Meta)

- **Where Muse shines**: Zero-ops cloud setup tailored for mainstream consumer life workflows (shopping, travel, email, calendar) across WhatsApp and native mobile apps.
- **Where `famlr` shines**:
  - **Data sovereignty (BYOC)**: Private repositories, internal credentials, SQLite state, and Markdown memory never leave your machine.
  - **No model or vendor lock-in**: Freely mix `claude`, `codex`, `agy`, `traex`, `pi`, or `dsh` per ticket.
  - **Hackable & self-iterating**: Transparent Git-tracked memory, custom ESM plugins, 0-token probe scripts, and a PR-gated self-iteration workflow.

---

## When to Choose `famlr`

Choose **`famlr`** if you want an **always-on personal coding & operations assistant** that:

1. Keeps all code, credentials, and memory on your own machine (**BYOC**).
2. Reuses your existing coding CLIs rather than locking you into one cloud model.
3. Works seamlessly from **Feishu** and a **mobile-friendly Web Console** while running isolated background tickets.
