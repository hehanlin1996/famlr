# Data Flow & State Machines

## End-to-End Message & Ticket Flow

```mermaid
sequenceDiagram
  autonumber
  participant Src as Source (Feishu / CLI / Web)
  participant Bus as BusServer (famlr.sock)
  participant Eng as Core Engine (SQLite)
  participant Main as famlr-main
  participant Wrk as worker-<ticketId>
  participant Out as DurableOutbox

  Src->>Bus: POST /v1/triggers (deduped)
  Bus->>Eng: engine.receive(trigger)
  Note over Eng: Wait evalWindowMs for burst batching
  Eng->>Main: [FAMLR CANDIDATE] (via DeliveryQueue)
  Main->>Bus: famlr_decide_candidate(accept / direct_reply / attach)
  alt direct_reply
    Eng->>Out: enqueue direct_reply
    Out-->>Src: Deliver reply
  else accept (background ticket)
    Eng->>Out: enqueue ack
    Eng->>Wrk: Spawn isolated pane & deliver [FAMLR WORKER INPUTS]
    Wrk->>Bus: famlr_progress / famlr_complete
    alt deliveryMode = engine_auto & outcome = ready
      Eng->>Wrk: Close worker pane & release slot
      Eng->>Out: Single-exit result delivery (assignment_id locked)
      Out-->>Src: Deliver final result (0 extra Main turns)
    else deliveryMode = main_review or outcome in attention/blocked/failed
      Eng->>Main: [Worker Report]
      Main->>Bus: famlr_reply(purpose="result" | "attention")
      Out-->>Src: Deliver reviewed reply
    end
  end
```

## Single-Exit Delivery & Deterministic Fallback

Each ticket carries `deliveryMode` (`engine_auto` by default, or `main_review` when linked to a `goalId` or explicitly requested):

- In **`engine_auto`** mode, `famlr_complete({ outcome: 'ready', summary, attachments? })` enqueues the final `result` directly into `DurableOutbox` (keyed by `(ticketId, assignmentId)`) and closes the worker without waking `famlr-main` for a redundant relay turn.
- In **`main_review`** mode (or on `attention` / `blocked` / `failed` / `requestFollowup`), `Daemon` delivers `[Worker Report]` to `famlr-main`; if `famlr-main` finishes its turn without calling `famlr_reply`, `DeliveryQueue.ensureMainReportFallback()` deterministically enqueues the fallback response, while `Replies.send` enforces a hard one-shot `result` lock per `(ticketId, assignmentId)`.

## Terminal Report & Session Sync

- Calling `famlr_complete(outcome: 'ready' | 'dropped')` immediately triggers `executor.stopTicket()`, closing the worker pane (and cleaning up clean `git worktree`s) to free the concurrency slot.
- During `pollSingleAgent()`, `DeliveryQueue` syncs Herdr's observed real `sessionId` into `assignment.sessionId` so `agy` and `codex` workers support `--resume` and crash recovery without fabricating UUIDs.
