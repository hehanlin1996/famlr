# Contributing to `famlr`

Thank you for considering contributing to `famlr`! This guide covers local setup, code quality rules, and pull request expectations.

---

## Local Development Setup

### Prerequisites

- **Node.js** `>= 22` (LTS / v24 recommended)
- **pnpm** `>= 9`
- **Herdr** (optional for unit tests, required for real terminal-host integration tests)

### Install & Build

```bash
git clone https://github.com/hehanlin1996/famlr.git
cd famlr
pnpm install
pnpm build
```

This compiles both the TypeScript backend (`tsc` -> `dist/`) and the React/Vite Web frontend (`web/` -> `dist/web/`).

---

## Verification Scripts

Always run checks before opening a PR:

```bash
# Typecheck + build
pnpm build

# ESLint (0 warnings allowed, includes UX checks)
pnpm lint

# Unit tests
pnpm test

# Full check (typecheck + lint + test)
pnpm check

# Privacy check (verifies git identity and tracked files)
node scripts/check-privacy.mjs

# Build the Wiki docs
pnpm docs:build
```

---

## Coding Standards (Strictly Enforced)

1. **Zero ESLint overrides** — Never modify `eslint.config.mjs` to relax, downgrade, or disable rules.
2. **No type/lint escape hatches** — Never add `eslint-disable`, `@ts-ignore`, `@ts-expect-error`, or `as any`.
3. **Small, focused changes** — Keep PRs scoped to a single feature, fix, or documentation improvement.
4. **No hardcoded secrets or internal traces** — Never commit real API tokens, Feishu IDs, or private/corporate domains (`node scripts/check-privacy.mjs` runs as a guardrail).
5. **Web & Mobile UX DoD** — Any change touching `web/`, `src/web/`, or message delivery must pass `pnpm build && pnpm lint` and mobile Web smoke verification (`375x812` viewport, no horizontal overflow, E2E SSE reply rendering).

---

## Pull Request Workflow

1. Fork or branch from `master`.
2. Make your changes and add/update tests in `tests/`.
3. Verify `pnpm check` and `node scripts/check-privacy.mjs` pass.
4. Open a Pull Request with a clear summary of **why** the change is needed and **how** it was verified.
