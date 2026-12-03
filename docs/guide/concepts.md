# Core Concepts

Instead of building yet another LLM tool-calling loop, `famlr` separates **orchestration & durability** (handled deterministically in TypeScript + SQLite) from **reasoning & execution** (handled by mature interactive coding CLIs running in persistent terminal panes).

![Split-Plane Orchestration](/images/concept-orchestration.jpg)

## Main vs. Worker Split-Plane

- **`famlr-main` (Foreground Coordinator)**:
  - Runs as a single long-lived pane (`~/.famlr/wiki` as its working directory).
  - Evaluates incoming `[FAMLR CANDIDATE]` batches via `famlr_decide_candidate` and decides whether to reply directly (`direct_reply`), ignore noise (`ignore`), attach to an existing ticket (`attach`), or spawn a background ticket (`accept`).
  - Stays responsive even while multiple background tickets are running.
- **`worker-<ticketId>` (Isolated Executor)**:
  - Spawned on demand in an isolated directory (`~/.famlr/work/<ticketId>-<slug>` or an automatic target repo `git worktree`).
  - Receives a scoped `[FAMLR WORKER INPUTS]` envelope and a **least-privilege** `famlr-mcp` toolset pinned to its `ticketId`.
  - Reports interim milestones (`working`, `waiting`, `attention`) via `famlr_progress` and terminal outcomes (`ready`, `blocked`, `failed`, `dropped`) via `famlr_complete`.

## Domain Entities

| Entity             | Role                                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Trigger**        | Raw inbound event from a Source (`feishu`, `cron`, `local`, `telemetry`, or custom plugin), deduplicated by `(source, externalId)`.                                    |
| **Eval**           | Short batching window (`evalWindowMs`) per thread that groups rapid bursts into one candidate for `famlr-main`.                                                        |
| **Ticket**         | Durable unit of background work with `mandate`, `channels`, `inputs`, `assignments`, `follows`, and terminal `ended` state.                                            |
| **Assignment**     | One execution attempt on a Ticket, recording `driver`, `model`, `paneId`, `sessionId` (for `--resume`), and `report`.                                                  |
| **Goal**           | Thin long-running objective anchored in `wiki/goals/<slug>.md`, linking recurring `cron` jobs, custom sources, and child tickets with cascade closeout and auto-pause. |
| **Outbox**         | Durable FIFO outbound queue per `(ticketId, channelKey)` with idempotency keys and retry/backoff.                                                                      |
| **Wiki (`wiki/`)** | Git-backed Markdown memory (`IDENTITY.md`, `USER.md`, `MEMORY.md`, `memory/`, `wiki/`, `goals/`) shared across restarts.                                               |

## Ticket Lifecycle

```mermaid
stateDiagram-v2
  [*] --> Queued: famlr_decide_candidate(accept)
  Queued --> Running: Assignment started in pane
  Running --> Waiting: famlr_progress(waiting) / idle close
  Waiting --> Running: Owner follow-up (--resume)
  Running --> Attention: famlr_progress(attention) / famlr_complete(blocked)
  Attention --> Running: Owner reply or famlr_reply
  Running --> Ready: famlr_complete(ready)
  Running --> Failed: famlr_complete(failed) / 3x interrupted
  Running --> Stopped: famlr tickets stop
  Ready --> [*]
  Failed --> Running: famlr tickets retry
  Stopped --> [*]
```
