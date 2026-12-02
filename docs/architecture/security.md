# Security & Trust Boundaries

`famlr` runs autonomous coding agents on your host, so strict isolation between the **coordinator (`admin`)** and **background workers (`executor`)** is enforced at every boundary.

## 1. Unix Domain Socket & Persistent Bearer Tokens

- `BusServer` listens on `$FAMLR_HOME/famlr.sock` with file mode `0600` (owner-only read/write).
- On startup, `FamlrDaemon` loads or generates two distinct 24-byte random tokens in `$FAMLR_HOME/runtime/bus-auth.json` (`0600`) and writes the `admin` token to `$FAMLR_HOME/runtime/bus.token` (`0600`) for CLI/Web/Source access.
- Persisting `bus-auth.json` ensures surviving `Herdr` panes keep valid credentials across `famlr daemon restart`, while stopping the daemon still removes `bus.token`.

```mermaid
flowchart LR
  Main["famlr-main / CLI / Web"] -->|"admin token"| Bus["BusServer (0600)"]
  Wrk["worker-<ticketId>"] -->|"executor token"| Bus
  Bus -->|"Full RPC + HTTP"| All["decideCandidate, dispatch, reply, configure, goals, query, wikiSave, fetchContext"]
  Bus -->|"Restricted RPC only"| ExecOnly["report, handbackByInput, hookEvent, wikiSave, fetchContext"]
```

## 2. MCP Least-Privilege, Ticket Pinning & Executor Sandbox

- `famlr-main` runs with `FAMLR_ROLE=main` and receives **9 coordinator tools** (`famlr_decide_candidate`, `famlr_dispatch_ticket`, `famlr_followup_ticket`, `famlr_reply`, `famlr_query`, `famlr_configure`, `famlr_goal`, `famlr_wiki_save`, `famlr_context`), while operator `cli` receives all **12 tools**.
- `worker-<ticketId>` runs with `FAMLR_ROLE=executor` and `FAMLR_TICKET_ID=<ticketId>`:
  - Receives only **5 executor tools**: `famlr_progress`, `famlr_complete`, `famlr_handback`, `famlr_wiki_save`, and `famlr_context`.
  - **Ticket pinning & token isolation**: `famlr_progress`, `famlr_complete`, and `famlr_handback` pin `ticketId` to `FAMLR_TICKET_ID`, and `BusClient` blocks reading `runtime/bus.token` whenever `FAMLR_ROLE=executor`.
  - **Shell read-only shims**: Executor `PATH` prepends read-only `lark-cli` and `famlr` shims (exiting `126` on write/CLI bypass commands; permitting only read-only `lark-cli im` lookups and `famlr internal hook-event`).
  - `BusServer` enforces `403 Forbidden` if an `executor` token attempts `decideCandidate`, `dispatch`, `configure`, `goals`, `daemonStatus`, or `outbox` HTTP endpoints.

## 3. Environment Isolation & Source Approval

- `stripAgentEnvironment()` strips `FAMLR_BUS_TOKEN`, `FAMLR_ROLE`, and `FAMLR_TICKET_ID` whenever spawning background `famlr daemon` or `famlr web` processes so an executor shell cannot leak its scoped token into long-lived services.
- `startWebServer()` passes `{ ignoreEnvToken: true }` to `BusClient`, always reading `runtime/bus.token`.
- Creating or deleting sources via `famlr_configure` requires owner approval by default (`policy.sourceCrudApproval: "require_approval"`).
