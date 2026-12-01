---
name: famlr-self-iterate
description: Closed-loop self-iteration workflow for Famlr bug fixes (including telemetry watchdog alerts) and new features, with Option A PR approval gate and safe-release-restart rollback protection.
---

# Famlr Self-Iteration Skill

Use this skill when Famlr receives a `telemetry` watchdog anomaly, a user bug report, or a feature enhancement request targeting Famlr itself.

## Closed-Loop Workflow

1. **Intake & Reproduce**
   - Read the `telemetry` trigger payload (`meta.anomalies`, `meta.fingerprints`) or user problem statement.
   - Check relevant logs (`famlr logs --lines 100`) and SQLite state, and write or locate a minimal reproduction test under the matching domain folder in `tests/` (`tests/e2e/` is strictly reserved for real HTTP/Unix-socket/SQLite E2E flows without `setMockFetch`).
   - Never modify `~/.famlr` or live sessions during reproduction.

2. **Plan & Implement on a Branch**
   - Create a dedicated topic branch (`git checkout -b fix/<slug>` or `feat/<slug>`).
   - Implement the fix or feature cleanly following `AGENTS.md` (no `eslint-disable`, no `@ts-ignore`, no `as any`, no `as unknown as`, no module-level `vi.mock`, no `eslint.config.mjs` relaxation).
   - Keep architecture and contract boundaries intact (`src/web/routes.ts` mandatory `responseSchema`, `web/src/api.ts` Zod-validated `apiFetch`, `src/web/` pure Bus proxy, `src/store/` pure SQLite, `src/shared/` acyclic leaf DTOs & schemas).

3. **Full Local Verification (Isolated)**
   - Build compiled artifacts first, then run typecheck, full lint + contract + split unit/E2E coverage gates, and compiled-artifact CI smoke:
     ```bash
     pnpm build && pnpm typecheck && pnpm lint && bash scripts/ci-smoke.sh
     ```
   - Run isolated verification (`FAMLR_HOME` in temporary storage, isolated `FAMLR_HERDR_SESSION`):
     ```bash
     .agents/skills/verify-famlr/scripts/verify-famlr.sh launch
     .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-l1 --env <verify.env>
     .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web --env <verify.env>
     .agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-v06 --env <verify.env>
     .agents/skills/verify-famlr/scripts/verify-famlr.sh cleanup --env <verify.env>
     ```

4. **Option A Approval Gate (PR + Verification Report)**
   - Commit the verified changes on the topic branch and open a Pull Request (or prepare the commit diff + verification report).
   - **STOP and ask for Owner approval** before touching the live `~/.famlr` installation or restarting the live daemon.
   - Do **not** automatically create `git tag` or run `npm publish`.

5. **Safe Release & Restart (After Owner Approval)**
   - Run `skills/famlr-self-iterate/scripts/safe-release-restart.sh` (`--dry-run` first to preview). Loopback binds work out of the box; non-loopback binds (`--host 0.0.0.0`) require `--auth-token`, `FAMLR_WEB_TOKEN`, or `web.authToken` in `famlr.config.json`:
     ```bash
     skills/famlr-self-iterate/scripts/safe-release-restart.sh --host 127.0.0.1 --port 4310
     # Or for non-loopback LAN/Tailscale exposure with configured Web token:
     FAMLR_WEB_TOKEN="<owner-secret>" skills/famlr-self-iterate/scripts/safe-release-restart.sh --host 0.0.0.0 --port 4310
     ```
   - The script pre-validates non-loopback auth configuration, records `HEAD`, builds `dist/`, restarts `famlr`, and verifies `famlr doctor` plus authenticated `GET /api/overview` (`Authorization: Bearer <token>` when configured). On failure, it automatically rolls back to the previous commit, rebuilds, and restarts.

6. **Online Verification**
   - Confirm `famlr status` shows `daemon.running: true` and `web.running: true`, and verify the fixed behavior / telemetry clearance in the live environment.
