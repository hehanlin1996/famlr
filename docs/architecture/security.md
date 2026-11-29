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
  Bus -->|"Full RPC + HTTP"| All["route, reply, configure, goals, query"]
  Bus -->|"Restricted RPC only"| ExecOnly["report, ack, hookEvent, subscription (except unsubscribe)"]
```

## 2. MCP Least-Privilege & Ticket Pinning

- `famlr-main` runs with `FAMLR_ROLE=main` and receives all 8 MCP tools (`famlr_route`, `famlr_reply`, `famlr_ack`, `famlr_report`, `famlr_subscription`, `famlr_query`, `famlr_configure`, `famlr_goal`).
- `worker-<ticketId>` runs with `FAMLR_ROLE=executor` and `FAMLR_TICKET_ID=<ticketId>`:
  - Receives only **4 tools**: `famlr_ack`, `famlr_report`, `famlr_subscription`, `famlr_query`.
  - **Ticket pinning**: `famlr_ack`, `famlr_report`, and `famlr_subscription` reject any `ticketId` that does not match `FAMLR_TICKET_ID`.
  - `famlr_subscription` blocks `action: "unsubscribe"` for executors.
  - `BusServer` enforces `403 Forbidden` if an `executor` token attempts `route`, `configure`, `goals`, `daemonStatus`, or `outbox` HTTP endpoints.

## 3. Environment Isolation & Source Approval

- `stripAgentEnvironment()` strips `FAMLR_BUS_TOKEN`, `FAMLR_ROLE`, and `FAMLR_TICKET_ID` whenever spawning background `famlr daemon` or `famlr web` processes so an executor shell cannot leak its scoped token into long-lived services.
- `startWebServer()` passes `{ ignoreEnvToken: true }` to `BusClient`, always reading `runtime/bus.token`.
- Creating or deleting sources via `famlr_configure` requires owner approval by default (`policy.sourceCrudApproval: "require_approval"`).
