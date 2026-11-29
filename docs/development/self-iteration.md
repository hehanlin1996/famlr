# Self-Iteration Workflow

`famlr` supports a closed-loop **self-iteration workflow** (`.agents/skills/famlr-self-iterate/`) so `famlr` can diagnose its own bugs, implement fixes in an isolated workspace, verify compiled artifacts, and safely restart its production daemon with automatic rollback protection.

---

## Closed-Loop Lifecycle

```mermaid
flowchart LR
  Alert["Telemetry / Bug Report"] --> Ticket["Dispatch Ticket (work/<id>)"]
  Ticket --> Fix["Implement & pnpm check"]
  Fix --> Verify["verify-famlr in Isolated Home"]
  Verify --> Gate["Owner Approval Gate (PR / Card)"]
  Gate --> Release["Safe Release & Daemon Restart"]
  Release -->|Health Check Fails| Rollback["Auto Rollback to Last Good Build"]
  Release -->|Healthy| Done["Mark Ticket Ready"]
```

### Key Safeguards

1. **Isolated Development** — Changes are developed and tested in a ticket workspace (`work/<ticket-id>-<slug>`) using an isolated `FAMLR_HOME` (`verify-famlr`), never mutating the running `~/.famlr` state during experiments.
2. **Approval Gate** — Code changes require explicit owner approval before merging/releasing to the live installation.
3. **Safe Release & Restart** — The release script builds `dist/`, restarts the daemon, and checks health/readiness; if startup or health checks fail, it rolls back to the previous known-good revision.
4. **Telemetry Watchdog (`src/sources/telemetry/`)** — Monitors runtime anomalies and opens diagnostic triggers when thresholds are breached.
