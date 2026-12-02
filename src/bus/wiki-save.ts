import type { RpcRequest } from './protocol.ts'
import type { BusRpcContext } from './rpc-handlers.ts'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { HttpError } from './rpc-handlers.ts'

type WikiSaveRpcRequest = Extract<RpcRequest, { method: 'wikiSave' }>

export type WikiTaskQueue = <T>(task: () => Promise<T>) => Promise<T>

const USR_BIN_GIT = '/usr/bin/git'
const GIT_BIN = fs.existsSync(USR_BIN_GIT) ? USR_BIN_GIT : 'git'
const SAFE_WIKI_SLUG_REGEX = /^[a-z0-9][\w.-]*$/i
const FALLBACK_QUEUES_BY_ROOT = new Map<string, WikiTaskQueue>()
const GIT_USER_NAME_FALLBACK = 'user.name=Famlr'
const GIT_USER_EMAIL_FALLBACK = ['user.email=famlr', 'local'].join('@')

/**
 * Creates a FIFO Promise mutex queue so concurrent wikiSave RPCs never race on `.git/index.lock`.
 */
export function createWikiSaveQueue(): WikiTaskQueue {
  let tail: Promise<void> = Promise.resolve()
  return async <T>(task: () => Promise<T>): Promise<T> => {
    const previous = tail
    const { promise, resolve } = Promise.withResolvers<void>()
    tail = promise
    await previous
    try {
      return await task()
    }
    finally {
      resolve()
    }
  }
}

function resolveWikiQueue(context: BusRpcContext, root: string): WikiTaskQueue {
  if (context.enqueueWikiTask) {
    return context.enqueueWikiTask
  }
  let queue = FALLBACK_QUEUES_BY_ROOT.get(root)
  if (!queue) {
    queue = createWikiSaveQueue()
    FALLBACK_QUEUES_BY_ROOT.set(root, queue)
  }
  return queue
}

function resolveWikiRoot(context: BusRpcContext): string {
  const configured = context.wikiDir?.trim()
  if (configured !== undefined && configured !== '') {
    return path.resolve(configured)
  }
  const home = context.famlrHome?.trim()
  if (home !== undefined && home !== '') {
    return path.resolve(home, 'wiki')
  }
  throw new HttpError(500, 'wikiNotConfigured', 'Wiki directory is not configured on BusServer')
}

function resolveRelativeWikiPath(category: WikiSaveRpcRequest['category'], stripped: string): string {
  if (category !== 'memory') {
    return `wiki/${category}/${stripped}.md`
  }
  return stripped.toUpperCase() === 'MEMORY' ? 'MEMORY.md' : `memory/${stripped}.md`
}

function resolveSafeWikiSaveTarget(
  wikiRoot: string,
  category: WikiSaveRpcRequest['category'],
  rawSlugInput: string,
): { resolvedPath: string, posixRelative: string } {
  const stripped = rawSlugInput.trim().replace(/\.md$/i, '')
  if (
    stripped === ''
    || stripped.includes('..')
    || stripped.includes('/')
    || stripped.includes('\\')
    || !SAFE_WIKI_SLUG_REGEX.test(stripped)
  ) {
    throw new HttpError(400, 'badRequest', `Invalid wiki slug: "${rawSlugInput}"`)
  }
  const posixRelative = resolveRelativeWikiPath(category, stripped)
  const resolvedPath = path.resolve(wikiRoot, posixRelative)
  if (!resolvedPath.startsWith(`${wikiRoot}${path.sep}`)) {
    throw new HttpError(400, 'badRequest', 'Wiki path traversal rejected')
  }
  return { resolvedPath, posixRelative }
}

async function execGit(
  cwd: string,
  arguments_: string[],
): Promise<{ exitCode: number, stdout: string, stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(GIT_BIN, arguments_, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk)
    })
    child.once('error', (error) => {
      resolve({ exitCode: 1, stdout: '', stderr: error.message })
    })
    child.once('exit', (code) => {
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
  })
}

async function hasStagedAndCommittedWikiFile(
  wikiRoot: string,
  posixRelative: string,
  commitMessage: string,
): Promise<boolean> {
  if (!fs.existsSync(path.join(wikiRoot, '.git'))) {
    return false
  }
  const stageOutcome = await execGit(wikiRoot, ['add', '--', posixRelative])
  if (stageOutcome.exitCode !== 0) {
    return false
  }
  const diffResult = await execGit(wikiRoot, ['diff', '--cached', '--quiet', '--', posixRelative])
  if (diffResult.exitCode === 0) {
    return false
  }
  const nameConfig = await execGit(wikiRoot, ['config', 'user.name'])
  const identityFlags = nameConfig.exitCode === 0 && nameConfig.stdout.trim() !== ''
    ? []
    : ['-c', GIT_USER_NAME_FALLBACK, '-c', GIT_USER_EMAIL_FALLBACK]
  const commitResult = await execGit(wikiRoot, [
    ...identityFlags,
    'commit',
    '-m',
    commitMessage,
    '--',
    posixRelative,
  ])
  return commitResult.exitCode === 0
}

/**
 * Serialized, path-traversal-safe Wiki file writer and pathspec-scoped git committer.
 */
export async function handleRpcWikiSave(
  context: BusRpcContext,
  request: WikiSaveRpcRequest,
): Promise<{ ok: true, path: string, committed: boolean }> {
  const wikiRoot = resolveWikiRoot(context)
  const { resolvedPath, posixRelative } = resolveSafeWikiSaveTarget(wikiRoot, request.category, request.slug)
  const explicitCommit = request.commitMessage?.trim() ?? ''
  const commitMessage = explicitCommit === '' ? `wiki(${request.category}): save ${posixRelative}` : explicitCommit
  const queue = resolveWikiQueue(context, wikiRoot)

  return queue(async () => {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true })
    fs.writeFileSync(resolvedPath, request.content, 'utf8')
    const isCommitted = await hasStagedAndCommittedWikiFile(wikiRoot, posixRelative, commitMessage)
    return { ok: true, path: posixRelative, committed: isCommitted }
  })
}
