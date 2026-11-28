---
name: famlr-self-programming
description: Guide for Famlr Executors creating or updating custom Source scripts, Bus trigger contracts, and generic source policy configuration.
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

## 2. Source Policy & Scope Configuration (`famlr_configure`)

Always read the current config via `famlr_query` (`target: "policy"` or `"sources"`) before applying updates so existing fields and sibling sources/scopes are preserved.

### Updating `PolicyConfig` (`sourcePolicies` & `acceptMode`)

```json
{
  "target": "policy",
  "policy": {
    "acceptMode": "auto",
    "sourcePolicies": {
      "<sourceId>": {
        "allowedActors": ["actor_1"],
        "allowedBots": ["bot_1"],
        "admission": {
          "<scopeKey>": {
            "listedUnaddressed": "inferred",
            "unlistedAddressed": "explicit",
            "unlistedUnaddressed": "ignore"
          }
        }
      }
    }
  },
  "reason": "Allow listed actors and bot in <scopeKey>"
}
```

### Updating a Source Record (`famlr_configure`)

```json
{
  "target": "source",
  "source": {
    "id": "<sourceId>",
    "title": "Custom Source",
    "kind": "daemon",
    "command": "node ./my-source.mjs",
    "enabled": true,
    "config": {}
  },
  "reason": "Enable custom source"
}
```

For Feishu-specific interactive card rules, listening scope (`chats`, `otherChats`), and `lark-cli` context-fetching commands, see `skills/feishu-adapter/SKILL.md`.

Every policy/source mutation is versioned in SQLite (`famlr policy history` / `famlr policy rollback <rev>`).
