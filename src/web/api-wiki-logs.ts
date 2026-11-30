import fs from 'node:fs'
import path from 'node:path'
import { readLastLogLines, resolveLogPath } from '../shared/logs.ts'
import { WebWikiWriteRequestSchema } from '../shared/web-contract.ts'
import { ApiError, execCommand, parseSchemaBody } from './http-utilities.ts'

const VALID_LOG_TARGETS = new Set(['daemon', 'feishu', 'cron'])
const INVALID_WIKI_PATH_MESSAGE = 'Invalid wiki file path'

function collectMarkdownFiles(rootDirectory: string, currentDirectory: string, output: string[]): void {
  const entries = fs.readdirSync(currentDirectory, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === '.git') {
      continue
    }
    const fullPath = path.join(currentDirectory, entry.name)
    if (entry.isDirectory()) {
      collectMarkdownFiles(rootDirectory, fullPath, output)
    }
    else if (entry.isFile() && entry.name.endsWith('.md')) {
      const relativePath = path.relative(rootDirectory, fullPath).split(path.sep).join('/')
      output.push(relativePath)
    }
  }
}

export function listWikiFiles(famlrHome: string): { files: string[] } {
  const wikiDirectory = path.join(famlrHome, 'wiki')
  if (!fs.existsSync(wikiDirectory)) {
    return { files: [] }
  }
  const files: string[] = []
  collectMarkdownFiles(wikiDirectory, wikiDirectory, files)
  files.sort((a, b) => a.localeCompare(b))
  return { files }
}

export function resolveSafeWikiPath(famlrHome: string, relativePath: string | null | undefined): {
  wikiDirectory: string
  resolvedPath: string
  posixRelative: string
} {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    throw new ApiError(400, 'invalidPath', 'path is required')
  }
  const trimmed = relativePath.trim()
  if (trimmed.includes('\0') || path.isAbsolute(trimmed)) {
    throw new ApiError(400, 'invalidPath', INVALID_WIKI_PATH_MESSAGE)
  }
  const wikiDirectory = path.resolve(famlrHome, 'wiki')
  const resolvedPath = path.resolve(wikiDirectory, trimmed)
  if (!resolvedPath.startsWith(`${wikiDirectory}${path.sep}`)) {
    throw new ApiError(400, 'invalidPath', 'Path must stay inside wiki directory')
  }
  const relative = path.relative(wikiDirectory, resolvedPath)
  const segments = relative.split(path.sep)
  if (relative === '' || segments.includes('.git') || segments.includes('..')) {
    throw new ApiError(400, 'invalidPath', INVALID_WIKI_PATH_MESSAGE)
  }
  return {
    wikiDirectory,
    resolvedPath,
    posixRelative: segments.join('/'),
  }
}

export function readWikiFile(famlrHome: string, relativePath: string | null | undefined): {
  path: string
  content: string
} {
  const { resolvedPath, posixRelative } = resolveSafeWikiPath(famlrHome, relativePath)
  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    throw new ApiError(404, 'notFound', `Wiki file not found: ${posixRelative}`)
  }
  return {
    path: posixRelative,
    content: fs.readFileSync(resolvedPath, 'utf8'),
  }
}

export async function writeWikiFile(
  famlrHome: string,
  body: Record<string, unknown>,
): Promise<{ ok: true, path: string, committed: boolean }> {
  const normalizedBody = {
    path: typeof body.path === 'string' ? body.path : undefined,
    content: body.content,
  }
  const parsed = parseSchemaBody(WebWikiWriteRequestSchema, normalizedBody)
  const { wikiDirectory, resolvedPath, posixRelative } = resolveSafeWikiPath(famlrHome, parsed.path)
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true })
  fs.writeFileSync(resolvedPath, parsed.content, 'utf8')

  let isCommitted = false
  if (fs.existsSync(path.join(wikiDirectory, '.git'))) {
    const stageResult = await execCommand('git', ['-C', wikiDirectory, 'add', '--', posixRelative])
    if (stageResult.exitCode === 0) {
      const commitResult = await execCommand('git', [
        '-C',
        wikiDirectory,
        'commit',
        '-m',
        `wiki: update ${posixRelative} via famlr web`,
      ])
      isCommitted = commitResult.exitCode === 0
    }
  }

  return { ok: true, path: posixRelative, committed: isCommitted }
}

export function readLogs(
  famlrHome: string,
  targetParameter: string | null,
  linesParameter: string | null,
): { target: string, lines: number, content: string } {
  const target = (targetParameter ?? 'daemon').trim()
  if (!VALID_LOG_TARGETS.has(target)) {
    throw new ApiError(400, 'badRequest', `Invalid log target: ${target}`)
  }
  const parsedLines = linesParameter === null || linesParameter === '' ? 150 : Number(linesParameter)
  if (!Number.isFinite(parsedLines) || parsedLines <= 0) {
    throw new ApiError(400, 'badRequest', `Invalid lines value: ${linesParameter ?? ''}`)
  }
  const lines = Math.min(2000, Math.floor(parsedLines))
  const logPath = resolveLogPath(famlrHome, target)
  return {
    target,
    lines,
    content: readLastLogLines(logPath, lines),
  }
}
