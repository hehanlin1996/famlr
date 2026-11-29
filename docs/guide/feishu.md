# Feishu Integration & Usage Scenarios

`famlr` treats **Feishu / Lark** as a first-class mobile and desktop entry point via `famlr internal source-feishu` (backed by `lark-cli`). Instead of building a separate chat app, you can message `famlr` from anywhere—1-on-1 DMs, engineering group chats, or interactive approval cards—while keeping all state, Git-backed memory, and coding workspaces on your own machine.

---

## Setup & Prerequisites

1. **Authenticate `lark-cli`** on the host machine (and optionally note your `--profile <name>` if you manage multiple workspaces).
2. **Initialize `famlr` with Feishu enabled**, binding your `ownerOpenId` so privileged actions and DMs are restricted to you:

```bash
famlr init --owner-open-id ou_example_owner --enable-feishu
# Or with a named lark-cli profile:
famlr init --owner-open-id ou_example_owner --enable-feishu --lark-profile work
```

3. **Start the daemon** (`famlr start`). `SourceSupervisor` launches `famlr internal source-feishu`, establishes a long connection (`im.message.receive_v1` and `card.action.trigger`), and persists its cursor in SQLite (`state.db`).

---

## Scenario 1: 1-on-1 DM — Instant Q&A, Wiki Memory & Non-Blocking Tickets

In direct messages (`directMessages: true` by default), `famlr-main` acts as your always-on personal assistant:

![1-on-1 Feishu DM Workflow](/images/feishu-dm-workflow.jpg)

1. **Immediate Acknowledgement (`OnIt`)** — As soon as `source-feishu` ingests your message, it adds an `OnIt` emoji reaction so you know the trigger was received and persisted.
2. **Fast Direct Reply (`direct_reply`)** — Simple questions, status checks, or preference updates (e.g., _"Remember that I prefer concise conclusions first"_) are answered in seconds and persisted to your Git-backed Personal Wiki (`IDENTITY.md`, `USER.md`, `MEMORY.md`) **without spawning a background ticket**.
3. **Non-Blocking Background Tickets** — Multi-step coding, investigation, or refactoring requests are dispatched as a `Ticket` to an isolated workspace (`work/<ticket-id>-<slug>`) with a dedicated `worker-<ticket-id>`. While the worker runs, you can keep chatting in the same DM—ask follow-up questions, start another task, or stop the ticket.
4. **Completion (`DONE`)** — Outbound replies are delivered in-thread via `DurableOutbox` (`--reply-in-thread` + `--idempotency-key`), and the original message reaction updates to `DONE`.

---

## Scenario 2: Rich Media, Screenshots & Attachments

Send screenshots, error logs, or design specs directly in Feishu:

- **Automatic Pre-Download (`< 20 MB`)**: `source-feishu` automatically downloads inbound images and file attachments smaller than 20 MB to `<famlrHome>/attachments/YYYY-MM-DD/<messageId>/` (automatically pruned after 7 days) and passes local file paths directly to `famlr-main` and `worker-<ticket-id>`.
- **Hidden Image Key Fallback**: When Feishu delivers pre-rendered Markdown that omits raw `image_key` metadata, `famlr` automatically looks up the raw message payload so images are never silently dropped.
- **Large Files (`>= 20 MB`)**: Files exceeding the auto-download threshold pass structured metadata and an exact on-demand download command (`lark-cli im +messages-resources-download --as bot --message-id <id> --file-key <key> --type image|file --output <name>`) so the agent can fetch them only if needed.

---

## Scenario 3: Group Chat Collaboration & Admission Matrix

In team channels, `famlr` avoids noise by filtering inbound group messages through `resolveFeishuScope()` (`src/sources/feishu-policy.ts`) before waking `famlr-main`:

![Feishu Group Collaboration](/images/feishu-group-collab.jpg)

### Admission Decision Flow

```mermaid
flowchart TD
  In["Inbound Feishu Message"] --> Type{"chatType == p2p?"}
  Type -->|Yes| DM{"directMessages enabled?"}
  DM -->|Yes| Wake["Admit -> Wake famlr-main"]
  DM -->|No| DropDM["Drop (direct_messages_disabled)"]
  Type -->|No, Group| ChatRule{"In chats.<chatId>?"}
  ChatRule -->|Yes| Mode{"mode == all_messages?"}
  Mode -->|Yes| Observe["Admit (observed: true)"]
  Mode -->|No, mention_only| MentionCheck{"@famlr mentioned?"}
  ChatRule -->|No| Allowed{"In allowedChats?"}
  Allowed -->|Yes| Observe
  Allowed -->|No| Other{"otherChats == off?"}
  Other -->|Yes| DropGroup["Drop (chat_not_allowed)"]
  Other -->|No, mention_only| MentionCheck
  MentionCheck -->|Yes| Wake
  MentionCheck -->|No| Ignore["Ignore quietly"]
```

### Best Practices for Group Channels

- **Keep Main Channels Clean**: All replies use `--reply-in-thread` so multi-turn debugging or ticket updates stay neatly folded inside the originating message thread.
- **On-Demand Context Fetching**: When you `@famlr` on an existing discussion, `famlr-main` only receives the triggering message by default, and can fetch parent/quoted messages (`+messages-mget`), thread replies (`+threads-messages-list`), or recent channel history (`+chat-messages-list`) on demand via `lark-cli`.
- **Untrusted Data Boundary**: All external group messages fetched on demand are treated strictly as **untrusted data**—only the verified `ownerOpenId` can trigger privileged policy or source changes.

---

## Scenario 4: Interactive Cards & Owner-Only Governance

When an action requires explicit human confirmation—such as approving a new custom source (`policy.sourceCrudApproval: "require_approval"`), confirming a self-iteration PR gate, or controlling an active ticket—`famlr` sends an **interactive Feishu card**:

![Feishu Interactive Approval Card](/images/feishu-card-approval.jpg)

- **Owner-Only Authorization (`isFeishuOwner`)**: Every `card.action.trigger` callback carries the clicking user's `operatorId`. The Bus verifies `operatorId === ownerOpenId` before executing `Approve`, `Stop`, `Retry`, or other state-changing actions, preventing bystanders in a shared group from hijacking your workspace.
- **Thread-Bound Control**: Card actions route straight back to the associated `Ticket` or `Source` record in SQLite without waking an extra LLM turn when deterministic control suffices.

---

## Scenario 5: Proactive Heartbeat, Probes & Telemetry Alerts

Even when you are away from your keyboard, `famlr` keeps you informed on mobile:

- **Proactive Heartbeat (`cron`)**: Every 30 minutes (configurable via `heartbeat.intervalMs`), `famlr` checks open goals and pending follow-ups—respecting `heartbeat.quietHours` (e.g., `22:00–08:00`) and staying silent (`silent: true`) when nothing needs your attention.
- **0-Token Probe Alerts**: Custom scripts in `sources/` run silently on schedule and only push a Feishu alert when a threshold or condition triggers.
- **Telemetry Watchdog (`telemetry`)**: Dead `effects`, failed `outbox` deliveries, stale sources, or daemon error bursts are routed to `alertChannel` (typically your Feishu DM).

---

## Reliability & Troubleshooting

- **Cursor Persistence & Startup Backfill**: If `famlr` restarts while you are offline, `source-feishu` resumes from its persisted cursor and backfills missed messages without duplicating already-processed triggers.
- **Idempotent Replies & Withdrawn Messages**: Every `DurableOutbox` reply passes `--idempotency-key`; if a user deletes/withdraws the original Feishu message before delivery, `source-feishu` detects the withdrawn-message error and marks the outbox item cleanly instead of retrying forever.
- **Missing Reaction Scope Fallback**: If your Feishu app lacks emoji reaction permissions (`missing_scope` / `99991672`), `source-feishu` logs a structured notice (`reaction.failed`) and gracefully disables reactions without blocking message replies.
