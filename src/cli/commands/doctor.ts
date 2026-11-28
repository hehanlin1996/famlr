import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { resolveExecutable, resolveFamlrHome } from '../../shared/runtime.ts'
import { daemonStatus } from './policy-daemon.ts'

const MIN_NODE_MAJOR = 24
const DRIVER_NAMES = ['claude', 'codex', 'agy', 'traex', 'pi', 'dsh'] as const
const require = createRequire(import.meta.url)

export type DoctorDriverName = (typeof DRIVER_NAMES)[number]

export interface DoctorCheckResult {
  id: string
  name: string
  status: 'ok' | 'warn' | 'fail'
  required: boolean
  detail: string
  hint?: string
  path?: string
  version?: string
}

export interface DoctorReport {
  ok: boolean
  famlrHome: string
  core: DoctorCheckResult[]
  optional: {
    drivers: Array<{ name: DoctorDriverName, available: boolean, path?: string }>
    larkCli: { available: boolean, path?: string }
    home: { initialized: boolean, famlrHome: string, hasStateDb: boolean, hasWiki: boolean }
    daemon: { running: boolean, pid: number | null, socketPath: string }
  }
}

export interface DoctorEnvironment {
  nodeVersion?: string
  nodeExecPath?: string
  hasNodeSqlite?: () => boolean
  resolveExecutable?: (command: string) => string | undefined
  readCommandVersion?: (executablePath: string, commandArguments: string[]) => string | undefined
  cliEntryPath?: string
  daemonStatusFn?: (famlrHome: string) => Promise<Record<string, unknown>>
}

function hasDefaultNodeSqlite(): boolean {
  try {
    require('node:sqlite')
    return true
  }
  catch {
    return false
  }
}

function defaultReadCommandVersion(executablePath: string, commandArguments: string[]): string | undefined {
  try {
    const result = spawnSync(executablePath, commandArguments, {
      encoding: 'utf8',
      timeout: 5000,
    })
    if (result.error || result.status !== 0) {
      return undefined
    }
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim()
    const firstLine = output.split(/\r?\n/).find(line => line.trim().length > 0)
    return firstLine?.trim()
  }
  catch {
    return undefined
  }
}

function parseNodeMajor(version: string): number {
  const cleaned = version.startsWith('v') ? version.slice(1) : version
  const [majorSegment] = cleaned.split('.', 1)
  const major = Number(majorSegment)
  return Number.isFinite(major) ? major : 0
}

function checkNodeRuntime(environment: DoctorEnvironment): DoctorCheckResult {
  const version = environment.nodeVersion ?? process.versions.node
  const execPath = environment.nodeExecPath ?? process.execPath
  const major = parseNodeMajor(version)

  if (major < MIN_NODE_MAJOR) {
    return {
      id: 'node',
      name: 'Node.js',
      status: 'fail',
      required: true,
      detail: `Node.js v${version} is below required >= ${MIN_NODE_MAJOR}.0.0`,
      hint: `Install Node.js >= ${MIN_NODE_MAJOR}.0.0 (or re-run scripts/install.sh).`,
      path: execPath,
      version,
    }
  }
  const hasSqlite = (environment.hasNodeSqlite ?? hasDefaultNodeSqlite)()
  if (!hasSqlite) {
    return {
      id: 'node',
      name: 'Node.js',
      status: 'fail',
      required: true,
      detail: `Node.js v${version} is missing built-in node:sqlite`,
      hint: 'Use official Node.js >= 24.0.0 with node:sqlite enabled.',
      path: execPath,
      version,
    }
  }
  return {
    id: 'node',
    name: 'Node.js',
    status: 'ok',
    required: true,
    detail: `v${version} (node:sqlite available)`,
    path: execPath,
    version,
  }
}

function checkGit(
  resolveExec: (command: string) => string | undefined,
  readVersion: (exe: string, commandArguments: string[]) => string | undefined,
): DoctorCheckResult {
  const gitPath = resolveExec('git')
  if (gitPath === undefined || gitPath === '') {
    return {
      id: 'git',
      name: 'git',
      status: 'fail',
      required: true,
      detail: 'git executable not found on PATH',
      hint: 'Install git (e.g. apt-get install -y git / brew install git).',
    }
  }
  const version = readVersion(gitPath, ['--version'])
  return {
    id: 'git',
    name: 'git',
    status: 'ok',
    required: true,
    detail: version ?? 'available',
    path: gitPath,
    version,
  }
}

function checkHerdr(
  resolveExec: (command: string) => string | undefined,
  readVersion: (exe: string, commandArguments: string[]) => string | undefined,
): DoctorCheckResult {
  const herdrPath = resolveExec('herdr')
  if (herdrPath === undefined || herdrPath === '') {
    return {
      id: 'herdr',
      name: 'herdr',
      status: 'fail',
      required: true,
      detail: 'herdr executable not found on PATH',
      hint: 'Install herdr via: curl -fsSL https://herdr.dev/install.sh | sh',
    }
  }
  const version = readVersion(herdrPath, ['--version'])
  if (version === undefined || version === '') {
    return {
      id: 'herdr',
      name: 'herdr',
      status: 'fail',
      required: true,
      detail: `herdr at ${herdrPath} failed to report --version`,
      hint: 'Reinstall herdr via: curl -fsSL https://herdr.dev/install.sh | sh',
      path: herdrPath,
    }
  }
  return {
    id: 'herdr',
    name: 'herdr',
    status: 'ok',
    required: true,
    detail: version,
    path: herdrPath,
    version,
  }
}

const SIBLING_MCP_RELATIVE_PATH = '../mcp/bin.js'

function resolveSiblingMcpPath(cliEntryPath?: string): string | undefined {
  const candidates: string[] = []
  if (cliEntryPath !== undefined && cliEntryPath !== '') {
    const resolvedEntry = path.resolve(cliEntryPath)
    candidates.push(path.resolve(path.dirname(resolvedEntry), SIBLING_MCP_RELATIVE_PATH))
    return candidates.find(candidate => fs.existsSync(candidate))
  }
  const currentFile = fileURLToPath(import.meta.url)
  candidates.push(
    path.resolve(path.dirname(currentFile), SIBLING_MCP_RELATIVE_PATH),
    path.resolve(path.dirname(currentFile), '../../../dist/mcp/bin.js'),
  )
  return candidates.find(candidate => fs.existsSync(candidate))
}

function checkFamlrMcp(resolveExec: (command: string) => string | undefined, cliEntryPath?: string): DoctorCheckResult {
  const pathExecutable = resolveExec('famlr-mcp')
  if (pathExecutable !== undefined && pathExecutable !== '') {
    return {
      id: 'famlr-mcp',
      name: 'famlr-mcp',
      status: 'ok',
      required: true,
      detail: `on PATH (${pathExecutable})`,
      path: pathExecutable,
    }
  }
  const siblingPath = resolveSiblingMcpPath(cliEntryPath)
  if (siblingPath !== undefined && siblingPath !== '') {
    return {
      id: 'famlr-mcp',
      name: 'famlr-mcp',
      status: 'ok',
      required: true,
      detail: `sibling dist/mcp/bin.js (${siblingPath})`,
      path: siblingPath,
    }
  }
  return {
    id: 'famlr-mcp',
    name: 'famlr-mcp',
    status: 'fail',
    required: true,
    detail: 'famlr-mcp not found on PATH and sibling dist/mcp/bin.js is missing',
    hint: 'Run `pnpm build` (or install via scripts/install.sh) so dist/mcp/bin.js exists.',
  }
}

function checkHomeState(famlrHome: string): { initialized: boolean, famlrHome: string, hasStateDb: boolean, hasWiki: boolean } {
  const hasStateDatabase = fs.existsSync(path.join(famlrHome, 'state.db'))
  const hasWiki = fs.existsSync(path.join(famlrHome, 'wiki'))
  return {
    initialized: hasStateDatabase && hasWiki,
    famlrHome,
    hasStateDb: hasStateDatabase,
    hasWiki,
  }
}

function extractDaemonInfo(raw: Record<string, unknown>, famlrHome: string): { running: boolean, pid: number | null, socketPath: string } {
  const isRunning = raw.running === true
  const pid = typeof raw.pid === 'number' && Number.isFinite(raw.pid) ? raw.pid : null
  const socketPath = typeof raw.socketPath === 'string'
    ? raw.socketPath
    : path.join(famlrHome, 'famlr.sock')
  return { running: isRunning, pid, socketPath }
}

/**
 * Inspects core runtime dependencies and optional BYOC/workspace state.
 */
export async function runDoctor(famlrHome?: string, environment: DoctorEnvironment = {}): Promise<DoctorReport> {
  const resolvedHome = resolveFamlrHome(famlrHome)
  const resolveExec = environment.resolveExecutable ?? resolveExecutable
  const readVersion = environment.readCommandVersion ?? defaultReadCommandVersion
  const getDaemonStatus = environment.daemonStatusFn ?? daemonStatus

  const core: DoctorCheckResult[] = [
    checkNodeRuntime(environment),
    checkGit(resolveExec, readVersion),
    checkHerdr(resolveExec, readVersion),
    checkFamlrMcp(resolveExec, environment.cliEntryPath ?? process.argv[1]),
  ]

  const drivers = DRIVER_NAMES.map((name) => {
    const driverPath = resolveExec(name)
    const hasPath = driverPath !== undefined && driverPath !== ''
    return {
      name,
      available: hasPath,
      ...(hasPath && { path: driverPath }),
    }
  })

  const larkPath = resolveExec('lark-cli')
  const hasLarkPath = larkPath !== undefined && larkPath !== ''
  const rawDaemon = await getDaemonStatus(resolvedHome)

  return {
    ok: core.every(item => item.status === 'ok'),
    famlrHome: resolvedHome,
    core,
    optional: {
      drivers,
      larkCli: {
        available: hasLarkPath,
        ...(hasLarkPath && { path: larkPath }),
      },
      home: checkHomeState(resolvedHome),
      daemon: extractDaemonInfo(rawDaemon, resolvedHome),
    },
  }
}

function formatOptionalSummary(optional: DoctorReport['optional']): string[] {
  const availableDrivers = optional.drivers
    .filter(driver => driver.available)
    .map(driver => driver.name)
  const driverSummary = availableDrivers.length > 0
    ? availableDrivers.join(', ')
    : 'none detected (install claude, codex, or agy)'
  const larkSummary = optional.larkCli.available
    ? (optional.larkCli.path ?? 'installed')
    : 'not installed (optional)'
  const homeSummary = optional.home.initialized
    ? 'initialized'
    : 'not initialized (run famlr init)'
  const daemonSummary = optional.daemon.running
    ? `running (pid=${optional.daemon.pid ?? 'unknown'})`
    : 'stopped'

  return [
    'Optional & workspace:',
    `  [INFO] Agent drivers: ${driverSummary}`,
    `  [INFO] lark-cli (Feishu): ${larkSummary}`,
    `  [INFO] FAMLR_HOME (${optional.home.famlrHome}): ${homeSummary}`,
    `  [INFO] Daemon: ${daemonSummary}`,
  ]
}

/**
 * Formats a `DoctorReport` as a human-readable checklist.
 */
export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = ['famlr doctor', '', 'Core dependencies:']
  for (const item of report.core) {
    const tag = item.status === 'ok' ? '[OK]' : '[FAIL]'
    lines.push(`  ${tag} ${item.name}: ${item.detail}`)
    if (item.hint !== undefined && item.hint !== '') {
      lines.push(`       Fix: ${item.hint}`)
    }
  }

  lines.push(
    '',
    ...formatOptionalSummary(report.optional),
    '',
    report.ok ? 'Doctor result: PASS' : 'Doctor result: FAIL',
  )
  return `${lines.join('\n')}\n`
}

/**
 * Executes `famlr doctor` and writes either JSON or human-readable output to stdout.
 */
export async function runDoctorCommand(options: { famlrHome: string, json?: boolean, env?: DoctorEnvironment }): Promise<number> {
  const report = await runDoctor(options.famlrHome, options.env)
  if (options.json === true) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  }
  else {
    process.stdout.write(formatDoctorReport(report))
  }
  return report.ok ? 0 : 1
}
