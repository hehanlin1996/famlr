# Direct Chat and Wiki

Direct chat and wiki lets a user send a lightweight preference or question via `famlr send`, receive a direct reply from `famlr-main` without creating a background `Ticket`, and persist preferences into `wiki/USER.md`.

## Sub-features

- `direct-reply` answers a simple message via `famlr_decide_candidate({ evalId, triggerId, decision: { kind: 'direct_reply', text } })`.
- `wiki-memory` lets `famlr-main` (when requested in chat) persist user preferences into `$FAMLR_HOME/wiki/USER.md` (rendered under `## Owner (USER.md)`) while preserving `## Repositories`, reads `MEMORY.md` + bundled `skillsDir`, and `renderWikiIndex` surfaces `wiki/projects`, `wiki/people`, `wiki/topics`, and `wiki/goals` slugs.
- `no-ticket` guarantees no row is created in `tickets` for a direct chat.

## How to get to it (user POV)

- Run `famlr --home "$FAMLR_HOME" send "<message>" --thread <id> --wait --timeout 60000`.
- Inspect `famlr --home "$FAMLR_HOME" tickets list` and `famlr --home "$FAMLR_HOME" trace --json`.

## Driving it with verify-famlr.sh

Preconditions:

- `verify-famlr.sh launch`, `doctor`, and `configure-agy` have succeeded.
- `famlr --home "$FAMLR_HOME" tickets list` parses to `total === 0` (`items: []`).

- **Send preference message.** Run `famlr --home "$FAMLR_HOME" send "记住我喜欢先看结论，再看原因。直接回复并更新 USER.md（保留 ## Repositories）。" --thread verify-chat-1 --wait --timeout 60000 >"$EVIDENCE_DIR/direct-reply.txt"`. Exit code is `0` and `$EVIDENCE_DIR/direct-reply.txt` contains a non-empty reply (not `"replies":[]`).
- **Confirm wiki persistence.** Run `cat "$FAMLR_HOME/wiki/USER.md" >"$EVIDENCE_DIR/wiki-user.md"`. The file reflects the new preference and preserves `## Repositories`.
- **Confirm zero tickets.** Run `famlr --home "$FAMLR_HOME" tickets list >"$EVIDENCE_DIR/tickets-after-direct.json"`. Parsed JSON still has `total === 0` and `items` empty.
- **Confirm trace.** Run `famlr --home "$FAMLR_HOME" trace --json >"$EVIDENCE_DIR/direct-trace.json"`. The evaluation decision records `direct_reply`.

## Gotchas

- Always pass `--timeout 60000` (or higher for slow models) so `famlr send --wait` does not hang indefinitely if an agent pane stalls; `famlr send --wait` exits `0` with `"replies":[]` on timeout, so always assert non-empty replies.
- If `agy` is unavailable or unauthenticated in the shell, `herdr` pane logs under `$FAMLR_HOME/logs/` and `herdr --session "$FAMLR_HERDR_SESSION" agent read famlr-main` will show the exact failure; report the unmet precondition rather than mocking L2.
