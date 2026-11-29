# Core & Store

## `src/core/`

Organized into three sub-layers:

- **`src/core/domain/`**: Pure domain types (`Trigger`, `Eval`, `Ticket`, `Assignment`, `Goal`, `WorkerReport`, `OutboundMessage`), stage/status helpers (`stage.ts`), and port interfaces (`Engine`, `OutboxPort`, `AssessorPort`, `ExecutorPort`).
- **`src/core/policy/`**: `PolicyView` compiler evaluating `isOwner`, `canControlTicket`, `resolveScope`, `gate`, `maxConcurrentExecutors`, and `sourceMode`.
- **`src/core/engine/`**: Deterministic state-machine implementation split into focused modules:
  - `intake.ts`: trigger deduplication, admission gating, and follow-up routing
  - `evals.ts`: eval window batching, timeout handling, and decision execution
  - `tickets.ts`: ticket creation, unread trigger return, and `endTicket()`
  - `assignments.ts`: assignment lifecycle, `report()`, `ack()`, `handback()`, `stopTicket()`, `retryTicket()`
  - `replies.ts`: outbound reply validation and outbox enqueuing

## `src/store/`

SQLite WAL persistence layer using Node 24's built-in `node:sqlite`:

- **`store.ts` (`SqliteStore`)**: Atomic transaction wrapper (`atomic()`), `afterCommit()` hooks, and typed repositories for `triggers`, `evals`, `tickets`, `goals`, `sources`, `policyVersions`, and `sourceVersions`.
- **`outbox.ts` (`DurableOutbox`)**: Idempotent FIFO outbound queue per `(ticketId, channelKey)` with `claim()`, `settle()`, exponential backoff, `hasTicketReplySince()`, and 3-failure blocking alerts.
- **`effects.ts` (`EffectsQueue`)**: Persistent async job queue (`assessor.deliver`, `executor.start`, `executor.deliver`, `executor.stop`, `main.notice`) with `Later` deferral support and dead-letter tracking.
- **`goals.ts` / `trace.ts`**: Goal cascade source disabling and unified event/trace query builders.
