# Daemon, Bus & MCP

## `src/daemon/`

- **`daemon.ts` (`FamlrDaemon`)**: Top-level runtime coordinator that acquires `famlr.lock`, prepares persisted bus auth tokens (`auth-tokens.ts`), runs crash recovery, starts `BusServer`, `SourceSupervisor`, and `SessionManager`, and drives periodic `runPass()` + `nextEvalTimer` sweeps.
- **`notices.ts`**: Translates `assignment.reported` and `goal.auto_paused` domain events into `[Worker Report]` / `[Goal Auto-Paused]` Main notices and attaches structured `ReportReplyFallback` metadata.
- **`helpers.ts`**: Lockfile management, `EffectsQueue` handler registration, domain event structured logging, and `wiki/goals/<slug>.md` file seeding.

## `src/bus/`

- **`server.ts` (`BusServer`)**: Local HTTP-over-Unix-Socket JSON API (`famlr.sock`, `0600`) enforcing `admin` vs. `executor` bearer token roles. Exposes `/v1/triggers`, `/v1/sources/:id/cursor`, `/v1/outbox/claim`, `/v1/outbox/:id/settle`, and `/v1/rpc`.
- **`rpc-handlers.ts`**: Typed RPC dispatcher (`route`, `reply`, `ack`, `report`, `subscription`, `query`, `configure`, `policyAction`, `goals`, `hookEvent`, `daemonStatus`).
- **`client.ts` (`BusClient`)**: Typed SDK with token resolution (`explicitToken` → `FAMLR_BUS_TOKEN` → `runtime/bus.token`, or `{ ignoreEnvToken: true }` for `famlr web`).
- **`local-chat.ts`**: SQLite-backed `local_chat` message store for CLI/Web conversations.

## `src/mcp/`

- **`bin.ts` & `config.ts`**: Stdio MCP entrypoint (`famlr-mcp`) resolving `--home`/`--socket` and `FAMLR_ROLE` / `FAMLR_TICKET_ID`.
- **`server.ts` (`McpServer`)**: Minimal newline-delimited JSON-RPC 2.0 server guaranteeing stdout stays strictly JSON-RPC.
- **`tools.ts`**: Defines the 8 `famlr_*` tools with Zod validation, role-based filtering, and `ticketId` pinning.
