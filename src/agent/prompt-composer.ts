import type { Assignment, Candidate, Ticket, TicketInput, Trigger, TriggerAttachment } from '../core/index.ts'
import type { PolicyConfig, SourceRecord } from '../store/index.ts'
import type { DriverKind } from './driver.ts'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { DriverKindValue } from '../shared/constants.ts'
import { asRecord, optionalNonEmptyString } from '../shared/json.ts'
import { renderSourcePromptSummary } from '../shared/source-adapters.ts'
import { asDriverKind, resolveAvailableExecutorDrivers, resolveExecutorModel, resolveMainModel } from './driver.ts'

export interface RecentTicketSummary {
  id: string
  slug: string
  status: string
  title: string
}

export interface ComposeMainPromptOptions {
  basePromptPath?: string
  famlrHome?: string
  sources?: SourceRecord[]
  installedDrivers?: ReadonlySet<DriverKind>
}

export interface ComposeExecutorPromptOptions {
  basePromptPath?: string
  famlrHome?: string
  sources?: SourceRecord[]
}

export interface FormatCandidateEnvelopeOptions {
  availableDrivers?: readonly DriverKind[]
  recentTickets?: readonly RecentTicketSummary[]
}

interface ExecutorTicketFields {
  id: string
  slug: string
  title: string
  scope: string
  repo?: string
}

function readOptionalFile(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf8').trim()
  }
  catch {
    return ''
  }
}

function stripLeadingH1(content: string): string {
  if (!/^#\s/.test(content)) {
    return content
  }
  const newlineIndex = content.indexOf('\n')
  return newlineIndex === -1 ? '' : content.slice(newlineIndex + 1).trim()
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

function renderSourcePolicies(sourcePolicies: PolicyConfig['sourcePolicies']): string[] {
  const entries = Object.entries(sourcePolicies)
  if (entries.length === 0) {
    return ['- sourcePolicies: default (owner only, unlisted ignored)']
  }
  const lines = ['- sourcePolicies:']
  for (const [source, policy] of entries) {
    lines.push(
      `  - ${source}: allowedActors=[${policy.allowedActors.join(', ')}], allowedBots=[${policy.allowedBots.join(', ')}], admissionRows=${Object.keys(policy.admission).length}`,
    )
  }
  return lines
}

function renderEnabledSourceSummaries(sources?: SourceRecord[]): string[] {
  if (!sources || sources.length === 0) {
    return []
  }
  const lines: string[] = []
  for (const source of sources) {
    if (!source.enabled) {
      continue
    }
    lines.push(...renderSourcePromptSummary(source))
  }
  return lines
}

function formatDriverLine(kind: DriverKind, policy: PolicyConfig, isDefault: boolean): string {
  const config = policy.executorDrivers?.[kind]
  const tags: string[] = []
  if (isDefault) {
    tags.push('default')
  }
  if (config?.defaultModel !== undefined && config.defaultModel !== '') {
    tags.push(`defaultModel=${config.defaultModel}`)
  }
  const tagSuffix = tags.length > 0 ? ` (${tags.join(', ')})` : ''
  const descSuffix = config?.description !== undefined && config.description !== '' ? `: ${config.description}` : ''
  return `- ${kind}${tagSuffix}${descSuffix}`
}

function renderAvailableExecutorDrivers(
  policy: PolicyConfig,
  installedDrivers?: ReadonlySet<DriverKind>,
): string[] {
  if (installedDrivers === undefined) {
    return []
  }
  const available = resolveAvailableExecutorDrivers(policy, installedDrivers)
  const defaultDriver = asDriverKind(policy.defaultExecutorDriver) ?? DriverKindValue.Claude
  const lines = ['### Available Executor Drivers']
  if (available.length === 0) {
    lines.push('- none (no enabled and installed executor drivers)')
  }
  else {
    for (const kind of available) {
      lines.push(formatDriverLine(kind, policy, kind === defaultDriver))
    }
  }
  if (!available.includes(defaultDriver)) {
    const reason = policy.executorDrivers?.[defaultDriver]?.enabled === false ? 'disabled' : 'not installed'
    lines.push(`- defaultExecutorDriver \`${defaultDriver}\` is (${reason})`)
  }
  return lines
}

function renderPolicySection(
  policy: PolicyConfig,
  sources?: SourceRecord[],
  installedDrivers?: ReadonlySet<DriverKind>,
): string {
  const mainKind = asDriverKind(policy.defaultMainDriver)
  const executorKind = asDriverKind(policy.defaultExecutorDriver)
  const mainModel = mainKind ? resolveMainModel(policy, mainKind) : policy.defaultMainModel
  const executorModel = executorKind ? resolveExecutorModel(policy, executorKind) : policy.defaultExecutorModel
  const lines: string[] = [
    '## Policy & Proactive Rules (from SQLite PolicyConfig)',
    `- paused: ${policy.paused}`,
    `- acceptMode: ${policy.acceptMode}`,
    `- maxWorkers: ${policy.maxWorkers}`,
    `- defaultMainDriver: ${policy.defaultMainDriver}`,
    ...(mainModel === undefined ? [] : [`- defaultMainModel: ${mainModel}`]),
    `- defaultExecutorDriver: ${policy.defaultExecutorDriver}`,
    ...(executorModel === undefined ? [] : [`- defaultExecutorModel: ${executorModel}`]),
    renderQuietHours(policy.quietHours),
    ...renderSourcePolicies(policy.sourcePolicies),
    ...renderEnabledSourceSummaries(sources),
    ...renderPolicyRules(policy.rules),
    ...renderAvailableExecutorDrivers(policy, installedDrivers),
  ]

  return lines.join('\n')
}

function listWikiSlugs(directoryPath: string): string[] {
  try {
    const entries = fs.readdirSync(directoryPath, { withFileTypes: true })
    const slugs: string[] = []
    for (const entry of entries) {
      if (entry.name.startsWith('.') || !entry.name.endsWith('.md')) {
        continue
      }
      if (entry.isFile() || entry.isSymbolicLink()) {
        slugs.push(entry.name.slice(0, -3))
      }
    }
    return slugs.toSorted((left, right) => left.localeCompare(right))
  }
  catch {
    return []
  }
}

/**
 * Scans `<wikiDir>/wiki/{projects,people,topics,goals}` for existing markdown pages
 * and renders a compact index so agents reuse existing slugs instead of creating duplicates.
 */
export function renderWikiIndex(wikiDirectory: string): string {
  const categories = ['projects', 'people', 'topics', 'goals'] as const
  const entries = categories
    .map(category => ({ category, slugs: listWikiSlugs(path.join(wikiDirectory, 'wiki', category)) }))
    .filter(entry => entry.slugs.length > 0)
  if (entries.length === 0) {
    return ''
  }
  return [
    '## Wiki Index',
    ...entries.map(entry => `- ${entry.category}: ${entry.slugs.join(', ')}`),
  ].join('\n')
}

function renderWikiIdentity(wikiDirectory: string): string {
  const identity = stripLeadingH1(readOptionalFile(path.join(wikiDirectory, 'IDENTITY.md')))
  const user = stripLeadingH1(readOptionalFile(path.join(wikiDirectory, 'USER.md')))
  const memory = stripLeadingH1(readOptionalFile(path.join(wikiDirectory, 'MEMORY.md')))

  const sections: string[] = []
  if (identity)
    sections.push(`## Identity\n${identity}`)
  if (user)
    sections.push(`## Owner (USER.md)\n${user}`)
  if (memory)
    sections.push(`## Memory\n${memory}`)
  return sections.join('\n\n')
}

function findPackageAssetDirectory(directoryName: string): string | undefined {
  let directory = import.meta.dirname
  for (let index = 0; index < 5; index += 1) {
    const candidate = path.join(directory, directoryName)
    if (fs.existsSync(candidate)) {
      return candidate
    }
    const parent = path.dirname(directory)
    if (parent === directory)
      break
    directory = parent
  }
  const cwdCandidate = path.resolve(process.cwd(), directoryName)
  return fs.existsSync(cwdCandidate) ? cwdCandidate : undefined
}

function resolveDefaultPrompt(filename: string, fallback: string, overridePath?: string): string {
  if (overridePath !== undefined && overridePath !== '') {
    const custom = readOptionalFile(overridePath)
    if (custom)
      return custom
  }
  const promptsDirectory = findPackageAssetDirectory('prompts')
  const repoPrompt = promptsDirectory === undefined ? '' : readOptionalFile(path.join(promptsDirectory, filename))
  return repoPrompt || fallback
}

function renderWorkspacePaths(wikiDirectory: string, famlrHome?: string): string {
  const home = famlrHome ?? path.dirname(wikiDirectory)
  const skillsDirectory = findPackageAssetDirectory('skills')
  return [
    '## Workspace Paths',
    `- wikiDir: ${wikiDirectory}`,
    `- sourcesDir: ${path.join(home, 'sources')}`,
    ...(skillsDirectory === undefined ? [] : [`- skillsDir: ${skillsDirectory}`]),
  ].join('\n')
}

const DEFAULT_MAIN_FALLBACK = [
  'You are `famlr-main`, the single Assessor & Chief-of-Staff for Famlr.',
  'Evaluate incoming trigger candidates, route via `famlr_decide_candidate` / `famlr_reply`, and keep decisions concise.',
].join('\n')

const DEFAULT_EXECUTOR_FALLBACK = [
  'You are a Famlr Executor worker assigned to a single Ticket.',
  'Read inputs carefully, execute the scoped work, and report completion/progress via `famlr_complete` / `famlr_progress`.',
].join('\n')

/**
 * Composes the system prompt for `famlr-main` from `prompts/main.md`, `wikiDir` markdown files,
 * and the live SQLite `PolicyConfig` (single source of truth).
 */
export function composeMainPrompt(
  wikiDirectory: string,
  policy: PolicyConfig,
  options?: ComposeMainPromptOptions,
): string {
  const base = resolveDefaultPrompt('main.md', DEFAULT_MAIN_FALLBACK, options?.basePromptPath)
  const paths = renderWorkspacePaths(wikiDirectory, options?.famlrHome)
  const wiki = renderWikiIdentity(wikiDirectory)
  const wikiIndex = renderWikiIndex(wikiDirectory)
  const policyText = renderPolicySection(policy, options?.sources, options?.installedDrivers)
  return [base, paths, wiki, wikiIndex, policyText].filter(Boolean).join('\n\n')
}

/**
 * Composes the lean system prompt for a ticket Executor from `prompts/executor.md`,
 * ticket scope metadata, and `wikiDir` markdown files (without main admission policy noise).
 */
export function composeExecutorPrompt(
  wikiDirectory: string,
  ticket: Ticket,
  ...rest: [policy?: PolicyConfig, options?: ComposeExecutorPromptOptions]
): string {
  const options = rest[1]
  const ticketView: ExecutorTicketFields = ticket
  const base = resolveDefaultPrompt('executor.md', DEFAULT_EXECUTOR_FALLBACK, options?.basePromptPath)
  const paths = renderWorkspacePaths(wikiDirectory, options?.famlrHome)
  const wiki = renderWikiIdentity(wikiDirectory)
  const wikiIndex = renderWikiIndex(wikiDirectory)
  const ticketSection = [
    '## Assigned Ticket',
    `- ticketId: ${ticketView.id}`,
    `- slug: ${ticketView.slug}`,
    `- title: ${ticketView.title}`,
    `- scope: ${ticketView.scope}`,
    ...(ticketView.repo !== undefined && ticketView.repo !== '' ? [`- repo: ${ticketView.repo}`] : []),
  ].join('\n')
  return [base, ticketSection, paths, wiki, wikiIndex].filter(Boolean).join('\n\n')
}

function optionalFiniteNumber(record: Record<string, unknown>, field: string): number | undefined {
  const value = record[field]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function hasAnyAttachmentField(attachment: TriggerAttachment): boolean {
  return attachment.kind !== undefined
    || attachment.fileName !== undefined
    || attachment.localPath !== undefined
    || attachment.downloadHint !== undefined
    || attachment.pendingDownload !== undefined
    || attachment.sourceMeta !== undefined
}

function parseAttachmentRecord(item: unknown): TriggerAttachment | undefined {
  const record = asRecord(item)
  if (!record) {
    return undefined
  }
  const attachment: TriggerAttachment = {
    kind: optionalNonEmptyString(record, 'kind') ?? optionalNonEmptyString(record, 'resourceType'),
    fileName: optionalNonEmptyString(record, 'fileName'),
    sizeBytes: optionalFiniteNumber(record, 'sizeBytes'),
    localPath: optionalNonEmptyString(record, 'localPath'),
    pendingDownload: typeof record.pendingDownload === 'boolean' ? record.pendingDownload : undefined,
    downloadHint: optionalNonEmptyString(record, 'downloadHint'),
    downloadError: optionalNonEmptyString(record, 'downloadError'),
    sourceMeta: asRecord(record.sourceMeta),
  }
  return hasAnyAttachmentField(attachment) ? attachment : undefined
}

function extractMetaAttachments(meta?: Record<string, unknown>): TriggerAttachment[] {
  const raw = meta?.attachments
  if (!Array.isArray(raw)) {
    return []
  }
  const attachments: TriggerAttachment[] = []
  for (const item of raw) {
    const parsed = parseAttachmentRecord(item)
    if (parsed) {
      attachments.push(parsed)
    }
  }
  return attachments
}

function formatAttachmentLine(attachment: TriggerAttachment): string {
  const kind = attachment.kind ?? 'file'
  const label = attachment.fileName ?? 'attachment'
  const sizePart = attachment.sizeBytes === undefined ? '' : ` (${attachment.sizeBytes}B)`
  if (attachment.localPath !== undefined && attachment.localPath !== '') {
    return `[${kind}] ${label}${sizePart}: localPath=${attachment.localPath} (use read_file)`
  }
  if (attachment.downloadHint !== undefined && attachment.downloadHint !== '') {
    return `[${kind}] ${label}${sizePart}: pendingDownload=true (run: ${attachment.downloadHint})`
  }
  const errorPart = attachment.downloadError !== undefined && attachment.downloadError !== ''
    ? ` error=${attachment.downloadError}`
    : ''
  return `[${kind}] ${label}${sizePart}: pendingDownload=true${errorPart}`
}

function renderCandidateTriggerLines(trigger: Trigger): string[] {
  const details = [
    `source=${trigger.source}`,
    `isOwner=${trigger.isOwner}`,
    `human=${trigger.human ?? true}`,
    ...(trigger.addressed === undefined ? [] : [`addressed=${trigger.addressed}`]),
    ...(trigger.scope === undefined ? [] : [`scope=${trigger.scope}`]),
    `at=${trigger.at}`,
  ].join(' ')
  const lines = [`- [${trigger.id}] ${details}: ${trigger.text}`]
  for (const attachment of extractMetaAttachments(trigger.meta)) {
    lines.push(`  attachment ${formatAttachmentLine(attachment)}`)
  }
  return lines
}

function renderRecentTicketLines(recentTickets?: readonly RecentTicketSummary[]): string[] {
  if (!recentTickets || recentTickets.length === 0) {
    return []
  }
  return [
    'recentTickets:',
    ...recentTickets.map(item => `- ${item.id} | ${item.slug} | ${item.status} | ${item.title}`),
  ]
}

/**
 * Formats an evaluation candidate envelope for delivery to `famlr-main`.
 */
export function formatCandidateEnvelope(
  candidate: Candidate,
  triggers: Trigger[] = [],
  options?: FormatCandidateEnvelopeOptions,
): string {
  const lines: string[] = [
    '[FAMLR CANDIDATE]',
    `evalId: ${candidate.evalId}`,
    `threadKey: ${candidate.threadKey}`,
    `mode: ${candidate.mode}`,
    `deadlineAt: ${candidate.deadlineAt}`,
    `triggerIds: ${candidate.triggerIds.join(', ')}`,
    ...(options?.availableDrivers === undefined
      ? []
      : [`availableDrivers: ${options.availableDrivers.length > 0 ? options.availableDrivers.join(', ') : 'none'}`]),
    ...renderRecentTicketLines(options?.recentTickets),
  ]

  if (triggers.length > 0) {
    lines.push('triggers:')
    for (const trigger of triggers) {
      lines.push(...renderCandidateTriggerLines(trigger))
    }
  }

  lines.push('Use `famlr_decide_candidate` (with `evalId`, `triggerId`, and `decision`) to route.')
  return lines.join('\n')
}

function formatScalarMetadataValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value === '' ? undefined : value
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  if (typeof value === 'boolean') {
    return String(value)
  }
  return undefined
}

function collectMetadataEntries(record: Record<string, unknown>, keys: readonly string[]): string[] {
  const lines: string[] = []
  for (const field of keys) {
    const formatted = formatScalarMetadataValue(record[field])
    if (formatted !== undefined) {
      lines.push(`${field}: ${formatted}`)
    }
  }
  return lines
}

function resolveMetadataKeys(triggerMeta: Record<string, unknown>, explicitContext: unknown): string[] {
  const rawKeys = Array.isArray(explicitContext)
    ? explicitContext.filter((k): k is string => typeof k === 'string' && k !== '')
    : Object.keys(triggerMeta)
  return rawKeys.filter(field => !field.startsWith('_') && field !== 'attachments' && field !== 'contextFields')
}

function renderContextMetadata(triggerMeta?: Record<string, unknown>): string[] {
  if (!triggerMeta) {
    return []
  }
  const explicitContextRecord = asRecord(triggerMeta.contextFields)
  const lines = explicitContextRecord
    ? collectMetadataEntries(explicitContextRecord, Object.keys(explicitContextRecord))
    : collectMetadataEntries(triggerMeta, resolveMetadataKeys(triggerMeta, triggerMeta.contextFields))
  return lines.length === 0 ? [] : ['[Context Metadata]', ...lines]
}

/**
 * Formats a ticket assignment & input envelope for delivery to a worker Executor.
 */
export function formatWorkerEnvelope(
  ticket: Ticket,
  assignment: Assignment,
  ...rest: [inputs: TicketInput[], recoveryNote?: string, triggerMeta?: Record<string, unknown>]
): string {
  const [inputs, recoveryNote, triggerMeta] = rest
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

  lines.push(...renderContextMetadata(triggerMeta))

  const attachments = extractMetaAttachments(triggerMeta)
  if (attachments.length > 0) {
    lines.push('attachments:')
    for (const attachment of attachments) {
      lines.push(`- ${formatAttachmentLine(attachment)}`)
    }
  }

  if (inputs.length > 0) {
    lines.push('inputs:')
    for (const input of inputs) {
      lines.push(`- [${input.id}] kind=${input.kind} isOwner=${input.isOwner} at=${input.at}: ${input.text ?? ''}`)
    }
  }

  lines.push('Close your turn via `famlr_complete` or `famlr_progress` (or hand back unrelated inputs via `famlr_handback`; never rely on terminal text).')
  return lines.join('\n')
}
