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
`POST http://unix/sources/<sourceId>/triggers` (over `FAMLR_SOCKET`):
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
- Always supply `externalId` for idempotent deduplication.
- Never set `isOwner` in a Source script; `Engine` derives ownership from `PolicyConfig.ownerOpenId`.

### Cursor Persistence
- Read cursor: `GET /sources/<sourceId>/cursor` -> `{ "cursor": ... }`
- Save cursor: `PUT /sources/<sourceId>/cursor` with `{ "cursor": ... }`

### Outbox Delivery (for two-way Sources)
1. Claim ready messages: `POST /sources/<sourceId>/outbox/claim` with `{ "source": "<sourceId>", "limit": 10 }`
2. Deliver to upstream, then settle: `POST /sources/<sourceId>/outbox/<id>/settle` with:
   - `{ "status": "sent" }`
   - `{ "status": "retry", "error": "..." }`
   - `{ "status": "gone", "reason": "..." }`

## 2. Feishu Card Rules

- Interactive cards sent by the Feishu adapter should include `ticketId` and `idempotencyKey` metadata when applicable.
- Keep card bodies concise: title, status badge, 1–3 line summary, and clear action buttons (`Approve`, `Stop`, `Retry`) mapped back to Famlr triggers.
- Never embed raw terminal dumps in Feishu cards; link or summarize concisely.
