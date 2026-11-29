import type { DriverKind } from './types.ts'
import fs from 'node:fs'
import path from 'node:path'

const SKILLS_DIR_NAME = 'skills'
const SKILL_MANIFEST = 'SKILL.md'
const AGENTS_SKILLS_REL = path.join('.agents', SKILLS_DIR_NAME)
const CLAUDE_SKILLS_REL = path.join('.claude', SKILLS_DIR_NAME)
const EXCLUDE_ENTRIES = ['.agents/skills/', '.claude/skills/', '.agents/plugins/famlr/']

function findBundledSkillsDirectory(): string | undefined {
  let current = path.dirname(new URL(import.meta.url).pathname)
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(current, SKILLS_DIR_NAME)
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate
    }
    const parent = path.dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }
  return undefined
}

function collectSkillsFromRoot(rootDirectory: string | undefined, target: Map<string, string>): void {
  if (rootDirectory === undefined || rootDirectory === '' || !fs.existsSync(rootDirectory)) {
    return
  }
  const entries = fs.readdirSync(rootDirectory, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue
    }
    const skillDirectory = path.join(rootDirectory, entry.name)
    if (fs.existsSync(path.join(skillDirectory, SKILL_MANIFEST))) {
      target.set(entry.name, fs.realpathSync(skillDirectory))
    }
  }
}

function resolveGitDirectory(cwd: string): string | undefined {
  const dotGit = path.join(cwd, '.git')
  if (!fs.existsSync(dotGit)) {
    return undefined
  }
  const stat = fs.statSync(dotGit)
  if (stat.isDirectory()) {
    return dotGit
  }
  const content = fs.readFileSync(dotGit, 'utf8').trim()
  if (!content.startsWith('gitdir:')) {
    return undefined
  }
  const rawPath = content.slice('gitdir:'.length).trim()
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath)
}

function ensureGitInfoExclude(cwd: string): void {
  const gitDirectory = resolveGitDirectory(cwd)
  if (gitDirectory === undefined) {
    return
  }
  const infoDirectory = path.join(gitDirectory, 'info')
  fs.mkdirSync(infoDirectory, { recursive: true })
  const excludePath = path.join(infoDirectory, 'exclude')
  const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : ''
  const existingLines = new Set(existing.split(/\r?\n/).map(line => line.trim()))
  const missing = EXCLUDE_ENTRIES.filter(entry => !existingLines.has(entry))
  if (missing.length === 0) {
    return
  }
  const prefix = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`
  fs.writeFileSync(excludePath, `${prefix}${missing.join('\n')}\n`, 'utf8')
}

function syncSkillSymlink(linkPath: string, targetPath: string): void {
  try {
    const stat = fs.lstatSync(linkPath)
    if (!stat.isSymbolicLink()) {
      return
    }
    if (fs.readlinkSync(linkPath) === targetPath) {
      return
    }
    fs.unlinkSync(linkPath)
  }
  catch {
    // Link does not exist yet.
  }
  fs.symlinkSync(targetPath, linkPath, 'dir')
}

function pruneBrokenSymlinks(directory: string): void {
  if (!fs.existsSync(directory)) {
    return
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) {
      continue
    }
    const candidate = path.join(directory, entry.name)
    if (!fs.existsSync(candidate)) {
      fs.unlinkSync(candidate)
    }
  }
}

/**
 * Projects bundled and `<famlrHome>/skills/` skill directories into the agent's
 * native skill discovery directories under `cwd` via symlinks and excludes them
 * from Git status via `.git/info/exclude`.
 */
export function projectRuntimeSkills(options: {
  cwd: string
  famlrHome?: string
  driverKind?: DriverKind
  bundledSkillsDir?: string
}): void {
  const skills = new Map<string, string>()
  collectSkillsFromRoot(options.bundledSkillsDir ?? findBundledSkillsDirectory(), skills)
  if (options.famlrHome !== undefined && options.famlrHome !== '') {
    collectSkillsFromRoot(path.join(options.famlrHome, SKILLS_DIR_NAME), skills)
  }
  if (skills.size === 0) {
    return
  }

  ensureGitInfoExclude(options.cwd)
  const targetRoots = [path.join(options.cwd, AGENTS_SKILLS_REL)]
  if (options.driverKind === undefined || options.driverKind === 'claude') {
    targetRoots.push(path.join(options.cwd, CLAUDE_SKILLS_REL))
  }

  for (const targetRoot of targetRoots) {
    fs.mkdirSync(targetRoot, { recursive: true })
    pruneBrokenSymlinks(targetRoot)
    for (const [name, sourceDirectory] of skills) {
      syncSkillSymlink(path.join(targetRoot, name), sourceDirectory)
    }
  }
}
