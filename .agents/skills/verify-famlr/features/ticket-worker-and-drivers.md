# Ticket, Worker, and Drivers

Ticket, worker, and drivers lets a user submit a multi-step task that `famlr-main` accepts as a background `Ticket`, spawns an isolated `worker-<ticketId>` pane using the configured `executorDrivers` policy, keeps `famlr-main` responsive for concurrent chat, and delivers a final result.

## Sub-features

- `ticket-accept` creates a `Ticket` and immediately returns an acknowledgement.
- `worker-isolation` launches `worker-<ticketId>` in `$FAMLR_HOME/work/<ticketId>-<slug>` (or an automatic `git worktree` under `$FAMLR_HOME/worktrees/` when `ticket.repo` is set) with `FAMLR_ROLE=executor`, `FAMLR_TICKET_ID=<ticketId>`, read-only `lark-cli`/`famlr` CLI shims, and a restart-persistent `executor` `FAMLR_BUS_TOKEN` (`runtime/bus-auth.json`; restricting MCP to `famlr_progress`, `famlr_complete`, `famlr_handback`, `famlr_wiki_save`, and `famlr_context`, and rejecting privileged RPCs with `403`). Automatically closes the worker pane when `famlr_complete` ends the ticket (`ready` without open `follows`, or `dropped`) or when a turn settles idle in a closeable report state (`waiting`, `ready`, `blocked`, `failed`, `dropped`).
- `concurrent-chat` answers a second unrelated `famlr send` while the worker is still running.
- `mid-turn-followup` queues a same-thread follow-up while the worker is actively running (`deliver.queued` with `state=working` in `daemon.log`), merges metadata/attachments within a coalesced `deliverInputs` run (`resolveTriggerMeta`), joins queued turns with `\n\n---\n\n` on flush (`DeliveryQueue.submitBatch`), and enforces a `submitGraceMs` (`2500ms`) window until `'working'` is observed so polling does not prematurely end a newly submitted turn.
- `ticket-reopen-and-dispatch` allows `famlr_decide_candidate` (`decision.kind: 'attach'`) to automatically reopen a `ready`-ended Ticket (clearing `ended` and resetting `autonomousHops = 0`, while still rejecting `stopped` with `ticketStopped`), and provides `famlr_dispatch_ticket` / `famlr_followup_ticket` (allowed for `main`/`cli` MCP roles and `admin` Bus RPC) for proactive Chief-of-Staff progression bounded by `PolicyConfig.maxAutonomousHops` (default `4`, returning `409 autonomousHopLimit` when exceeded).
- `driver-observability` supports all 6 built-in drivers (`claude`, `codex`, `agy`, `traex`, `pi`, `dsh`) — launching `claude`/`codex`/`agy`/`pi` as native Herdr agents and `traex`/`dsh` via managed panes — with cursor-aware interactive startup-gate auto-acceptance (`startup-gates.ts`), `runtime/famlr-main/launch.json` mismatch recycling, chosen driver pane metadata, `daemon.log` `ticket.start`, and `famlr trace` driver fields (`v0.4`).
- `stall-watchdog-and-self-wakeup` treats a worker turn that ends while its assignment is still `running` (no terminal/`waiting`/`attention` report) as stalled: the engine schedules a `[Famlr Watchdog]` system nudge on `ticket.wakeup` after `PolicyConfig.stallNudgeDelayMs` (default `30000`), retries up to `maxStallNudges` (default `2`), then emits `ticket.stalled` → a single `[Worker Stalled]` main notice (`daemon.log` `ticket.stalled`). Any non-system input or new report resets the counters. `famlr_progress({ mode: 'sleep', wakeInSec, summary })` schedules a persisted self-wakeup (`1..604800`s, `state: 'waiting'`) that the daemon pass (`engine.fireDueWakeups()`, ~2s cadence) delivers as a `[Famlr Wakeup]` input, resuming the worker pane if idle.
- `repo-worktree-isolation` provisions an isolated `git worktree` + `famlr/<ticketId>-<slug>` branch under `$FAMLR_HOME/worktrees/` when `ticket.repo` is set (and `prompts/main.md` / `prompts/executor.md` instruct agents to resolve repository aliases from `USER.md` `## Repositories`, work inside that pre-provisioned `git worktree`, open a Draft PR/MR without auto-merging, and save durable notes via `famlr_wiki_save`); runtime enforces `silent: true` / `silentWhenReady` notice suppression.

## How to get to it (user POV)

- Run `famlr --home "$FAMLR_HOME" send "<task>" --thread verify-task-1 --wait --timeout 60000`.
- Run a same-thread follow-up `famlr --home "$FAMLR_HOME" send "<follow-up>" --thread verify-task-1 --no-wait` while `worker-<ticketId>` is `working`.
- Run a concurrent `famlr --home "$FAMLR_HOME" send "<quick question>" --thread verify-chat-2 --wait --timeout 60000`.
- Inspect `famlr --home "$FAMLR_HOME" tickets list`, `famlr --home "$FAMLR_HOME" tickets show <id>`, and `famlr --home "$FAMLR_HOME" trace --json`.

## Driving it with verify-famlr.sh

Preconditions:

- `verify-famlr.sh launch`, `doctor`, and `configure-agy` have succeeded.

- **Trigger background ticket.** Run `famlr --home "$FAMLR_HOME" send "请建一个后台任务：先等待10秒再在工作区创建 summary.txt 写入 hello famlr，完成后汇报结果。" --thread verify-task-1 --wait --timeout 60000 >"$EVIDENCE_DIR/ticket-ack.txt"`. An acknowledgement is returned and `famlr --home "$FAMLR_HOME" tickets list >"$EVIDENCE_DIR/tickets.json"` contains a new ticket ID.
- **Verify mid-turn follow-up queueing and delivery.** Poll `herdr --session "$FAMLR_HERDR_SESSION" agent get worker-<ticketId>` until `agent_status` is `"working"`, then send a same-thread follow-up: `famlr --home "$FAMLR_HOME" send "补充要求：请在 summary.txt 中写入关键字 FOLLOWUP_DELIVERED_OK 并汇报。" --thread verify-task-1 --no-wait >"$EVIDENCE_DIR/followup-send.txt"`. Verify `$FAMLR_HOME/logs/daemon.log` records `[session] deliver.queued` with `state=working`, and confirm `FOLLOWUP_DELIVERED_OK` appears in the worker's output or `summary.txt`.
- **Verify concurrent main chat.** While the ticket is running, run `famlr --home "$FAMLR_HOME" send "1+1等于几？直接回复。" --thread verify-chat-2 --wait --timeout 45000 >"$EVIDENCE_DIR/concurrent-reply.txt"`. `famlr-main` replies without waiting for the worker.
- **Verify repo worktree & Draft PR prompt rules (optional).** Point a disposable git repo alias in `$FAMLR_HOME/wiki/USER.md` (`## Repositories`) and send a coding task; verify `worker-<ticketId>` creates a `git worktree` + `famlr/<ticketId>-<slug>` branch instead of modifying the main repo checkout directly.
- **Verify self-scheduled wakeup.** Send `famlr --home "$FAMLR_HOME" send "请建一个后台任务：先调用 famlr_progress({ mode: 'sleep', wakeInSec: 20, summary: 'WAKEUP_PROBE' }) 并结束本轮；被唤醒后在工作区写入 wakeup.txt（内容 WAKEUP_OK）并调用 famlr_complete 汇报 ready。" --thread verify-wakeup-1 --wait --timeout 60000`. Confirm `famlr tickets show <ticketId>` first shows `wakeup.reason: "self"`, then within ~25s the ticket receives a `[Famlr Wakeup]` input, `worker-<ticketId>` resumes, and `wakeup.txt` contains `WAKEUP_OK` before `ended.reason` becomes `"ready"`.
- **Verify stall watchdog (optional, policy-tuned).** Insert a policy revision with `stallNudgeDelayMs: 5000`, then send a task instructing the worker to end its first turn without calling `famlr_complete` or `famlr_progress`. Confirm `famlr tickets show <ticketId>` shows `stallNudges: 1` + `wakeup.reason: "watchdog"`, the worker receives a `[Famlr Watchdog]` nudge and finishes with `famlr_complete`; if it keeps stalling past `maxStallNudges`, `daemon.log` records `ticket.stalled` and `famlr-main` receives `[Worker Stalled]`.
- **Verify worker completion and driver observability.** Poll `famlr --home "$FAMLR_HOME" tickets show <ticketId>` until `ended.reason` is `"ready"` (or `assignments[-1].report.state` is `"ready"`), confirm `worker-<ticketId>` pane was closed on terminal report, then run `.agents/skills/verify-famlr/scripts/verify-famlr.sh capture-evidence --env "$VERIFY_ENV_FILE"`. `$EVIDENCE_DIR/snapshot/daemon.log` shows `ticket.start` with the expected `driver=`, and `$EVIDENCE_DIR/snapshot/trace.json` shows the assignment driver.

## Gotchas

- `defaultExecutorModel` must belong to the chosen `defaultExecutorDriver`; `configure-agy` sets both `defaultExecutorDriver` and `executorDrivers.<driver>.defaultModel` consistently.
- `herdr agent get` reports `agent_status` (not `state` or `status`) and `agent_session.value` (not `session_id`); `HerdrHost.getAgentInfo` must parse those keys or `famlr` will misread every live pane as `unknown`.
- Inspect `herdr --session "$FAMLR_HERDR_SESSION" agent list` only with `--session "$FAMLR_HERDR_SESSION"`, never without `--session`.
