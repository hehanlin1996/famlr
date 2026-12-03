import type { DriverKind } from './types.ts'
import fs from 'node:fs'
import path from 'node:path'
import { DriverKindValue } from '../../shared/constants.ts'

const SKILLS_DIR_NAME = 'skills'
const SKILL_MANIFEST = 'SKILL.md'
const AGENTS_DIR_NAME = '.agents'
const AGENTS_SKILLS_REL = path.join(AGENTS_DIR_NAME, SKILLS_DIR_NAME)
const AGENTS_SKILLS_JSON_REL = path.join(AGENTS_DIR_NAME, 'skills.json')
const CLAUDE_SKILLS_REL = path.join('.claude', SKILLS_DIR_NAME)
const EXCLUDE_ENTRIES = ['.agents/skills/', '.agents/skills.json', '.claude/skills/', '.agents/plugins/famlr/', '.pi/']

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

function resolveGitExcludeDirectories(cwd: string): string[] {
  const gitDirectory = resolveGitDirectory(cwd)
  if (gitDirectory === undefined) {
    return []
  }
  const directories = [gitDirectory]
  const commondirFile = path.join(gitDirectory, 'commondir')
  if (fs.existsSync(commondirFile) && fs.statSync(commondirFile).isFile()) {
    const rawCommon = fs.readFileSync(commondirFile, 'utf8').trim()
    if (rawCommon !== '') {
      const commonDirectory = path.resolve(gitDirectory, rawCommon)
      if (!directories.includes(commonDirectory)) {
        directories.push(commonDirectory)
      }
    }
  }
  return directories
}

function writeInfoExcludeEntries(gitDirectory: string): void {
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

export function ensureGitInfoExclude(cwd: string): void {
  for (const gitDirectory of resolveGitExcludeDirectories(cwd)) {
    writeInfoExcludeEntries(gitDirectory)
  }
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

function writeAgentsSkillsJson(cwd: string, roots: string[]): void {
  const agentsDirectory = path.join(cwd, AGENTS_DIR_NAME)
  fs.mkdirSync(agentsDirectory, { recursive: true })
  const payload = {
    entries: roots.map(entryPath => ({ path: entryPath })),
  }
  fs.writeFileSync(path.join(cwd, AGENTS_SKILLS_JSON_REL), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

function resolveRealRoot(directory: string | undefined): string | undefined {
  if (directory === undefined || directory === '' || !fs.existsSync(directory)) {
    return undefined
  }
  return fs.realpathSync(directory)
}

function collectRuntimeSkillState(options: {
  famlrHome?: string
  bundledSkillsDir?: string
}): { skills: Map<string, string>, skillRoots: string[] } {
  const skills = new Map<string, string>()
  const skillRoots: string[] = []
  const bundledRoot = resolveRealRoot(options.bundledSkillsDir ?? findBundledSkillsDirectory())
  if (bundledRoot !== undefined) {
    skillRoots.push(bundledRoot)
    collectSkillsFromRoot(bundledRoot, skills)
  }
  const homeDirectory = options.famlrHome !== undefined && options.famlrHome !== ''
    ? path.join(options.famlrHome, SKILLS_DIR_NAME)
    : undefined
  const homeRoot = resolveRealRoot(homeDirectory)
  if (homeRoot !== undefined && !skillRoots.includes(homeRoot)) {
    skillRoots.push(homeRoot)
    collectSkillsFromRoot(homeRoot, skills)
  }
  return { skills, skillRoots }
}

export interface ProjectRuntimeSkillsOptions {
  cwd: string
  famlrHome?: string
  driverKind?: DriverKind
  bundledSkillsDir?: string
}

/**
 * Projects bundled and `<famlrHome>/skills/` skill directories into the agent's
 * native skill discovery directories under `cwd` via symlinks (and `.agents/skills.json`
 * for `agy`) and excludes them from Git status via `.git/info/exclude`.
 */
export function projectRuntimeSkills(options: ProjectRuntimeSkillsOptions): void {
  const { skills, skillRoots } = collectRuntimeSkillState(options)
  if (skills.size === 0) {
    return
  }

  ensureGitInfoExclude(options.cwd)
  if (options.driverKind === undefined || options.driverKind === DriverKindValue.Agy) {
    writeAgentsSkillsJson(options.cwd, skillRoots)
  }
  const targetRoots = [path.join(options.cwd, AGENTS_SKILLS_REL)]
  if (options.driverKind === undefined || options.driverKind === DriverKindValue.Claude) {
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
