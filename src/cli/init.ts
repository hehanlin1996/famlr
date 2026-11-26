import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDefaultCronSourceRecord } from '../sources/cron.ts'
import { createDefaultFeishuSourceRecord } from '../sources/feishu.ts'
import { openSqliteStore, PolicyConfigSchema, type SourceRecord } from '../store/index.ts'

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

function defaultHomeDir(): string {
  return process.env.FAMLR_HOME ?? path.join(os.homedir(), '.famlr')
}

function writeIfMissing(filePath: string, content: string): void {
  if (!fs.existsSync(filePath)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, content, 'utf8')
  }
}

function probeBinary(bin: string): boolean {
  try {
    execFileSync('which', [bin], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function initWikiGitRepo(wikiDir: string, nowIso: string): void {
  const datePart = nowIso.slice(0, 10)
  writeIfMissing(
    path.join(wikiDir, 'IDENTITY.md'),
    '# Identity\n\nI am Famlr, your personal assistant and task coordinator.\n',
  )
  writeIfMissing(
    path.join(wikiDir, 'USER.md'),
    '# User\n\nOwner preferences and working context.\n',
  )
  writeIfMissing(
    path.join(wikiDir, 'MEMORY.md'),
    '# Memory\n\nDurable facts and long-term notes.\n',
  )
  writeIfMissing(
    path.join(wikiDir, 'memory', `${datePart}.md`),
    `# ${datePart}\n\n- Initialized Famlr memory log.\n`,
  )
  writeIfMissing(path.join(wikiDir, 'wiki', 'projects', '.gitkeep'), '')
  writeIfMissing(path.join(wikiDir, 'wiki', 'people', '.gitkeep'), '')
  writeIfMissing(path.join(wikiDir, 'wiki', 'topics', '.gitkeep'), '')
  writeIfMissing(
    path.join(wikiDir, 'wiki', 'preferences.md'),
    '# Preferences\n\nCommunication and workflow preferences.\n',
  )

  if (!fs.existsSync(path.join(wikiDir, '.git'))) {
    execFileSync('git', ['init'], { cwd: wikiDir, stdio: 'ignore' })
  }

  try {
    execFileSync('git', ['config', 'user.name'], { cwd: wikiDir, stdio: 'ignore' })
  } catch {
    execFileSync('git', ['config', 'user.name', 'Famlr'], { cwd: wikiDir, stdio: 'ignore' })
  }
  try {
    execFileSync('git', ['config', 'user.email'], { cwd: wikiDir, stdio: 'ignore' })
  } catch {
    execFileSync('git', ['config', 'user.email', 'famlr@local'], { cwd: wikiDir, stdio: 'ignore' })
  }

  execFileSync('git', ['add', '-A'], { cwd: wikiDir, stdio: 'ignore' })
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: wikiDir, encoding: 'utf8' })
  if (status.trim().length > 0) {
    execFileSync('git', ['commit', '-m', 'chore: initialize famlr wiki'], {
      cwd: wikiDir,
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

/**
 * Bootstraps `~/.famlr` directories, Git-backed `wiki/`, binary probes, and initial `state.db`
 * (`Policy` rev 1 + `local`, `cron`, and `feishu` `Source` records).
 */
export async function initFamlrHome(
  homeDir: string = defaultHomeDir(),
  opts: InitFamlrHomeOptions = {},
): Promise<InitFamlrHomeResult> {
  const famlrHome = path.resolve(homeDir)
  const wikiDir = path.join(famlrHome, 'wiki')
  const dbPath = path.join(famlrHome, 'state.db')
  const nowIso = (opts.now ?? (() => new Date().toISOString()))()

  for (const rel of [
    'logs/sources',
    'runtime',
    'wiki',
    'sources',
    'workflows',
    'work',
  ]) {
    fs.mkdirSync(path.join(famlrHome, rel), { recursive: true })
  }

  initWikiGitRepo(wikiDir, nowIso)

  const probes: Record<string, boolean> =
    opts.probeBins === false
      ? {}
      : {
          herdr: probeBinary('herdr'),
          claude: probeBinary('claude'),
          codex: probeBinary('codex'),
          'lark-cli': probeBinary('lark-cli'),
        }

  const store = openSqliteStore(dbPath)
  try {
    let policyEntry = store.policyVersions.current()
    if (!policyEntry) {
      const initialPolicy = PolicyConfigSchema.parse({
        ownerOpenId: opts.ownerOpenId ?? '',
      })
      policyEntry = store.policyVersions.save(initialPolicy, 'init')
    } else if (opts.ownerOpenId && policyEntry.value.ownerOpenId !== opts.ownerOpenId) {
      policyEntry = store.policyVersions.save(
        { ...policyEntry.value, ownerOpenId: opts.ownerOpenId },
        'init',
      )
    }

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
      enabled: opts.enableFeishu !== undefined ? opts.enableFeishu : baseFeishu.enabled,
      config: opts.ownerOpenId
        ? { ...baseFeishu.config, ownerOpenId: opts.ownerOpenId }
        : baseFeishu.config,
    }
    if (!existingFeishu || opts.enableFeishu !== undefined || opts.ownerOpenId) {
      store.sources.save(nextFeishu)
    }

    return {
      famlrHome,
      wikiDir,
      dbPath,
      policyRevision: policyEntry.revision,
      sources: store.sources.list().map((s) => s.id),
      probes,
    }
  } finally {
    store.close()
  }
}
