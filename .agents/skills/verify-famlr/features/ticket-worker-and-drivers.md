# Ticket, Worker, and Drivers

Ticket, worker, and drivers lets a user submit a multi-step task that `famlr-main` accepts as a background `Ticket`, spawns an isolated `worker-<ticketId>` pane using the configured `executorDrivers` policy, keeps `famlr-main` responsive for concurrent chat, and delivers a final result.

## Sub-features

- `ticket-accept` creates a `Ticket` and immediately returns an acknowledgement.
- `worker-isolation` launches `worker-<ticketId>` in `$FAMLR_HOME/work/<ticketId>-<slug>`.
- `concurrent-chat` answers a second unrelated `famlr send` while the worker is still running.
- `driver-observability` records chosen driver, pane metadata, `daemon.log` `ticket.start`, and `famlr trace` driver fields (`v0.4`).

## How to get to it (user POV)

- Run `famlr --home "$FAMLR_HOME" send "<task>" --thread verify-task-1 --wait --timeout 60000`.
- Run a concurrent `famlr --home "$FAMLR_HOME" send "<quick question>" --thread verify-chat-2 --wait --timeout 60000`.
- Inspect `famlr --home "$FAMLR_HOME" tickets list`, `famlr --home "$FAMLR_HOME" tickets show <id>`, and `famlr --home "$FAMLR_HOME" trace --json`.

## Driving it with verify-famlr.sh

Preconditions:

- `verify-famlr.sh launch`, `doctor`, and `configure-agy` have succeeded.

- **Trigger background ticket.** Run `famlr --home "$FAMLR_HOME" send "请建一个后台任务：在工作区创建 summary.txt 写入 hello famlr，完成后汇报结果。" --thread verify-task-1 --wait --timeout 60000 >"$EVIDENCE_DIR/ticket-ack.txt"`. An acknowledgement is returned and `famlr --home "$FAMLR_HOME" tickets list >"$EVIDENCE_DIR/tickets.json"` contains a new ticket ID.
- **Verify concurrent main chat.** While the ticket is running, run `famlr --home "$FAMLR_HOME" send "1+1等于几？直接回复。" --thread verify-chat-2 --wait --timeout 45000 >"$EVIDENCE_DIR/concurrent-reply.txt"`. `famlr-main` replies without waiting for the worker.
- **Verify worker completion and driver observability.** Poll `famlr --home "$FAMLR_HOME" tickets show <ticketId>` until `state` is `ready` or `done`, then run `.agents/skills/verify-famlr/scripts/verify-famlr.sh capture-evidence --env "$VERIFY_ENV_FILE"`. `$EVIDENCE_DIR/snapshot/daemon.log` shows `ticket.start` with the expected `driver=`, and `$EVIDENCE_DIR/snapshot/trace.json` shows the assignment driver.

## Gotchas

- `defaultExecutorModel` must belong to the chosen `defaultExecutorDriver`; `configure-agy` sets both `defaultExecutorDriver` and `executorDrivers.<driver>.defaultModel` consistently.
- Inspect `herdr --session "$FAMLR_HERDR_SESSION" agent list` only with `--session "$FAMLR_HERDR_SESSION"`, never without `--session`.
