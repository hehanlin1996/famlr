# Agent Runtime & Sources (`src/agent/`, `src/sources/`)

This page covers the two subsystems that wrap coding CLIs and connect `famlr` to the outside world:

- **`src/agent/`** — Driver definitions, terminal hosts, session managers, and dynamic prompt composition.
- **`src/sources/`** — Built-in event sources (`local`, `cron`, `feishu`, `telemetry`) and source policy adapters.

---

## Agent Subsystem (`src/agent/`)

```text
src/agent/
├── driver.ts             # Driver types & shared helpers
├── drivers/              # claude, codex, agy driver implementations
├── prompt-composer.ts    # Role-specific system & turn prompt builder
├── session/              # MainSession, ExecutorSession, lifecycle & recovery
├── terminal/             # HerdrTerminalHost, TmuxTerminalHost, NullTerminalHost
└── terminal-host.ts      # TerminalHost interface & factory
```

### Driver Abstraction (`src/agent/driver.ts`, `src/agent/drivers/`)

Each coding CLI (`claude`, `codex`, `agy`) is encapsulated behind a driver definition that specifies:

- Binary name and host `PATH` validation (`famlr doctor` / preflight checks).
- CLI flags for non-interactive/resume execution and MCP server registration (`famlr-mcp`).
- Driver-specific session ID handling so `main` and `worker-<ticket-id>` sessions can resume across daemon restarts without mixing incompatible driver states.
- Model override support (`model` field in `executorDrivers` or per-ticket dispatch).

### Prompt Composer (`src/agent/prompt-composer.ts`)

`prompt-composer.ts` assembles structured prompts from:

- Core role instructions (`famlr-main` vs. `worker-<ticket-id>`).
- Personal Wiki identity/memory context (`IDENTITY.md`, `USER.md`, `MEMORY.md`).
- Active ticket/goal summaries, thread context, and recent trigger metadata.
- Registered plugin prompt contributions (`PromptContribution` from `PluginRegistry`).

### Session & Terminal Host (`src/agent/session/`, `src/agent/terminal/`)

- **Main session** — Long-lived `famlr-main` session running in the `famlr-main` terminal pane.
- **Executor sessions** — Per-ticket `worker-<ticket-id>` sessions launched in isolated workspaces (`work/<ticket-id>-<slug>`).
- **Terminal hosts** — `HerdrTerminalHost` (default, backed by `herdr` panes + `herdr-ctl`), `TmuxTerminalHost` (optional tmux backend), and `NullTerminalHost` (headless/test stub).

---

## Sources Subsystem (`src/sources/`)

```text
src/sources/
├── local.ts              # Local CLI chat / ask source
├── cron.ts               # Cron scheduler & heartbeat entry
├── cron/                 # Cron expression & timer helpers
├── feishu.ts             # Feishu lark-cli long-connection consumer
├── feishu-policy.ts      # Feishu SourceAdapter (mention/DM/group matrix)
├── feishu/               # Feishu client, cards, reactions, media helpers
└── telemetry/            # Telemetry source & health alert integration
```

### Built-in Sources

| Source ID   | Module                   | Transport                            | Primary Role                                                    |
| :---------- | :----------------------- | :----------------------------------- | :-------------------------------------------------------------- |
| `local`     | `src/sources/local.ts`   | Unix socket / `famlr ask` / Web Chat | Local terminal and Web Console chat ingress                     |
| `cron`      | `src/sources/cron.ts`    | In-process timer loop                | Scheduled reminders, recurring jobs, and heartbeat triggers     |
| `feishu`    | `src/sources/feishu.ts`  | `lark-cli` streaming consumer        | Feishu DM/group messages, interactive card callbacks, reactions |
| `telemetry` | `src/sources/telemetry/` | Local runtime metrics / watchdog     | Threshold alerts and self-iteration anomaly detection           |

### Feishu Policy Adapter (`src/sources/feishu-policy.ts`)

`feishuSourceAdapter` implements `SourceAdapter` to evaluate incoming Feishu events against the persisted `PolicyConfig` before waking `famlr-main`:

- **Owner verification** — Checks `ownerOpenId` for privileged card actions and DM access.
- **Group admission** — Enforces `groupMode` (`mention`, `allowlist`, `all`) and `groupAllowlist` rules.
- **Outbound formatting** — Sends threaded replies, interactive approval/control cards, and `OnIt` / `DONE` emoji reactions.

### Custom Probe Sources

User-defined probe scripts placed under `<FAMLR_HOME>/sources/` are registered as `SourceRecord` entries in SQLite (`state.db`) and managed by `SourceSupervisor`. Probes only wake `famlr-main` when their condition triggers.
