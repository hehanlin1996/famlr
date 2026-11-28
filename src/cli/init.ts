import type { SourceRecord } from '../store/index.ts'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { loadFamlrConfig, seedDefaultFamlrConfig } from '../config/index.ts'
import { BuiltinSourceId } from '../shared/constants.ts'
import { resolveExecutable, resolveFamlrHome } from '../shared/runtime.ts'
import { createDefaultCronSourceRecord } from '../sources/cron.ts'
import { createDefaultFeishuSourceRecord } from '../sources/feishu.ts'
import { createDefaultTelemetrySourceRecord } from '../sources/telemetry/index.ts'
import { openSqliteStore, PolicyConfigSchema } from '../store/index.ts'

export interface InitFamlrHomeOptions {
  ownerOpenId?: string
  enableFeishu?: boolean
  larkCliProfile?: string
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
  return resolveFamlrHome()
}

function writeIfMissing(filePath: string, content: string): void {
  if (fs.existsSync(filePath)) {
    return
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

function hasBinary(bin: string): boolean {
  return resolveExecutable(bin) !== undefined
}

const DEFAULT_USER_MD = [
  '# User',
  '',
  'Owner preferences and working context.',
  '',
  '## Repositories',
  '',
  '<!-- Map short aliases to local Git repository paths and default base branches, e.g.: -->',
  '<!-- - `famlr`: `/path/to/famlr` (base: `master`) -->',
  '',
].join('\n')

function initWikiGitRepo(wikiDirectory: string, nowIso: string): void {
  const datePart = nowIso.slice(0, 10)
  writeIfMissing(
    path.join(wikiDirectory, 'IDENTITY.md'),
    '# Identity\n\nI am Famlr, your personal assistant and task coordinator.\n',
  )
  writeIfMissing(
    path.join(wikiDirectory, 'USER.md'),
    DEFAULT_USER_MD,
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
  writeIfMissing(path.join(wikiDirectory, 'wiki', 'goals', '.gitkeep'), '')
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
  const gitUserEmailKey = 'user.email'
  try {
    execFileSync(gitBin, ['config', gitUserEmailKey], { cwd: wikiDirectory, stdio: 'ignore' })
  }
  catch {
    execFileSync(gitBin, ['config', gitUserEmailKey, 'famlr@local'], { cwd: wikiDirectory, stdio: 'ignore' })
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

interface ProbedFeishuIdentity {
  ownerOpenId?: string
  botOpenId?: string
}

function runLarkJsonProbe(
  larkBin: string,
  profile: string | undefined,
  arguments_: string[],
): Record<string, unknown> | undefined {
  try {
    const profileArguments = profile !== undefined && profile !== '' ? ['--profile', profile] : []
    const stdout = execFileSync(larkBin, [...profileArguments, ...arguments_], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const parsed = JSON.parse(stdout) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  }
  catch {
    return undefined
  }
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function probeOwnerFromAuthStatus(larkBin: string, profile: string | undefined): string | undefined {
  const authData = runLarkJsonProbe(larkBin, profile, ['auth', 'status'])
  const user = authData?.user as Record<string, unknown> | undefined
  return readNonEmptyString(user?.openId)
    ?? readNonEmptyString(user?.open_id)
    ?? readNonEmptyString(authData?.open_id)
}

function probeBotFromInfo(larkBin: string, profile: string | undefined): string | undefined {
  const botData = runLarkJsonProbe(larkBin, profile, ['api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot'])
  const nestedData = botData?.data as Record<string, unknown> | undefined
  const botRecord = (botData?.bot ?? nestedData?.bot ?? botData) as Record<string, unknown> | undefined
  return readNonEmptyString(botRecord?.open_id)
}

function probeFeishuIdentity(options: InitFamlrHomeOptions): ProbedFeishuIdentity {
  if (options.enableFeishu !== true || options.probeBins === false) {
    return {}
  }
  const larkBin = resolveExecutable('lark-cli')
  if (larkBin === undefined) {
    return {}
  }
  const ownerOpenId = readNonEmptyString(options.ownerOpenId)
    ?? probeOwnerFromAuthStatus(larkBin, options.larkCliProfile)
  const botOpenId = probeBotFromInfo(larkBin, options.larkCliProfile)
  return { ownerOpenId, botOpenId }
}

function buildFeishuConfigPatch(
  options: InitFamlrHomeOptions,
  identity: ProbedFeishuIdentity,
): Record<string, unknown> {
  const profile = readNonEmptyString(options.larkCliProfile)
  return {
    ...(identity.ownerOpenId !== undefined && { ownerOpenId: identity.ownerOpenId }),
    ...(identity.botOpenId !== undefined && { botOpenId: identity.botOpenId }),
    ...(profile !== undefined && { larkCliProfile: profile }),
  }
}

function seedSources(
  store: ReturnType<typeof openSqliteStore>,
  options: InitFamlrHomeOptions,
  identity: ProbedFeishuIdentity & { famlrHome: string },
): void {
  if (!store.sources.get('local')) {
    store.sources.save(createDefaultLocalSourceRecord())
  }
  if (!store.sources.get('cron')) {
    const famlrConfig = loadFamlrConfig(identity.famlrHome)
    store.sources.save(createDefaultCronSourceRecord(famlrConfig.heartbeat))
  }
  if (!store.sources.get(BuiltinSourceId.Telemetry)) {
    store.sources.save(createDefaultTelemetrySourceRecord())
  }

  const existingFeishu = store.sources.get('feishu')
  const baseFeishu = existingFeishu ?? createDefaultFeishuSourceRecord()
  const configPatch = buildFeishuConfigPatch(options, identity)
  const nextFeishu: SourceRecord = {
    ...baseFeishu,
    enabled: options.enableFeishu ?? baseFeishu.enabled,
    config: { ...baseFeishu.config, ...configPatch },
  }
  const hasFeishuOverrides = options.enableFeishu !== undefined || Object.keys(configPatch).length > 0
  if (!existingFeishu || hasFeishuOverrides) {
    store.sources.save(nextFeishu)
  }
}

function seedInitialStore(
  databasePath: string,
  options: InitFamlrHomeOptions,
): { policyRevision: number, sources: string[] } {
  const probed = probeFeishuIdentity(options)
  const ownerOpenId
    = options.ownerOpenId !== undefined && options.ownerOpenId !== ''
      ? options.ownerOpenId
      : probed.ownerOpenId
  const store = openSqliteStore(databasePath)
  try {
    const policyRevision = seedPolicyVersion(store, ownerOpenId)
    seedSources(store, options, { ownerOpenId, botOpenId: probed.botOpenId, famlrHome: path.dirname(databasePath) })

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
    'work',
  ]) {
    fs.mkdirSync(path.join(famlrHome, relativeDirectory), { recursive: true })
  }

  initWikiGitRepo(wikiDirectory, nowIso)
  seedDefaultFamlrConfig(famlrHome)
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
