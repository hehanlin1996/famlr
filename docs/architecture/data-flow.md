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
  Main->>Bus: famlr_route(accept / direct_reply / attach)
  alt direct_reply
    Eng->>Out: enqueue direct_reply
    Out-->>Src: Deliver reply
  else accept (background ticket)
    Eng->>Out: enqueue ack
    Eng->>Wrk: Spawn isolated pane & deliver [FAMLR WORKER INPUTS]
    Wrk->>Bus: famlr_report(progress / ready / attention)
    alt ready or dropped
      Eng->>Wrk: Close worker pane & release slot
      Eng->>Main: [Worker Report]
      alt Main calls famlr_reply
        Main->>Bus: famlr_reply(purpose="result")
      else Main omits famlr_reply
        Eng->>Out: Deterministic fallback reply
      end
      Out-->>Src: Deliver final result
    end
  end
```

## Deterministic Fallback Reply (Option A)

When a worker reports `ready`, `attention`, `blocked`, `failed`, or `dropped`, `Daemon` delivers `[Worker Report]` to `famlr-main` with a structured `ReportReplyFallback` payload:

- If `famlr-main` calls `famlr_reply` during its turn, `DurableOutbox.hasTicketReplySince()` records the reply and no fallback is emitted.
- If `famlr-main` finishes its turn (or disappears mid-turn) without calling `famlr_reply`, `DeliveryQueue.ensureMainReportFallback()` deterministically enqueues the worker's `summary` / `question` into `DurableOutbox` so the user never misses a response.

## Terminal Report & Session Sync

- Calling `famlr_report(state: 'ready' | 'dropped')` immediately triggers `executor.stopTicket()`, closing the worker pane and freeing the concurrency slot even if the underlying CLI hangs on post-report LLM retries.
- During `pollSingleAgent()`, `DeliveryQueue` syncs Herdr's observed real `sessionId` into `assignment.sessionId` so `agy` and `codex` workers support `--resume` and crash recovery without fabricating UUIDs.
