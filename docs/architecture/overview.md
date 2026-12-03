# System Overview

`famlr` is organized as a strict four-layer architecture where deterministic state transitions are completely separated from non-deterministic LLM reasoning.

![famlr Four-Layer Architecture](/images/hero-architecture.jpg)

## Four-Layer Architecture

```mermaid
flowchart TB
  subgraph L1["1. External Sources (SourceSupervisor)"]
    S_Local["local (CLI / Web Chat)"]
    S_Feishu["feishu (lark-cli)"]
    S_Cron["cron (Schedule / 30m Heartbeat)"]
    S_Tel["telemetry (Watchdog)"]
  end

  subgraph L2["2. Control Plane (famlr daemon)"]
    Bus["Unix Socket Bus (famlr.sock, 0600)"]
    Engine["Core Engine (Intake · Eval · Tickets · Replies)"]
    Effects["EffectsQueue & DurableOutbox"]
  end

  subgraph L3["3. Agent Plane (TerminalHost × AgentDriver × MCP)"]
    Host["HerdrHost / TmuxHost"]
    Main["famlr-main (Coordinator)"]
    Exec["worker-<ticketId> (Isolated Workspaces)"]
    MCP["famlr-mcp + Stop/Notify Hooks"]
  end

  subgraph L4["4. Storage & Memory ($FAMLR_HOME)"]
    DB[("state.db (SQLite WAL)")]
    FS["wiki/ (Git) · work/ · sources/ · plugins/"]
  end

  S_Local & S_Feishu & S_Cron & S_Tel <-->|"Triggers / Outbox"| Bus
  Bus <--> Engine
  Engine <--> DB
  Engine <--> Effects
  Effects -->|"Deliver / Spawn"| Host
  Host --> Main & Exec
  Main & Exec -->|"famlr_decide_candidate / famlr_reply / famlr_complete"| MCP
  MCP --> Bus
  Main & Exec <--> FS
```

## Design Principles

1. **No fragile screen scraping**: Agents communicate exclusively through orthogonal typed `famlr-mcp` JSON-RPC tools (`famlr_decide_candidate`, `famlr_dispatch_ticket`, `famlr_followup_ticket`, `famlr_reply`, `famlr_progress`, `famlr_complete`, `famlr_handback`, `famlr_query`, `famlr_configure`, `famlr_goal`, `famlr_wiki_save`, `famlr_context`) and lifecycle hooks.
2. **Deterministic durability**: Every inbound trigger, evaluation, ticket mutation, effect, and outbound reply is stored atomically in SQLite WAL.
3. **Strict layer boundaries**: Enforced by ESLint `ts/no-restricted-imports` and `scripts/check-structure.mjs` (each directory under `src/` and `web/src/` contains at most 15 source files).
4. **Zero-trust local bus**: `BusServer` binds a `0600` Unix domain socket with persistent `admin` and `executor` bearer tokens.
