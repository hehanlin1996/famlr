import type { Ticket } from '../../core/index.ts'
import type { PolicyConfig } from '../../store/index.ts'
import type { DriverKind } from '../driver.ts'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { logStderr } from '../../core/index.ts'
import { DriverKindValue } from '../../shared/constants.ts'
import { resolveExecutable } from '../../shared/runtime.ts'
import { asDriverKind, resolveMainModel } from '../driver.ts'

const MAIN_AGENT_NAME = 'famlr-main'
const SESSION_LOG_SCOPE = 'session'
const WORKTREE_SUBCOMMAND = 'worktree'

export interface MainLaunchSpec {
  driver: string
  model: string | null
  paneId?: string
  socketPath?: string
  mcpCommand?: string | null
}

export interface MainSpecCheckOptions {
  saved: MainLaunchSpec | undefined
  policy: PolicyConfig
  paneId: string
  runtimeDir: string
  socketPath: string
  mcpCommand?: string
}

export interface WorktreeAssignmentFields {
  id: string
  cwd?: string
  worktreePath?: string
  worktreeRepoPath?: string
  paneId?: string
  sessionId?: string
  driver?: string
}

export interface WorktreeTicketFields {
  id: string
  slug: string
  assignments: WorktreeAssignmentFields[]
  repo?: string
  ended?: { reason: string }
}

export interface ResolvedRepoConfig {
  alias?: string
  repoPath: string
  baseBranch?: string
}

export interface ResolveWorkerWorkspaceOptions {
  ticket: WorktreeTicketFields
  assignment: WorktreeAssignmentFields
  famlrHome: string
  wikiDir: string
}

export interface ResolvedWorkerWorkspace {
  cwd: string
  worktreePath?: string
  worktreeRepoPath?: string
}

export interface PersistPaneFieldsInput {
  paneId: string
  sessionId?: string
  driverName?: DriverKind
  cwd?: string
  worktreePath?: string
  worktreeRepoPath?: string
}

function mainLaunchSpecPath(runtimeDirectory: string): string {
  return path.join(runtimeDirectory, MAIN_AGENT_NAME, 'launch.json')
}

function mainMcpConfigPath(runtimeDirectory: string): string {
  return path.join(runtimeDirectory, MAIN_AGENT_NAME, 'mcp.json')
}

function parseOptionalMcpCommand(value: unknown): string | null | undefined {
  if (typeof value === 'string' || value === null) {
    return value
  }
  return undefined
}

function parseMainLaunchSpecRecord(record: Record<string, unknown>): MainLaunchSpec | undefined {
  if (typeof record.driver !== 'string') {
    return undefined
  }
  return {
    driver: record.driver,
    model: typeof record.model === 'string' ? record.model : null,
    paneId: typeof record.paneId === 'string' ? record.paneId : undefined,
    socketPath: typeof record.socketPath === 'string' ? record.socketPath : undefined,
    mcpCommand: parseOptionalMcpCommand(record.mcpCommand),
  }
}

export function readMainLaunchSpec(runtimeDirectory: string): MainLaunchSpec | undefined {
  const filePath = mainLaunchSpecPath(runtimeDirectory)
  if (!fs.existsSync(filePath)) {
    return undefined
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object') {
      return undefined
    }
    return parseMainLaunchSpecRecord(parsed as Record<string, unknown>)
  }
  catch {
    return undefined
  }
}

export function writeMainLaunchSpec(runtimeDirectory: string, spec: MainLaunchSpec): void {
  const directory = path.join(runtimeDirectory, MAIN_AGENT_NAME)
  fs.mkdirSync(directory, { recursive: true })
  const target = mainLaunchSpecPath(runtimeDirectory)
  const temporaryPath = `${target}.tmp`
  fs.writeFileSync(temporaryPath, JSON.stringify(spec), 'utf8')
  fs.renameSync(temporaryPath, target)
}

function isMainRuntimeMismatched(
  saved: MainLaunchSpec,
  expected: { runtimeDir: string, socketPath: string, mcpCommand?: string },
): boolean {
  if (!fs.existsSync(mainMcpConfigPath(expected.runtimeDir))) {
    return true
  }
  if (saved.socketPath !== undefined && saved.socketPath !== expected.socketPath) {
    return true
  }
  const expectedMcpCommand = expected.mcpCommand ?? null
  return saved.mcpCommand !== undefined && saved.mcpCommand !== expectedMcpCommand
}

export function isMainSpecMismatched(options: MainSpecCheckOptions): boolean {
  const { saved, policy, paneId, runtimeDir, socketPath, mcpCommand } = options
  if (!saved) {
    return true
  }
  const expectedModel = resolveMainModel(policy, asDriverKind(policy.defaultMainDriver) ?? DriverKindValue.Claude) ?? null
  if (saved.driver !== policy.defaultMainDriver || saved.model !== expectedModel) {
    return true
  }
  if (saved.paneId === undefined || saved.paneId !== paneId) {
    return true
  }
  return isMainRuntimeMismatched(saved, { runtimeDir, socketPath, mcpCommand })
}

export function findSavedSessionId(
  ticket: Ticket,
  driverName: DriverKind,
  defaultDriver: DriverKind,
): string | undefined {
  for (let index = ticket.assignments.length - 1; index >= 0; index -= 1) {
    const entry = ticket.assignments[index]
    const entryDriver = asDriverKind(entry.driver ?? defaultDriver) ?? DriverKindValue.Claude
    if (entryDriver !== driverName) {
      continue
    }
    if (entry.sessionId !== undefined && entry.sessionId !== '') {
      return entry.sessionId
    }
  }
  return undefined
}

function stripBackticks(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.startsWith('`') && trimmed.endsWith('`') && trimmed.length >= 2
    ? trimmed.slice(1, -1).trim()
    : trimmed
}

function expandHomePath(rawPath: string): string {
  if (rawPath === '~') {
    return os.homedir()
  }
  if (rawPath.startsWith('~/')) {
    return path.join(os.homedir(), rawPath.slice(2))
  }
  return rawPath
}

function parseBaseBranchSuffix(rightSide: string): { pathPart: string, baseBranch?: string } {
  if (!rightSide.endsWith(')')) {
    return { pathPart: rightSide }
  }
  const openIndex = rightSide.lastIndexOf('(')
  if (openIndex === -1) {
    return { pathPart: rightSide }
  }
  const inner = rightSide.slice(openIndex + 1, -1).trim()
  if (!inner.toLowerCase().startsWith('base:')) {
    return { pathPart: rightSide }
  }
  const branch = stripBackticks(inner.slice('base:'.length))
  return {
    pathPart: rightSide.slice(0, openIndex).trim(),
    ...(branch !== '' && { baseBranch: branch }),
  }
}

function parseRepoBulletLine(line: string): ResolvedRepoConfig | undefined {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith('<!--')) {
    return undefined
  }
  const bulletStripped = trimmed.startsWith('- ') || trimmed.startsWith('* ')
    ? trimmed.slice(2).trim()
    : ''
  if (bulletStripped === '') {
    return undefined
  }
  const colonIndex = bulletStripped.indexOf(':')
  if (colonIndex <= 0) {
    return undefined
  }
  const alias = stripBackticks(bulletStripped.slice(0, colonIndex))
  const { pathPart, baseBranch } = parseBaseBranchSuffix(bulletStripped.slice(colonIndex + 1).trim())
  const repoPath = expandHomePath(stripBackticks(pathPart))
  if (alias === '' || repoPath === '') {
    return undefined
  }
  return { alias, repoPath, ...(baseBranch !== undefined && { baseBranch }) }
}

/**
 * Parses repository alias entries under `## Repositories` in `<wikiDir>/USER.md`.
 */
export function parseWikiRepositories(wikiDirectory: string): ResolvedRepoConfig[] {
  const userMdPath = path.join(wikiDirectory, 'USER.md')
  if (!fs.existsSync(userMdPath)) {
    return []
  }
  let content = ''
  try {
    content = fs.readFileSync(userMdPath, 'utf8')
  }
  catch {
    return []
  }
  const results: ResolvedRepoConfig[] = []
  let isInsideRepoSection = false
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('## ')) {
      isInsideRepoSection = trimmed.slice(3).trim().toLowerCase() === 'repositories'
      continue
    }
    if (!isInsideRepoSection) {
      continue
    }
    const parsed = parseRepoBulletLine(trimmed)
    if (parsed) {
      results.push(parsed)
    }
  }
  return results
}

function isGitRepoRoot(directory: string): boolean {
  try {
    return fs.existsSync(directory)
      && fs.statSync(directory).isDirectory()
      && fs.existsSync(path.join(directory, '.git'))
  }
  catch {
    return false
  }
}

/**
 * Resolves `ticket.repo` either as a direct local Git repository path or an alias in `USER.md`.
 */
export function resolveTicketRepo(
  rawRepo: string,
  wikiDirectory: string,
): ResolvedRepoConfig | undefined {
  const trimmed = rawRepo.trim()
  if (trimmed === '') {
    return undefined
  }
  const expanded = expandHomePath(trimmed)
  if (path.isAbsolute(expanded) && isGitRepoRoot(expanded)) {
    return { repoPath: expanded }
  }
  const aliases = parseWikiRepositories(wikiDirectory)
  const matched = aliases.find(entry => entry.alias === trimmed)
    ?? aliases.find(entry => entry.alias?.toLowerCase() === trimmed.toLowerCase())
  if (matched && isGitRepoRoot(matched.repoPath)) {
    return matched
  }
  const resolvedRelative = path.resolve(expanded)
  if (isGitRepoRoot(resolvedRelative)) {
    return { repoPath: resolvedRelative }
  }
  return undefined
}

export function sanitizeWorktreeSegment(raw: string): string {
  const replaced = raw.replaceAll(/[^\w.-]+/g, '-').replaceAll(/-{2,}/g, '-')
  let start = 0
  let end = replaced.length
  while (start < end && (replaced[start] === '-' || replaced[start] === '.')) {
    start += 1
  }
  while (end > start && (replaced[end - 1] === '-' || replaced[end - 1] === '.')) {
    end -= 1
  }
  const cleaned = replaced.slice(start, end)
  return cleaned || 'ticket'
}

function resolveGitBinary(): string {
  return resolveExecutable('git') ?? 'git'
}

function hasGitReference(gitBin: string, repoPath: string, referenceName: string): boolean {
  try {
    execFileSync(gitBin, ['-C', repoPath, 'rev-parse', '--verify', '--quiet', referenceName], {
      stdio: 'ignore',
    })
    return true
  }
  catch {
    return false
  }
}

interface EnsureGitWorktreeOptions {
  famlrHome: string
  ticketId: string
  slug: string
  repoPath: string
  baseBranch?: string
}

function ensureTicketGitWorktree(options: EnsureGitWorktreeOptions): string {
  const { famlrHome, ticketId, slug, repoPath, baseBranch } = options
  const safeSegment = sanitizeWorktreeSegment(`${ticketId}-${slug}`)
  const worktreePath = path.join(famlrHome, 'worktrees', safeSegment)
  if (isGitRepoRoot(worktreePath)) {
    return worktreePath
  }
  const gitBin = resolveGitBinary()
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true })
  try {
    execFileSync(gitBin, ['-C', repoPath, WORKTREE_SUBCOMMAND, 'prune'], { stdio: 'ignore' })
  }
  catch {
    // Ignore prune warnings before creating worktree.
  }

  const branchName = `famlr/${safeSegment}`
  if (hasGitReference(gitBin, repoPath, `refs/heads/${branchName}`)) {
    execFileSync(gitBin, ['-C', repoPath, WORKTREE_SUBCOMMAND, 'add', worktreePath, branchName], {
      stdio: 'ignore',
    })
    return worktreePath
  }

  const commandArguments = ['-C', repoPath, WORKTREE_SUBCOMMAND, 'add', '-b', branchName, worktreePath]
  if (baseBranch !== undefined && baseBranch !== '' && hasGitReference(gitBin, repoPath, baseBranch)) {
    commandArguments.push(baseBranch)
  }
  execFileSync(gitBin, commandArguments, { stdio: 'ignore' })
  return worktreePath
}

function findExistingTicketWorktree(
  ticket: WorktreeTicketFields,
  assignment: WorktreeAssignmentFields,
): ResolvedWorkerWorkspace | undefined {
  const candidates = [assignment, ...ticket.assignments.toReversed()]
  for (const item of candidates) {
    if (item.worktreePath !== undefined && item.worktreePath !== '' && isGitRepoRoot(item.worktreePath)) {
      return {
        cwd: item.worktreePath,
        worktreePath: item.worktreePath,
        worktreeRepoPath: item.worktreeRepoPath,
      }
    }
  }
  return undefined
}

function tryProvisionRepoWorktree(
  ticket: WorktreeTicketFields,
  famlrHome: string,
  wikiDirectory: string,
): ResolvedWorkerWorkspace | undefined {
  const rawRepo = ticket.repo?.trim() ?? ''
  if (rawRepo === '') {
    return undefined
  }
  const resolvedRepo = resolveTicketRepo(rawRepo, wikiDirectory)
  if (!resolvedRepo) {
    logStderr(SESSION_LOG_SCOPE, 'worktree.repo_unresolved', { ticketId: ticket.id, repo: rawRepo })
    return undefined
  }
  try {
    const worktreePath = ensureTicketGitWorktree({
      famlrHome,
      ticketId: ticket.id,
      slug: ticket.slug,
      repoPath: resolvedRepo.repoPath,
      baseBranch: resolvedRepo.baseBranch,
    })
    return { cwd: worktreePath, worktreePath, worktreeRepoPath: resolvedRepo.repoPath }
  }
  catch (error) {
    logStderr(SESSION_LOG_SCOPE, 'worktree.create_failed', {
      ticketId: ticket.id,
      repo: rawRepo,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

/**
 * Resolves (and creates if `ticket.repo` is configured) the worker `cwd` and managed worktree paths.
 */
export function resolveWorkerWorkspace(options: ResolveWorkerWorkspaceOptions): ResolvedWorkerWorkspace {
  const { ticket, assignment, famlrHome, wikiDir } = options
  const existingWorktree = findExistingTicketWorktree(ticket, assignment)
  if (existingWorktree) {
    return existingWorktree
  }
  const provisioned = tryProvisionRepoWorktree(ticket, famlrHome, wikiDir)
  if (provisioned) {
    return provisioned
  }
  const cwd = assignment.cwd ?? path.join(famlrHome, 'work', `${ticket.id}-${ticket.slug}`)
  fs.mkdirSync(cwd, { recursive: true })
  return { cwd }
}

function assignOptionalStringField<K extends 'sessionId' | 'cwd' | 'worktreePath' | 'worktreeRepoPath'>(
  target: WorktreeAssignmentFields,
  field: K,
  value: string | undefined,
): void {
  if (value !== undefined && value !== '') {
    target[field] = value
  }
}

export function applyPersistedPaneFields(
  target: WorktreeAssignmentFields,
  pane: PersistPaneFieldsInput,
): void {
  target.paneId = pane.paneId
  if (target.driver === undefined && pane.driverName !== undefined) {
    target.driver = pane.driverName
  }
  assignOptionalStringField(target, 'sessionId', pane.sessionId)
  assignOptionalStringField(target, 'cwd', pane.cwd)
  assignOptionalStringField(target, 'worktreePath', pane.worktreePath)
  assignOptionalStringField(target, 'worktreeRepoPath', pane.worktreeRepoPath)
}

function isExistingNonEmptyPath(candidate: string | undefined): candidate is string {
  return candidate !== undefined && candidate !== '' && fs.existsSync(candidate)
}

function resolveCleanupRepoPath(
  assignmentRepoPath: string | undefined,
  ticketRepo: string | undefined,
  wikiDirectory: string,
): string | undefined {
  if (isExistingNonEmptyPath(assignmentRepoPath)) {
    return assignmentRepoPath
  }
  const resolved = ticketRepo === undefined ? undefined : resolveTicketRepo(ticketRepo, wikiDirectory)?.repoPath
  return isExistingNonEmptyPath(resolved) ? resolved : undefined
}

function resolveCleanupTargetPaths(
  ticket: WorktreeTicketFields,
  wikiDirectory: string,
): { worktreePath: string, repoPath: string } | undefined {
  const assignmentWithWorktree = ticket.assignments.findLast(item => isExistingNonEmptyPath(item.worktreePath))
  const worktreePath = assignmentWithWorktree?.worktreePath
  if (worktreePath === undefined || worktreePath === '') {
    return undefined
  }
  const repoPath = resolveCleanupRepoPath(assignmentWithWorktree?.worktreeRepoPath, ticket.repo, wikiDirectory)
  return repoPath === undefined ? undefined : { worktreePath, repoPath }
}

/**
 * Removes a managed `git worktree` when an ended ticket's worktree has clean `git status --porcelain`.
 */
export function cleanupEndedTicketWorktree(
  ticket: WorktreeTicketFields | undefined,
  wikiDirectory: string,
): void {
  if (!ticket || ticket.ended === undefined) {
    return
  }
  const targets = resolveCleanupTargetPaths(ticket, wikiDirectory)
  if (!targets) {
    return
  }
  const gitBin = resolveGitBinary()
  try {
    const porcelain = execFileSync(gitBin, ['-C', targets.worktreePath, 'status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    if (porcelain.trim() !== '') {
      logStderr(SESSION_LOG_SCOPE, 'worktree.keep_dirty', { ticketId: ticket.id, worktreePath: targets.worktreePath })
      return
    }
    execFileSync(gitBin, ['-C', targets.repoPath, WORKTREE_SUBCOMMAND, 'remove', targets.worktreePath], {
      stdio: 'ignore',
    })
  }
  catch (error) {
    logStderr(SESSION_LOG_SCOPE, 'worktree.remove_failed', {
      ticketId: ticket.id,
      worktreePath: targets.worktreePath,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
