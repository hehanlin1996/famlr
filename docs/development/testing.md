# Testing & Verification

`famlr` uses **Vitest** for unit/integration suites and an isolated-environment shell runner (`.agents/skills/verify-famlr/scripts/verify-famlr.sh`) for end-to-end verification against real compiled artifacts.

---

## Test Suites

| Command                  | Scope                                        | Notes                                                                  |
| :----------------------- | :------------------------------------------- | :--------------------------------------------------------------------- |
| `pnpm test`              | Unit & integration tests (`tests/*.test.ts`) | Uses SQLite in temp directories & `NullTerminalHost` where appropriate |
| `pnpm test:coverage`     | Unit tests with V8 coverage report           | Outputs to `coverage/`                                                 |
| `pnpm test:e2e:coverage` | E2E coverage runner                          | Covers daemon, bus, and MCP flows                                      |
| `pnpm check`             | `typecheck` + `lint` + `test`                | Standard pre-merge gate                                                |

---

## Isolated End-to-End Verification (`verify-famlr`)

Never test experimental builds against your live `~/.famlr` home directory. Instead, use isolated `FAMLR_HOME` and `FAMLR_HERDR_SESSION` environments via `.agents/skills/verify-famlr/scripts/verify-famlr.sh`:

1. **Compile first**: `pnpm build` so `dist/` and `dist/web/` reflect your latest edits.
2. **Provision isolated environment**: initializes a temporary `FAMLR_HOME` and `herdr` session.
3. **Run targeted smoke checks**:
   - `smoke-web-mobile` — Opens the Web Console in headless Chromium at `375x812` mobile viewport, checks zero horizontal overflow, enforces card height/length/redaction rules, tests real message send -> SSE reply rendering, and saves screenshots (`mobile-*.png`).
   - Daemon + `famlr-mcp` + driver dispatch checks.
4. **Cleanup**: run `cleanup` to tear down the temporary daemon, `herdr` session, and temp directory.

---

## Static UX & Privacy Guardrails

- **`pnpm lint`** runs ESLint across TypeScript/TSX sources **plus** `scripts/check-web-ux.mjs` to catch mobile layout regressions and prohibited CSS/UX patterns.
- **`node scripts/check-privacy.mjs`** verifies that `git config user.name`/`user.email` are non-corporate and scans all tracked files (`git ls-files`) for leaked internal domains, usernames, or real IDs.
