---
layout: home

hero:
  name: famlr
  text: Always-on Personal Agent & Task Orchestrator
  tagline: Self-hosted (BYOC) control plane that runs mature coding CLIs (claude, codex, agy, traex, pi, dsh) inside persistent Herdr or tmux panes behind a deterministic SQLite Engine.
  image:
    src: /images/hero-architecture.jpg
    alt: famlr Four-Layer Architecture
  actions:
    - theme: brand
      text: Get Started
      link: /guide/getting-started
    - theme: alt
      text: Architecture
      link: /architecture/overview
    - theme: alt
      text: 简体中文
      link: /zh/

features:
  - icon: ⚡
    title: Split-Plane Orchestration
    details: Foreground famlr-main answers quick questions directly while multi-step tasks run in isolated work/<ticket-id> sandboxes without blocking chat.
  - icon: 🔌
    title: 6 Drivers & Pluggable Hosts
    details: Route tickets to claude, codex, agy, traex, pi, or dsh with per-driver models and session --resume across Herdr and tmux backends.
  - icon: 🛡️
    title: Deterministic SQLite Kernel
    details: Deduplicated triggers, durable EffectsQueue and Outbox, 0600 Unix socket bus, scoped bearer tokens, and deterministic fallback replies.
  - icon: 📱
    title: Web Console & Mobile Poteto-Mode
    details: React + Vite dashboard with Kanban Board, Inbox, Goals, streaming Markdown Chat, Wiki editor, and live read-only-locked Herdr terminals.
  - icon: 💬
    title: Feishu, Cron & Watchdog
    details: Native Feishu ingestion via lark-cli, 30m proactive heartbeat with quiet hours, and a built-in telemetry watchdog source.
  - icon: 🧩
    title: ESM Plugin System
    details: Extend famlr with custom sources, drivers, terminal hosts, alert channels, and declarative webPanels via ~/.famlr/plugins.
---

## At a Glance

![famlr Web Console Board](/images/web-board-desktop.png)

```bash
# One-click install (Node >= 24, pnpm, herdr, and famlr/famlr-mcp shims)
curl -fsSL https://raw.githubusercontent.com/hehanlin1996/famlr/master/scripts/install.sh | bash

# Verify environment & start daemon + Web Console
famlr doctor
famlr init --owner-open-id <ou_xxx>
famlr start
```
