# Sources & Triggers

`famlr` ingests events through `SourceSupervisor`, which manages both long-lived daemon sources and periodic interval/probe sources.

## Built-in Sources

### 1. Feishu (`feishu`)

Runs `famlr internal source-feishu` as a managed daemon subprocess backed by `lark-cli`:

- **Long-connection ingestion**: Listens to `im.message.receive_v1` and `card.action.trigger` with cursor persistence and startup backfill.
- **Attachments & media**: Automatically downloads attachments `< 20 MB` into `<famlrHome>/attachments/YYYY-MM-DD/<messageId>/` (pruned after 7 days) and passes metadata for larger files. Also performs raw message lookup when pre-rendered Markdown hides image keys.
- **Threaded replies & reactions**: Adds `OnIt` on inbound triggers, replies in-thread via `DurableOutbox`, and marks `DONE` upon completion.
- **Group chat admission**: Configurable `groupChatMode` (`mention_only` by default), plus owner-only interactive card actions.

For an illustrated walkthrough of 1-on-1 DMs, rich media attachments, group chat admission, interactive approval cards, and troubleshooting, see [Feishu Integration & Usage Scenarios](/guide/feishu).

### 2. Cron & Proactive Heartbeat (`cron`)

Runs `famlr internal source-cron` on an interval:

- Executes scheduled jobs stored in `sources/cron.json` (with optional `probeCommand` for 0-token pre-checks before waking an agent).
- Includes a built-in **30-minute `proactive-heartbeat`** (`heartbeat.enabled`, `heartbeat.intervalMs`, and `heartbeat.quietHours` in `famlr.config.json`) that respects quiet hours (e.g. `22:00–08:00`) and supports silent upkeep (`silentWhenReady: true` with `famlr_complete({ outcome: 'ready', summary })`).

### 3. Local (`local`)

Builtin channel used by `famlr send` and the Web Console Chat view, backed by `local_chat` in SQLite and SSE streaming.

### 4. Telemetry Watchdog (`telemetry`)

Runs `famlr internal source-telemetry` periodically to inspect:

- Dead effects in `effects` queue
- Failed or stuck rows in `outbox`
- Source errors or stale heartbeats
- Stuck open tickets
- Recent error bursts in `logs/daemon.log`

Alerts are routed to `alertChannel` (configured in `famlr.config.json`) or the owner's primary channel.

## Tiered Source CRUD Governance

Creating or deleting custom sources via `famlr_configure` is governed by `policy.sourceCrudApproval` (default: `require_approval`), ensuring background automation cannot silently register unapproved external triggers.
