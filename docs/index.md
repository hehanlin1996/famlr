---
layout: home

hero:
  name: famlr
  text: A True Personal Agent Running on Your Own Machine
  tagline: Not another cloud black-box chatbox—an always-on, self-hosted partner built on Codex & Claude Code that reuses all your AGENTS.md + Skills, runs Main-Worker async tickets, tracks long-term Goals, and keeps every memory on your own disk.
  image:
    src: /images/hero-architecture.jpg
    alt: famlr Personal Agent Architecture
  actions:
    - theme: brand
      text: Get Started
      link: /guide/getting-started
    - theme: alt
      text: Feishu Scenarios
      link: /guide/feishu
    - theme: alt
      text: 简体中文
      link: /zh/

features:
  - icon: 1️⃣
    title: Built on Codex / Claude Code — 100% Asset Reuse
    details: Drives your local claude, codex, and other coding CLIs directly—inheriting all existing AGENTS.md rules and accumulated Skills with zero migration cost.
  - icon: 2️⃣
    title: Main-Worker Async Orchestration
    details: Foreground Main responds in seconds while multi-step requests become Tickets for isolated background Workers—chat, follow up, or add tasks without blocking.
  - icon: 3️⃣
    title: Tickets + Long-Term Goals
    details: Track every concrete task via Ticket lifecycles and keep multi-day, multi-week Goals moving forward with a 30-minute proactive heartbeat—never "chat and forget".
  - icon: 4️⃣
    title: Feishu Group Dispatch + Web Board
    details: Mention @famlr or drop error screenshots in Feishu DMs or engineering groups with owner-only approval cards, and monitor every ticket and terminal on the Web Board.
  - icon: 5️⃣
    title: All Memory Lives on Your Machine
    details: Preferences, decisions, and long-term context are persisted into a local Git-backed Markdown Personal Wiki and SQLite store—transparent, inspectable, and rollback-safe.
  - icon: 🧩
    title: Deterministic Kernel & ESM Plugins
    details: Deduplicated triggers, durable outbox, 0600 Unix socket bus, scoped tokens, and extensible ESM plugins across Herdr and tmux backends.
---

## Product Demo Video

<video controls playsinline preload="metadata" poster="/images/hero-architecture.jpg" style="width: 100%; border-radius: 12px; box-shadow: 0 12px 32px rgba(15, 23, 42, 0.14);">
  <source src="/videos/famlr-promo.mp4" type="video/mp4" />
</video>

## Why famlr?

Most AI tools are either **cloud black-box chatboxes** that forget everything across sessions, or **terminal loops** that block you the moment a multi-step coding task starts running. `famlr` bridges both worlds on your own machine:

![Main-Worker Split-Plane Orchestration](/images/concept-orchestration.jpg)

### Dispatch in Feishu Groups, Track Everything on the Web Board

Mention `@famlr` directly in team Feishu chats, confirm risky actions via **Owner-Only** interactive cards, and watch every ticket, goal, and live terminal pane from the Web Console:

![Feishu Group Collaboration](/images/feishu-group-collab.jpg)

![famlr Web Console Board](/images/web-board-desktop.png)

## Quick Start

```bash
# One-click install (Node >= 24, pnpm, herdr, and famlr/famlr-mcp shims)
curl -fsSL https://raw.githubusercontent.com/hehanlin1996/famlr/master/scripts/install.sh | bash

# Verify environment & start daemon + Web Console
famlr doctor
famlr init --owner-open-id <ou_xxx> --enable-feishu
famlr start
```
