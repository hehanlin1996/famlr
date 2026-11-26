import fs from 'node:fs'
import path from 'node:path'
import type { Assignment, Candidate, Ticket, TicketInput, Trigger } from '../core/index.ts'
import type { PolicyConfig } from '../store/index.ts'

function readOptionalFile(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf8').trim()
  } catch {
    return ''
  }
}

function renderPolicySection(policy: PolicyConfig): string {
  const lines: string[] = [
    '## Policy & Proactive Rules (from SQLite PolicyConfig)',
    `- paused: ${policy.paused}`,
    `- maxWorkers: ${policy.maxWorkers}`,
    `- defaultMainDriver: ${policy.defaultMainDriver}`,
    `- defaultExecutorDriver: ${policy.defaultExecutorDriver}`,
  ]

  if (policy.quietHours) {
    const tz = policy.quietHours.timezone ? ` (${policy.quietHours.timezone})` : ''
    lines.push(`- quietHours: ${policy.quietHours.start} - ${policy.quietHours.end}${tz}`)
  } else {
    lines.push('- quietHours: none')
  }

  if (policy.rules.length === 0) {
    lines.push('- rules: none')
  } else {
    lines.push('- rules:')
    for (const rule of policy.rules) {
      const status = rule.enabled ? 'enabled' : 'disabled'
      const label = rule.name ? `${rule.id} (${rule.name})` : rule.id
      lines.push(`  - [${status}] ${label}: action=${rule.action}`)
    }
  }

  return lines.join('\n')
}

function renderWikiIdentity(wikiDir: string): string {
  const identity = readOptionalFile(path.join(wikiDir, 'IDENTITY.md'))
  const user = readOptionalFile(path.join(wikiDir, 'USER.md'))
  const memory = readOptionalFile(path.join(wikiDir, 'MEMORY.md'))

  const sections: string[] = []
  if (identity) sections.push(`## Identity\n${identity}`)
  if (user) sections.push(`## Owner\n${user}`)
  if (memory) sections.push(`## Memory\n${memory}`)
  return sections.join('\n\n')
}

function findPromptsDir(): string | undefined {
  let dir = import.meta.dirname
  for (let i = 0; i < 5; i += 1) {
    const candidate = path.join(dir, 'prompts')
    if (fs.existsSync(candidate)) {
      return candidate
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const cwdCandidate = path.resolve(process.cwd(), 'prompts')
  return fs.existsSync(cwdCandidate) ? cwdCandidate : undefined
}

function resolveDefaultPrompt(filename: string, fallback: string, overridePath?: string): string {
  if (overridePath) {
    const custom = readOptionalFile(overridePath)
    if (custom) return custom
  }
  const promptsDir = findPromptsDir()
  const repoPrompt = promptsDir ? readOptionalFile(path.join(promptsDir, filename)) : ''
  return repoPrompt || fallback
}

function renderWorkspacePaths(wikiDir: string, famlrHome?: string): string {
  const home = famlrHome ?? path.dirname(wikiDir)
  return [
    '## Workspace Paths',
    `- wikiDir: ${wikiDir}`,
    `- sourcesDir: ${path.join(home, 'sources')}`,
    `- workflowsDir: ${path.join(home, 'workflows')}`,
  ].join('\n')
}

const DEFAULT_MAIN_FALLBACK = [
  'You are `famlr-main`, the single Assessor & Chief-of-Staff for Famlr.',
  'Evaluate incoming trigger candidates, route via `famlr_route` (with `outcome` or `attachTicketId`) / `famlr_reply`, and keep decisions concise.',
].join('\n')

const DEFAULT_EXECUTOR_FALLBACK = [
  'You are a Famlr Executor worker assigned to a single Ticket.',
  'Read inputs carefully, execute the scoped work, and report progress/results exclusively via `famlr_report`.',
].join('\n')

/**
 * Composes the system prompt for `famlr-main` from `prompts/main.md`, `wikiDir` markdown files,
 * and the live SQLite `PolicyConfig` (single source of truth).
 */
export function composeMainPrompt(
  wikiDir: string,
  policy: PolicyConfig,
  opts?: { basePromptPath?: string; famlrHome?: string },
): string {
  const base = resolveDefaultPrompt('main.md', DEFAULT_MAIN_FALLBACK, opts?.basePromptPath)
  const paths = renderWorkspacePaths(wikiDir, opts?.famlrHome)
  const wiki = renderWikiIdentity(wikiDir)
  const policyText = renderPolicySection(policy)
  return [base, paths, wiki, policyText].filter(Boolean).join('\n\n')
}

/**
 * Composes the system prompt for a ticket Executor from `prompts/executor.md`, `wikiDir` markdown files,
 * ticket scope metadata, and the live SQLite `PolicyConfig`.
 */
export function composeExecutorPrompt(
  wikiDir: string,
  ticket: Ticket,
  policy: PolicyConfig,
  opts?: { basePromptPath?: string; famlrHome?: string },
): string {
  const base = resolveDefaultPrompt('executor.md', DEFAULT_EXECUTOR_FALLBACK, opts?.basePromptPath)
  const paths = renderWorkspacePaths(wikiDir, opts?.famlrHome)
  const wiki = renderWikiIdentity(wikiDir)
  const policyText = renderPolicySection(policy)
  const ticketSection = [
    '## Assigned Ticket',
    `- ticketId: ${ticket.id}`,
    `- slug: ${ticket.slug}`,
    `- title: ${ticket.title}`,
    `- scope: ${ticket.scope}`,
  ].join('\n')
  return [base, ticketSection, paths, wiki, policyText].filter(Boolean).join('\n\n')
}

/**
 * Formats an evaluation candidate envelope for delivery to `famlr-main`.
 */
export function formatCandidateEnvelope(candidate: Candidate, triggers: Trigger[] = []): string {
  const lines: string[] = [
    '[FAMLR CANDIDATE]',
    `evalId: ${candidate.evalId}`,
    `threadKey: ${candidate.threadKey}`,
    `mode: ${candidate.mode}`,
    `deadlineAt: ${candidate.deadlineAt}`,
    `triggerIds: ${candidate.triggerIds.join(', ')}`,
  ]

  if (triggers.length > 0) {
    lines.push('triggers:')
    for (const t of triggers) {
      lines.push(`- [${t.id}] source=${t.source} isOwner=${t.isOwner} at=${t.at}: ${t.text}`)
    }
  }

  lines.push('Use `famlr_route` (with `triggerId` and `outcome` or `attachTicketId`) to decide.')
  return lines.join('\n')
}

/**
 * Formats a ticket assignment & input envelope for delivery to a worker Executor.
 */
export function formatWorkerEnvelope(
  ticket: Ticket,
  assignment: Assignment,
  inputs: TicketInput[],
  recoveryNote?: string,
): string {
  const lines: string[] = [
    '[FAMLR WORKER INPUTS]',
    `ticketId: ${ticket.id}`,
    `assignmentId: ${assignment.id}`,
    `title: ${ticket.title}`,
    `scope: ${ticket.scope}`,
  ]

  if (recoveryNote) {
    lines.push(`recoveryNote: ${recoveryNote}`)
  }

  if (inputs.length > 0) {
    lines.push('inputs:')
    for (const input of inputs) {
      lines.push(`- [${input.id}] kind=${input.kind} isOwner=${input.isOwner} at=${input.at}: ${input.text ?? ''}`)
    }
  }

  lines.push('Report progress or completion via `famlr_report` (do not rely on terminal text for reporting).')
  return lines.join('\n')
}
