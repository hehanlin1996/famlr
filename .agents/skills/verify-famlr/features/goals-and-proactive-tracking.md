# Goals and Proactive Tracking

Goals and proactive tracking lets `famlr-main` and the operator track multi-week objectives with thin `Goal` anchors (`wiki/goals/` + SQLite `goals` table), gate scheduled checks with 0-token `probeCommand` scripts, suppress routine noise with `silent` reports, and atomically disable linked schedules and child tickets when a goal closes.

## Sub-features

- `goals-mcp-and-wiki` creates, lists, queries, pauses, resumes, achieves, and cancels goals via `famlr_goal` and scaffolds `wiki/wiki/goals/<slug>.md`.
- `goals-cli-and-cascade` inspects and transitions goals via `famlr goals` and atomically disables linked `cron` jobs/custom sources and stops open child tickets on pause/close.
- `cron-probe-gate` executes `CronJobSpec.probeCommand` before emitting triggers (suppressing on non-zero exit, empty stdout, or `SILENT`, and attaching `[Probe output]` on change).
- `silent-report-and-wakeup` supports `famlr_report(..., silent: true)` to suppress Outbox/`main.notice` delivery and `scheduleWaitingWakeup` to schedule `at` wakeups for `waiting` tickets.
- `cooldown-and-auto-pause` filters proactive triggers during `cooldownUntil` and auto-pauses a goal after 3 consecutive `failed` worker reports (`goal.auto_paused`).

## How to get to it (user POV)

- Run `famlr --home "$FAMLR_HOME" goals <list [--status <status>] | show <id-or-slug> | pause <id-or-slug> | resume <id-or-slug> | close <id-or-slug> [--cancel]>`.
- Invoke `famlr_goal` via `famlr-mcp` (with `FAMLR_HOME` exported).
- Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-v05-goals --env "$VERIFY_ENV_FILE"`.

## Driving it with verify-famlr.sh

Preconditions:

- `verify-famlr.sh launch` and `doctor` have succeeded.

- **Run v0.5 Goals smoke.** Execute `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-v05-goals --env "$VERIFY_ENV_FILE"`. Exit code is `0` and stdout prints `SMOKE_V05_GOALS_OK`.
- **Inspect Goal creation and wiki scaffold.** Check `$EVIDENCE_DIR/v05-goals/goal-show-active.json` and `$EVIDENCE_DIR/v05-goals/mcp-goal-create.jsonl`. Both confirm `verify-goal` is `active` and `wiki/wiki/goals/verify-goal.md` was created.
- **Inspect `probeCommand` gating.** Check `$EVIDENCE_DIR/v05-goals/probe-triggers.json`. `verify-probe-hit` emitted a trigger containing `[Probe output]` and `probe hit ok`, while `verify-probe-silent` emitted 0 triggers.
- **Verify cascade closeout.** Check `$EVIDENCE_DIR/v05-goals/goal-close.json` and `$EVIDENCE_DIR/snapshot/state-summary.json`. The goal is `cancelled`, both linked `cron` jobs are `enabled: false`, and `goals` count is recorded.

## Gotchas

- `famlr goals` CLI does not have a `create` subcommand; goals are created via `famlr_goal` MCP tool or Bus RPC `goals:create`.
- `famlr goals resume` sets `status: 'active'` but does not automatically re-enable `cron` jobs or custom sources that were disabled by an earlier pause/close.
- `probeCommand` advances the `cron` cursor even when suppressed by `SILENT` (an `at` job that outputs `SILENT` is marked `completed`).
- `BusServer` scaffolds goal notes under `<wikiDir>/wiki/goals/<slug>.md` (i.e. `$FAMLR_HOME/wiki/wiki/goals/<slug>.md`).
