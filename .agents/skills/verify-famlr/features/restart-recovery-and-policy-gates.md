# Restart Recovery and Policy Gates

Restart recovery and policy gates lets a user pause/resume/rollback policy revisions to gate inbound triggers and restart the daemon while preserving open tickets, outbox items, and live Herdr panes without duplicate creation.

## Sub-features

- `policy-pause-resume` gates inbound triggers while paused and resumes processing afterward.
- `policy-rollback` restores an earlier policy revision while preserving immutable revision history and recycles stale `famlr-main` panes (`main.recycled` once idle) when launch args change.
- `bus-auth-and-actor-gate` enforces Bearer token separation (`admin` vs `executor`), persists `{ admin, executor }` tokens across restarts in `runtime/bus-auth.json` (`0o600`) so surviving panes stay authorized, and requires an authorized `actor` on `policyAction` (`stopTicket`/`retryTicket`, returning `403` when omitted).
- `daemon-restart-reconcile` preserves `state.db` tickets/outbox, resets in-flight `effects` (`running`→`waiting`) and `outbox` (`sending`→`pending`), reconciles active assignments across restarts, surfaces `effect.dead` (`main.notice`) / `outbox.failed` stderr alerts + `blockedAlertChannel` fallback, and runs 7-day attachment retention pruning (`attachments.pruned`).

## How to get to it (user POV)

- Run `famlr --home "$FAMLR_HOME" policy <show | pause | resume | history | rollback <rev>>`.
- Run `famlr --home "$FAMLR_HOME" daemon restart`.

## Driving it with verify-famlr.sh

Preconditions:

- `verify-famlr.sh launch` and `doctor` have succeeded.

- **Pause and gate check.** Run `famlr --home "$FAMLR_HOME" policy pause` and confirm `"paused": true`. Send a non-blocking trigger `famlr --home "$FAMLR_HOME" send "paused check" --thread verify-pause-1 --no-wait`. Run `famlr --home "$FAMLR_HOME" trace --json >"$EVIDENCE_DIR/paused-trace.json"` and confirm no new evaluation was dispatched while paused.
- **Resume and rollback.** Run `famlr --home "$FAMLR_HOME" policy resume` and `famlr --home "$FAMLR_HOME" policy rollback 1`. Run `famlr --home "$FAMLR_HOME" policy history >"$EVIDENCE_DIR/policy-history.json"` and confirm immutable revision increments.
- **Daemon restart recovery.** Run `famlr --home "$FAMLR_HOME" daemon restart` and `famlr --home "$FAMLR_HOME" daemon status`. Daemon returns `"running": true` and `capture-evidence` confirms `state.db` retains prior triggers/tickets.

## Gotchas

- `policy rollback 1` creates a new revision whose config matches revision 1; if you already ran `configure-agy`, re-run `configure-agy` afterward before running L2 agent journeys.
