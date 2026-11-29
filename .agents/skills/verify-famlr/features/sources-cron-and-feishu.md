# Sources, Cron, and Feishu

Sources, cron, telemetry, and Feishu lets a user list, inspect, enable, disable, and view logs of event sources (`local`, `cron`, `telemetry`, `feishu`), test automated Feishu ingestion via a mock `lark-cli` shim (L3a), exercise `telemetry` and `proactive-heartbeat` (`smoke-v06`), and run an optional manual real Feishu bot check (L3b).

## Sub-features

- `sources-cli` lists, shows, enables, disables, and reads logs for registered sources.
- `feishu-l3a-automated` restarts the isolated daemon with `feishu` enabled (`topicPollIntervalMs: 0`) and a mock `lark-cli` shim, verifying `[feishu] ws.ready` handshake, owner text + `<20MB` pre-downloaded image (`cwd` isolated) + `>=20MB` `pendingDownload` file ingestion with `--profile`-aware `downloadHint` + `sourceMeta`, and bot self-echo filtering (while unit/E2E suites also cover startup backfill, `topicPollWatermarks`, raw-JSON suppression, and `_rawAttachmentLookup` raw message fallback).
- `feishu-l3b-manual` verifies real Feishu client messaging, emoji reactions (`OnIt`/`DONE`), and owner-only card callbacks on demand.
- `cron-and-telemetry` seeds `memory-upkeep` (`0 2 * * *` + attachment pruning), `proactive-heartbeat`, dynamic `at` wakeups (`scheduleWaitingWakeup`), and 0-token `probeCommand` gating (`famlr internal source-cron`), plus the `telemetry` watchdog (`famlr internal source-telemetry`, `smoke-v06`).

## How to get to it (user POV)

- Run `famlr --home "$FAMLR_HOME" sources <list | show <id> | enable <id> | disable <id> | logs <id>>`.
- Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-l3a-feishu --env "$VERIFY_ENV_FILE"`.
- Run `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-v06 --env "$VERIFY_ENV_FILE"`.

## Driving it with verify-famlr.sh

Preconditions:

- `verify-famlr.sh launch` and `doctor` have succeeded.

- **Run L3a automated Feishu smoke.** Execute `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-l3a-feishu --env "$VERIFY_ENV_FILE"`. Exit code is `0` and stdout prints `SMOKE_L3A_FEISHU_OK`.
- **Inspect L3a proof.** Check `$EVIDENCE_DIR/l3a/feishu-source.log` for `[feishu] ws.ready` and `$EVIDENCE_DIR/l3a/feishu-triggers.json` for `l3a feishu smoke` (owner), pre-downloaded `img_l3a_1` (`localPath`), `file_l3a_big_1` (`pendingDownload: true`), and absence of `bot self echo`.
- **Optional L3b manual real Feishu check.** Only when modifying real Feishu OpenAPI / `lark-cli` integration: initialize an isolated home with `--enable-feishu --owner-open-id <your_open_id>`, start daemon, send a DM to the bot in Feishu, verify reply + reactions + `famlr --home "$FAMLR_HOME" sources logs feishu`, then run `cleanup`.

## Gotchas

- `smoke-l3a-feishu` temporarily places a mock `lark-cli` in `$VERIFY_BIN` and disables `feishu` on exit; never run L3a against `~/.famlr`.
- L3b requires a live Feishu app long-connection subscription and manual user interaction, so it is never required for unattended agent iteration loops.
