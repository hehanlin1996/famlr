# Daemon, Bus & MCP

## `src/daemon/`

- **`daemon.ts` (`FamlrDaemon`)**: Top-level runtime coordinator that acquires `famlr.lock`, prepares persisted bus auth tokens (`auth-tokens.ts`), runs crash recovery, wires `famlrHome` and `wikiDir` into `BusServer`, starts `SourceSupervisor` and `SessionManager`, and drives periodic `runPass()` + `nextEvalTimer` sweeps.
- **`notices.ts`**: Translates `assignment.reported` and `goal.auto_paused` domain events into `[Worker Report]` / `[Goal Auto-Paused]` Main notices and attaches structured `ReportReplyFallback` metadata.
- **`helpers.ts`**: Lockfile management, `EffectsQueue` handler registration, domain event structured logging, and `wiki/goals/<slug>.md` file seeding.

## `src/bus/`

- **`server.ts` (`BusServer`)**: Local HTTP-over-Unix-Socket JSON API (`famlr.sock`, `0600`) enforcing `admin` vs. `executor` bearer token roles and `x-famlr-origin` binding. Maps `DomainError` codes (`unknownTrigger`, `unknownTicket`, `unknownInput` → `404`; `noActiveCandidate` and state conflicts → `409`).
- **`rpc-handlers.ts`, `rpc-candidate-handback.ts` & `rpc-dispatch.ts`**: Typed RPC dispatcher (`decideCandidate`, `route`, `reply`, `ack`, `report`, `handback`, `subscription`, `query` with `compact` ticket summaries, `configure`, `policyAction`, `goals`, `dispatch`, `wikiSave`, `fetchContext`, `hookEvent`, `daemonStatus`).
- **`rpc-approvals.ts`**: Server-bound `sourceCrudApproval` pending `approvalId` workflow (`confirmApproval`) and deep-merged `patchSourceConfig`.
- **`wiki-save.ts` & `fetch-context.ts`**: Serialized path-safe `<wikiDir>` writer/committer and read-only `lark-cli` context fetcher wrapping output in `[Untrusted External Data]` tags.
- **`client.ts` (`BusClient`)**: Typed SDK sending `x-famlr-origin` headers and blocking `runtime/bus.token` file fallback when `FAMLR_ROLE=executor`.
- **`local-chat.ts`**: SQLite-backed `local_chat` message store for CLI/Web conversations.

## `src/mcp/`

- **`bin.ts` & `config.ts`**: Stdio MCP entrypoint (`famlr-mcp`) resolving `--home`/`--socket`, `FAMLR_ROLE` / `FAMLR_TICKET_ID`, and setting `clientOrigin: 'mcp'`.
- **`server.ts` (`McpServer`)**: Minimal newline-delimited and `Content-Length` framed JSON-RPC 2.0 server guaranteeing stdout stays strictly JSON-RPC.
- **`schema-utilities.ts`, `schemas.ts` & `tools.ts`**: Defines the 12 orthogonal role-isolated `famlr_*` tools (`main`: 9, `executor`: 5, `cli`: 12) with strict Draft-07 `toMcpInputSchema` conversion (preserving `{}` literal defaults and adding root `type: "object"` on `oneOf` unions) and `ticketId` pinning for executors.
