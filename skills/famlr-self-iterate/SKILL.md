---
name: famlr-self-iterate
description: Closed-loop self-iteration workflow for Famlr bug fixes (including telemetry watchdog alerts) and new features, with Option A PR approval gate and safe-release-restart rollback protection.
---

# Famlr Self-Iteration Skill

Use this skill when Famlr receives a `telemetry` watchdog anomaly, a user bug report, or a feature enhancement request targeting Famlr itself.

## Closed-Loop Workflow

1. **Intake & Reproduce**
   - Read the `telemetry` trigger payload (`meta.anomalies`, `meta.fingerprints`) or user problem statement.
   - Check relevant logs (`famlr logs --tail 100`) and SQLite state, and write or locate a minimal reproduction test under `tests/`.
   - Never modify `~/.famlr` or live sessions during reproduction.

2. **Plan & Implement on a Branch**
   - Create a dedicated topic branch (`git checkout -b fix/<slug>` or `feat/<slug>`).
   - Implement the fix or feature cleanly following `AGENTS.md` (no `eslint-disable`, no `@ts-ignore`, no `as any`, no `eslint.config.mjs` relaxation).
   - Keep architecture boundaries intact (`src/web/` pure Bus proxy, `src/store/` pure SQLite, `src/shared/` leaf DTOs & constants).

3. **Full Local Verification (Isolated)**
   - Run static checks, unit/integration tests, and production build:
     ```bash
     pnpm lint && pnpm typecheck && pnpm test && pnpm build
     ```
   - Run isolated E2E verification (`FAMLR_HOME` in `/tmp`, isolated `FAMLR_HERDR_SESSION`):
     ```bash
     .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-l1
     .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web
     .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-v06
     ```

4. **Option A Approval Gate (PR + Verification Report)**
   - Commit the verified changes on the topic branch and open a Pull Request (or prepare the commit diff + verification report).
   - **STOP and ask for Owner approval** before touching the live `~/.famlr` installation or restarting the live daemon.
   - Do **not** automatically create `git tag` or run `npm publish`.

5. **Safe Release & Restart (After Owner Approval)**
   - Run `.agents/skills/famlr-self-iterate/scripts/safe-release-restart.sh` (or `--dry-run` first to preview):
     ```bash
     .agents/skills/famlr-self-iterate/scripts/safe-release-restart.sh --host 0.0.0.0 --port 4310
     ```
   - The script records the previous `HEAD` commit, builds `dist/`, restarts `famlr`, and verifies `famlr doctor` plus `GET /api/overview`. If either check fails, it automatically rolls back to the previous commit, rebuilds, and restarts.

6. **Online Verification**
   - Confirm `famlr status` shows `daemon.running: true` and `web.running: true`, and verify the fixed behavior / telemetry clearance in the live environment.
