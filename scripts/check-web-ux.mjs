import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const ROOT = process.cwd()

function readUtf8(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8')
}

function extractCssBlock(css, selector) {
  const escaped = selector.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
  const match = new RegExp(String.raw`${escaped}\s*\{([^}]*)\}`).exec(css)
  return match ? match[1] : null
}

const failures = []

// 1. CSS line-clamp guardrails on Kanban and Inbox card text
const css = readUtf8('web/src/styles.css')
for (const selector of ['.card-title', '.card-status', '.inbox-item-title', '.inbox-item-summary']) {
  const block = extractCssBlock(css, selector)
  if (!block || !block.includes('-webkit-line-clamp')) {
    failures.push(`web/src/styles.css: ${selector} must define -webkit-line-clamp to bound card height`)
  }
}

// 2. Board & Inbox cards must use card-format helpers and not leak raw ticketOrigin/scope
const boardView = readUtf8('web/src/views/board-view.tsx')
if (!boardView.includes('formatCardSummary') || !boardView.includes('formatCardTitle') || !boardView.includes('formatSourceLabel')) {
  failures.push('web/src/views/board-view.tsx must use formatCardTitle, formatCardSummary, and formatSourceLabel from card-format.ts')
}
if (boardView.includes('ticketOrigin(') || boardView.includes('ticket.scope')) {
  failures.push('web/src/views/board-view.tsx must not render raw ticketOrigin() or ticket.scope in cards/lists')
}

const inboxView = readUtf8('web/src/views/inbox-view.tsx')
if (!inboxView.includes('formatCardSummary') || !inboxView.includes('formatCardTitle') || !inboxView.includes('formatGoalInboxSummary')) {
  failures.push('web/src/views/inbox-view.tsx must use formatCardTitle, formatCardSummary, and formatGoalInboxSummary from card-format.ts')
}
if (inboxView.includes('ticket.scope')) {
  failures.push('web/src/views/inbox-view.tsx must not render raw ticket.scope')
}

// 3. ChatView must submit non-blocking (wait: false) so replies flow via SSE + outbox drainer
const chatView = readUtf8('web/src/views/chat-view.tsx')
if (!chatView.includes('wait: false')) {
  failures.push('web/src/views/chat-view.tsx must submit POST /api/chat with wait: false')
}

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`Web UX check failed: ${failure}`)
  }
  process.exitCode = 1
}
else {
  process.stdout.write('Web UX check passed: line-clamp, card sanitization, and async chat invariants verified.\n')
}
