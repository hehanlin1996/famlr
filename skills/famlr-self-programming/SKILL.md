---
name: famlr-self-programming
description: Guide for Famlr Executors creating or updating custom Source scripts, Bus trigger contracts, and Feishu interactive card conventions.
---

# Famlr Self-Programming Guide

Use this skill when creating or modifying custom `Source` scripts or integrating new event feeds into Famlr.

## 1. Bus `Source` JSON Contract

Sources run under `SourceSupervisor` (`daemon`, `interval`, or `cron`) with:

- `FAMLR_SOCKET`: Unix domain socket path for the Famlr Bus.
- `FAMLR_SOURCE_ID`: Registered source ID.

### Posting Triggers

`POST http://unix/v1/triggers` (over `FAMLR_SOCKET`):
Accepts either a single `TriggerInput` object or `{ "triggers": [ ... ] }`:

```json
{
  "triggers": [
    {
      "source": "<sourceId>",
      "externalId": "unique-upstream-event-id",
      "threads": [{ "source": "<sourceId>", "id": "thread-123" }],
      "actor": { "source": "<sourceId>", "id": "user-456", "name": "Alice" },
      "strength": "explicit",
      "text": "Human-readable event summary or message",
      "channel": {
        "source": "<sourceId>",
        "thread": { "source": "<sourceId>", "id": "thread-123" },
        "replyTo": "msg-789"
      },
      "meta": {}
    }
  ]
}
```

Response: `{ "results": [{ "id": "...", "status": "stored" | "duplicate" | "filtered" }] }`.

- Always supply `externalId` for idempotent deduplication (`BusServer` derives deterministic `id = key(source, externalId)`).
- Never rely on setting `isOwner` in a non-`local` Source script; `BusServer` derives ownership from `PolicyConfig.ownerOpenId`.

### Cursor Persistence

- Read cursor: `GET http://unix/v1/sources/<sourceId>/cursor` -> `{ "cursor": ... }` (`null` if unset)
- Save cursor: `PUT http://unix/v1/sources/<sourceId>/cursor` with `{ "cursor": ... }` -> `{ "ok": true }`

### Outbox Delivery (for two-way Sources)

1. Claim ready messages: `POST http://unix/v1/outbox/claim` with `{ "source": "<sourceId>", "limit": 10 }` (optional `"thread": "<threadId>"`) -> `{ "items": [ ... ] }`
2. Deliver to upstream, then settle: `POST http://unix/v1/outbox/<id>/settle` with:
   - `{ "status": "sent" }`
   - `{ "status": "retry", "error": "..." }`
   - `{ "status": "gone", "reason": "..." }`
     Response: `{ "ok": true }`

## 2. Feishu Card Rules

- Interactive cards sent by the Feishu adapter should include `ticketId` and `idempotencyKey` metadata when applicable.
- Keep card bodies concise: title, status badge, 1–3 line summary, and clear action buttons (`Approve`, `Stop`, `Retry`) mapped back to Famlr triggers.
- Never embed raw terminal dumps in Feishu cards; link or summarize concisely.

## 3. Group Chat Policy & Feishu Scope (`famlr_configure`)

Always read the current config via `famlr_query` (`target: "policy"` or `"sources"`) before applying updates so existing fields and sibling chats/sources are preserved.

### Updating `PolicyConfig` (`sourcePolicies` & `acceptMode`)

```json
{
  "target": "policy",
  "policy": {
    "acceptMode": "auto",
    "sourcePolicies": {
      "feishu": {
        "allowedActors": ["ou_teammate_1"],
        "allowedBots": ["cli_ci_bot"],
        "admission": {
          "oc_team_chat": {
            "listedUnaddressed": "inferred",
            "unlistedAddressed": "explicit",
            "unlistedUnaddressed": "ignore"
          }
        }
      }
    }
  },
  "reason": "Allow teammates and CI bot in oc_team_chat"
}
```

### Updating Feishu Group Listening Scope (`chats` & `otherChats`)

```json
{
  "target": "source",
  "source": {
    "id": "feishu",
    "title": "Built-in Feishu",
    "kind": "daemon",
    "command": "famlr internal source-feishu",
    "enabled": true,
    "config": {
      "directMessages": true,
      "otherChats": "mention_only",
      "chats": {
        "oc_team_chat": { "mode": "all_messages", "name": "Team Chat" }
      }
    }
  },
  "reason": "Listen to all messages in Team Chat"
}
```

Every policy/source mutation is versioned in SQLite (`famlr policy history` / `famlr policy rollback <rev>`).
