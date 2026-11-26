import type { SourceRecord } from '../store/index.ts'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { createDefaultCronSourceRecord } from '../sources/cron.ts'
import { createDefaultFeishuSourceRecord } from '../sources/feishu.ts'
import { openSqliteStore, PolicyConfigSchema } from '../store/index.ts'

export interface InitFamlrHomeOptions {
  ownerOpenId?: string
  enableFeishu?: boolean
  probeBins?: boolean
  now?: () => string
}

export interface InitFamlrHomeResult {
  famlrHome: string
  wikiDir: string
  dbPath: string
  policyRevision: number
  sources: string[]
  probes: Record<string, boolean>
}

function defaultHomeDirectory(): string {
  return process.env.FAMLR_HOME ?? path.join(os.homedir(), '.famlr')
}

function writeIfMissing(filePath: string, content: string): void {
  if (fs.existsSync(filePath)) {
    return
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

function resolveExecutable(command: string): string | undefined {
  const pathValue = process.env.PATH ?? ''
  for (const directory of pathValue.split(path.delimiter)) {
    if (directory === '') {
      continue
    }
    const candidate = path.join(directory, command)
    if (fs.existsSync(candidate)) {
      return candidate
    }
  }
  return undefined
}

function hasBinary(bin: string): boolean {
  return resolveExecutable(bin) !== undefined
}

function initWikiGitRepo(wikiDirectory: string, nowIso: string): void {
  const datePart = nowIso.slice(0, 10)
  writeIfMissing(
    path.join(wikiDirectory, 'IDENTITY.md'),
    '# Identity\n\nI am Famlr, your personal assistant and task coordinator.\n',
  )
  writeIfMissing(
    path.join(wikiDirectory, 'USER.md'),
    '# User\n\nOwner preferences and working context.\n',
  )
  writeIfMissing(
    path.join(wikiDirectory, 'MEMORY.md'),
    '# Memory\n\nDurable facts and long-term notes.\n',
  )
  writeIfMissing(
    path.join(wikiDirectory, 'memory', `${datePart}.md`),
    `# ${datePart}\n\n- Initialized Famlr memory log.\n`,
  )
  writeIfMissing(path.join(wikiDirectory, 'wiki', 'projects', '.gitkeep'), '')
  writeIfMissing(path.join(wikiDirectory, 'wiki', 'people', '.gitkeep'), '')
  writeIfMissing(path.join(wikiDirectory, 'wiki', 'topics', '.gitkeep'), '')
  writeIfMissing(
    path.join(wikiDirectory, 'wiki', 'preferences.md'),
    '# Preferences\n\nCommunication and workflow preferences.\n',
  )

  const gitBin = resolveExecutable('git')
  if (gitBin === undefined) {
    throw new Error('git executable not found in PATH')
  }

  if (!fs.existsSync(path.join(wikiDirectory, '.git'))) {
    execFileSync(gitBin, ['init'], { cwd: wikiDirectory, stdio: 'ignore' })
  }

  try {
    execFileSync(gitBin, ['config', 'user.name'], { cwd: wikiDirectory, stdio: 'ignore' })
  }
  catch {
    execFileSync(gitBin, ['config', 'user.name', 'Famlr'], { cwd: wikiDirectory, stdio: 'ignore' })
  }
  try {
    execFileSync(gitBin, ['config', 'user.email'], { cwd: wikiDirectory, stdio: 'ignore' })
  }
  catch {
    execFileSync(gitBin, ['config', 'user.email', 'famlr@local'], { cwd: wikiDirectory, stdio: 'ignore' })
  }

  execFileSync(gitBin, ['add', '-A'], { cwd: wikiDirectory, stdio: 'ignore' })
  const status = execFileSync(gitBin, ['status', '--porcelain'], { cwd: wikiDirectory, encoding: 'utf8' })
  if (status.trim().length > 0) {
    execFileSync(gitBin, ['commit', '-m', 'chore: initialize famlr wiki'], {
      cwd: wikiDirectory,
      stdio: 'ignore',
    })
  }
}

export function createDefaultLocalSourceRecord(): SourceRecord {
  return {
    id: 'local',
    title: 'Built-in Local CLI',
    kind: 'builtin',
    command: '',
    mode: 'auto',
    config: {},
    enabled: true,
  }
}

function probeBinaries(shouldProbe: boolean): Record<string, boolean> {
  if (!shouldProbe) {
    return {}
  }
  return {
    'herdr': hasBinary('herdr'),
    'claude': hasBinary('claude'),
    'codex': hasBinary('codex'),
    'agy': hasBinary('agy'),
    'lark-cli': hasBinary('lark-cli'),
  }
}

function seedPolicyVersion(
  store: ReturnType<typeof openSqliteStore>,
  ownerOpenId: string | undefined,
): number {
  let policyEntry = store.policyVersions.current()
  if (!policyEntry) {
    const initialPolicy = PolicyConfigSchema.parse({
      ownerOpenId: ownerOpenId ?? '',
    })
    policyEntry = store.policyVersions.save(initialPolicy, 'init')
  }
  else if (ownerOpenId !== undefined && policyEntry.value.ownerOpenId !== ownerOpenId) {
    policyEntry = store.policyVersions.save(
      { ...policyEntry.value, ownerOpenId },
      'init',
    )
  }
  return policyEntry.revision
}

function seedSources(
  store: ReturnType<typeof openSqliteStore>,
  options: InitFamlrHomeOptions,
  ownerOpenId: string | undefined,
): void {
  if (!store.sources.get('local')) {
    store.sources.save(createDefaultLocalSourceRecord())
  }
  if (!store.sources.get('cron')) {
    store.sources.save(createDefaultCronSourceRecord())
  }

  const existingFeishu = store.sources.get('feishu')
  const baseFeishu = existingFeishu ?? createDefaultFeishuSourceRecord()
  const nextFeishu: SourceRecord = {
    ...baseFeishu,
    enabled: options.enableFeishu ?? baseFeishu.enabled,
    config: ownerOpenId === undefined
      ? baseFeishu.config
      : { ...baseFeishu.config, ownerOpenId },
  }
  const hasFeishuOverrides = options.enableFeishu !== undefined || ownerOpenId !== undefined
  if (!existingFeishu || hasFeishuOverrides) {
    store.sources.save(nextFeishu)
  }
}

function seedInitialStore(
  databasePath: string,
  options: InitFamlrHomeOptions,
): { policyRevision: number, sources: string[] } {
  const ownerOpenId = options.ownerOpenId !== undefined && options.ownerOpenId !== ''
    ? options.ownerOpenId
    : undefined
  const store = openSqliteStore(databasePath)
  try {
    const policyRevision = seedPolicyVersion(store, ownerOpenId)
    seedSources(store, options, ownerOpenId)

    return {
      policyRevision,
      sources: store.sources.list().map(s => s.id),
    }
  }
  finally {
    store.close()
  }
}

/**
 * Bootstraps `~/.famlr` directories, Git-backed `wiki/`, binary probes, and initial `state.db`
 * (`Policy` rev 1 + `local`, `cron`, and `feishu` `Source` records).
 */
export async function initFamlrHome(
  homeDirectory: string = defaultHomeDirectory(),
  options: InitFamlrHomeOptions = {},
): Promise<InitFamlrHomeResult> {
  const famlrHome = path.resolve(homeDirectory)
  const wikiDirectory = path.join(famlrHome, 'wiki')
  const databasePath = path.join(famlrHome, 'state.db')
  const nowIso = (options.now ?? (() => new Date().toISOString()))()

  for (const relativeDirectory of [
    'logs/sources',
    'runtime',
    'wiki',
    'sources',
    'workflows',
    'work',
  ]) {
    fs.mkdirSync(path.join(famlrHome, relativeDirectory), { recursive: true })
  }

  initWikiGitRepo(wikiDirectory, nowIso)
  const probes = probeBinaries(options.probeBins !== false)
  const seeded = seedInitialStore(databasePath, options)

  return {
    famlrHome,
    wikiDir: wikiDirectory,
    dbPath: databasePath,
    policyRevision: seeded.policyRevision,
    sources: seeded.sources,
    probes,
  }
}
