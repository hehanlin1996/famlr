# Web Console & Mobile (Poteto-Mode)

`famlr` includes a React + TypeScript + Vite local Web Console served on `http://127.0.0.1:4310` by default (`famlr start` or `famlr web`). It supports instant **English / 简体中文** switching and real-time **SSE** updates.

## Desktop Views

### Board & List View

Track all tickets across `Running`, `Needs Attention`, `Waiting`, and `Completed`, filter by source or Goal, and inspect full ticket timelines, deliverables, and retry/stop controls.

![Web Console Board](/images/web-board-desktop.png)

### Chat View

Chat directly with `famlr-main` with streaming Markdown rendering (tables, code blocks, lists) and multiline input (`Shift+Enter` or `Cmd/Ctrl+Enter` for newlines, `Enter` to send).

![Web Console Chat](/images/web-chat-desktop.png)

### Wiki & Memory Editor

Browse, edit, and Git-commit `IDENTITY.md`, `USER.md`, `MEMORY.md`, and `wiki/goals/*.md` directly from the browser.

![Web Console Wiki](/images/web-wiki-desktop.png)

### Control Plane & Plugin Panels

Adjust runtime `policy` (`maxConcurrentExecutors`, `defaultExecutorDriver`, `acceptMode`), toggle sources, inspect platform runtime metadata (`terminalHost`, `heartbeat`, `terminalInput`), and view custom plugin `webPanels`.

![Web Console Control](/images/web-control-desktop.png)

### Live Herdr Terminals

Stream live agent terminal output via SSE `pane-delta` events. Terminals open with a **Read-Only Lock** by default to prevent accidental keystrokes; unlock explicitly when you want to type directly into a pane.

---

## Mobile Experience (Poteto-Mode)

On mobile viewports (`375×812` and smaller), the sidebar collapses into a slide-out drawer (`#mobile-menu-btn`), cards stay compact without horizontal overflow, and you can unblock `attention` tickets or chat from your phone:

| Mobile Inbox (Attention)                      | Mobile Chat                                 |
| --------------------------------------------- | ------------------------------------------- |
| ![Mobile Inbox](/images/web-mobile-inbox.png) | ![Mobile Chat](/images/web-mobile-chat.png) |
