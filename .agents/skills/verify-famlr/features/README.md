# Famlr verification map

This directory is the maintained source for verifying the user-facing behavior of `famlr`. Read the index before driving the app, then use the matching feature file as the recipe.

## Baseline preconditions

- Compile artifacts with `pnpm build` so `dist/cli/main.js` and `dist/mcp/bin.js` are current.
- Launch an isolated instance via `.agents/skills/verify-famlr/scripts/verify-famlr.sh launch`.
- Use the generated `FAMLR_HOME=/tmp/famlr-verify-<runId>` and `FAMLR_HERDR_SESSION=famlr-verify-<runId>` so concurrent runs never touch `~/.famlr` or `herdr --session famlr`.
- Put `$VERIFY_BIN` ahead of `PATH` so `famlr` and `famlr-mcp` resolve to the compiled artifacts.
- Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh doctor --env "$VERIFY_ENV_FILE"` and require `DOCTOR_OK`.
- Never drive `~/.famlr` or any instance not started by this verification run.

## Driving conventions

- Start every recipe from the baseline state unless its preconditions say otherwise.
- Treat every command as literal. Keep `--home "$FAMLR_HOME"` and quoted flags unchanged.
- For L2 (real Herdr + real Agent) journeys, run `configure-agy` first (defaults to `agy` + `gemini-4-hydrogen-medium`, or override via `VERIFY_DRIVER` / `VERIFY_MODEL`).
- Restore paused policies or toggled sources after a mutation. Do not remove `$EVIDENCE_DIR` during cleanup.

## Proof and skip reporting

- Capture both the command/action and the resulting state, not only the final output.
- CLI proof includes the command, stdout, stderr, and exit code.
- Mutation proof includes a read-only second view of the stored value (`famlr trace --json`, `state.db` query, or `git -C "$FAMLR_HOME/wiki" diff`).
- Record the feature ID and entry point used with every artifact under `$EVIDENCE_DIR`.
- Report an unreachable path with the attempted command and the unmet precondition.
- Do not report a skipped entry point as verified through a different path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order:

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with verify-famlr.sh` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

## Features

- [Init, Daemon, and MCP](./init-daemon-mcp.md) covers isolated `init`, `daemon` lifecycle, `famlr-mcp` stdio JSON-RPC, and `trace`/`logs`.
- [Direct Chat and Wiki](./direct-chat-and-wiki.md) covers `famlr send` direct replies, `wiki/USER.md` persistence, and zero-ticket guarantee.
- [Ticket, Worker, and Drivers](./ticket-worker-and-drivers.md) covers background `Ticket` creation, mid-turn follow-up queueing and delivery, non-blocking concurrent chat, worker isolation, and `v0.4` driver routing/observability.
- [Restart Recovery and Policy Gates](./restart-recovery-and-policy-gates.md) covers `daemon restart` reconciliation and `policy pause/resume/rollback` gating.
- [Sources, Cron, and Feishu](./sources-cron-and-feishu.md) covers `sources` management, `cron` / custom probe triggers, L3a automated `source-feishu` smoke, and L3b manual checklist.
