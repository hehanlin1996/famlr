import type { Assignment, Candidate, Ticket, TicketInput, Trigger } from '../core/index.ts'
import type { PolicyConfig } from '../store/index.ts'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

function readOptionalFile(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf8').trim()
  }
  catch {
    return ''
  }
}

function renderQuietHours(quietHours: PolicyConfig['quietHours']): string {
  if (!quietHours) {
    return '- quietHours: none'
  }
  const tz = quietHours.timezone !== undefined && quietHours.timezone !== '' ? ` (${quietHours.timezone})` : ''
  return `- quietHours: ${quietHours.start} - ${quietHours.end}${tz}`
}

function renderPolicyRules(rules: PolicyConfig['rules']): string[] {
  if (rules.length === 0) {
    return ['- rules: none']
  }
  const lines = ['- rules:']
  for (const rule of rules) {
    const status = rule.enabled ? 'enabled' : 'disabled'
    const label = rule.name !== undefined && rule.name !== '' ? `${rule.id} (${rule.name})` : rule.id
    lines.push(`  - [${status}] ${label}: action=${rule.action}`)
  }
  return lines
}

function renderPolicySection(policy: PolicyConfig): string {
  const lines: string[] = [
    '## Policy & Proactive Rules (from SQLite PolicyConfig)',
    `- paused: ${policy.paused}`,
    `- maxWorkers: ${policy.maxWorkers}`,
    `- defaultMainDriver: ${policy.defaultMainDriver}`,
    `- defaultExecutorDriver: ${policy.defaultExecutorDriver}`,
    renderQuietHours(policy.quietHours),
    ...renderPolicyRules(policy.rules),
  ]

  return lines.join('\n')
}

function renderWikiIdentity(wikiDirectory: string): string {
  const identity = readOptionalFile(path.join(wikiDirectory, 'IDENTITY.md'))
  const user = readOptionalFile(path.join(wikiDirectory, 'USER.md'))
  const memory = readOptionalFile(path.join(wikiDirectory, 'MEMORY.md'))

  const sections: string[] = []
  if (identity)
    sections.push(`## Identity\n${identity}`)
  if (user)
    sections.push(`## Owner\n${user}`)
  if (memory)
    sections.push(`## Memory\n${memory}`)
  return sections.join('\n\n')
}

function findPromptsDirectory(): string | undefined {
  let directory = import.meta.dirname
  for (let index = 0; index < 5; index += 1) {
    const candidate = path.join(directory, 'prompts')
    if (fs.existsSync(candidate)) {
      return candidate
    }
    const parent = path.dirname(directory)
    if (parent === directory)
      break
    directory = parent
  }
  const cwdCandidate = path.resolve(process.cwd(), 'prompts')
  return fs.existsSync(cwdCandidate) ? cwdCandidate : undefined
}

function resolveDefaultPrompt(filename: string, fallback: string, overridePath?: string): string {
  if (overridePath !== undefined && overridePath !== '') {
    const custom = readOptionalFile(overridePath)
    if (custom)
      return custom
  }
  const promptsDirectory = findPromptsDirectory()
  const repoPrompt = promptsDirectory === undefined ? '' : readOptionalFile(path.join(promptsDirectory, filename))
  return repoPrompt || fallback
}

function renderWorkspacePaths(wikiDirectory: string, famlrHome?: string): string {
  const home = famlrHome ?? path.dirname(wikiDirectory)
  return [
    '## Workspace Paths',
    `- wikiDir: ${wikiDirectory}`,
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
  wikiDirectory: string,
  policy: PolicyConfig,
  options?: { basePromptPath?: string, famlrHome?: string },
): string {
  const base = resolveDefaultPrompt('main.md', DEFAULT_MAIN_FALLBACK, options?.basePromptPath)
  const paths = renderWorkspacePaths(wikiDirectory, options?.famlrHome)
  const wiki = renderWikiIdentity(wikiDirectory)
  const policyText = renderPolicySection(policy)
  return [base, paths, wiki, policyText].filter(Boolean).join('\n\n')
}

/**
 * Composes the system prompt for a ticket Executor from `prompts/executor.md`, `wikiDir` markdown files,
 * ticket scope metadata, and the live SQLite `PolicyConfig`.
 */
export function composeExecutorPrompt(
  wikiDirectory: string,
  ticket: Ticket,
  ...rest: [policy: PolicyConfig, options?: { basePromptPath?: string, famlrHome?: string }]
): string {
  const [policy, options] = rest
  const base = resolveDefaultPrompt('executor.md', DEFAULT_EXECUTOR_FALLBACK, options?.basePromptPath)
  const paths = renderWorkspacePaths(wikiDirectory, options?.famlrHome)
  const wiki = renderWikiIdentity(wikiDirectory)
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
  ...rest: [inputs: TicketInput[], recoveryNote?: string]
): string {
  const [inputs, recoveryNote] = rest
  const lines: string[] = [
    '[FAMLR WORKER INPUTS]',
    `ticketId: ${ticket.id}`,
    `assignmentId: ${assignment.id}`,
    `title: ${ticket.title}`,
    `scope: ${ticket.scope}`,
  ]

  if (recoveryNote !== undefined && recoveryNote !== '') {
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
