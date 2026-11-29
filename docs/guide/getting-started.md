# Getting Started

`famlr` runs on your own machine or cloud VM (BYOC — Bring Your Own Compute) and orchestrates your existing coding agent CLIs.

## Prerequisites

- **OS**: Linux or macOS
- **Node.js**: `>= 24.0.0` (uses built-in `node:sqlite`)
- **pnpm**: package manager
- **Terminal Multiplexer**: [`herdr`](https://github.com/hehanlin1996/famlr) (default) or `tmux` on `PATH`
- **Coding Agent CLI** (at least one on `PATH`): `claude`, `codex`, `agy`, `traex`, `pi`, or `dsh`
- **Optional**: `lark-cli` (authenticated) for Feishu integration

## Installation

### Option 1: One-Click Installer (Recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/hehanlin1996/famlr/master/scripts/install.sh | bash
```

Or from a local clone:

```bash
./scripts/install.sh
```

The installer checks/installs Node.js >= 24, `pnpm`, `herdr`, builds `dist/`, and links `famlr` and `famlr-mcp` into `~/.local/bin`.

### Option 2: From Source

```bash
git clone https://github.com/hehanlin1996/famlr.git
cd famlr
pnpm install
pnpm build
```

## Verify Environment (`famlr doctor`)

Run `famlr doctor` to inspect core dependencies, installed agent drivers, and workspace health:

```bash
famlr doctor
# Machine-readable JSON output:
famlr doctor --json
```

## Initialize Workspace (`famlr init`)

Initialize `~/.famlr` (or pass `--home <dir>` for an isolated instance):

```bash
# Local / Web-only setup
famlr init --owner-open-id <ou_xxx>

# With Feishu long-connection enabled
famlr init --owner-open-id <ou_xxx> --enable-feishu --lark-profile <profile>
```

This creates:

- `~/.famlr/state.db` (SQLite WAL store)
- `~/.famlr/famlr.config.json` (static infrastructure config)
- `~/.famlr/wiki/` (Git-backed `IDENTITY.md`, `USER.md`, `MEMORY.md`, `memory/`, `goals/`)

## Start & Send Your First Message

```bash
# Start both the daemon and Web Console (default http://127.0.0.1:4310)
famlr start

# Check unified service status
famlr status

# Send a direct message to famlr-main
famlr send "Remember that I prefer concise conclusions first." --thread chat-1

# Dispatch a background task
famlr send "Audit API error handling in /workspace/demo/app and summarize findings." --thread chat-1
```

## Next Steps

- Understand how `famlr-main` and workers collaborate in [Core Concepts](/guide/concepts).
- Explore the [Web Console & Mobile UI](/guide/web-console).
- Set up [Feishu, Cron Heartbeat & Telemetry](/guide/sources).
