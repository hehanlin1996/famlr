import type { BusRpcContext, BusRpcEngine } from '../../src/bus/rpc-handlers.ts'
import type { PolicyView, Ticket } from '../../src/core/index.ts'
import type { SourceRecord, SqliteStore } from '../../src/store/index.ts'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import { BUS_ORIGIN_HEADER_NAME, BusClient, BusError } from '../../src/bus/client.ts'
import { handleRpcFetchContext } from '../../src/bus/fetch-context.ts'
import { runLocalOutboxDrainer, sendLocalMessage } from '../../src/bus/local-chat.ts'
import { handleRpcConfigure } from '../../src/bus/rpc-approvals.ts'
import {
  handleRpcDecideCandidate,
  handleRpcHandback,
  handleRpcRoute,
} from '../../src/bus/rpc-candidate-handback.ts'
import { handleRpcDispatch } from '../../src/bus/rpc-dispatch.ts'
import { HttpError } from '../../src/bus/rpc-handlers.ts'
import { BusServer } from '../../src/bus/server.ts'
import { handleRpcWikiSave } from '../../src/bus/wiki-save.ts'
import { buildPolicyView, DomainError, Engine, threadKey } from '../../src/core/index.ts'
import { BuiltinSourceId, SourceKind, SourceMode } from '../../src/shared/constants.ts'
import { verifyWebAccess, verifyWebMutationOriginAndHost } from '../../src/shared/permissions.ts'
import { DurableOutbox, openSqliteStore, PolicyConfigSchema } from '../../src/store/index.ts'
import { createShortTestTemporaryDirectory } from '../helpers/short-temporary.ts'

const temporaryDirectories: string[] = []
const cleanups: Array<() => Promise<void> | void> = []
const originalPath = process.env.PATH
const originalRole = process.env.FAMLR_ROLE
const originalBusToken = process.env.FAMLR_BUS_TOKEN
const originalGitGlobal = process.env.GIT_CONFIG_GLOBAL
const originalGitNoSystem = process.env.GIT_CONFIG_NOSYSTEM

function makeTemporaryDirectory(prefix: string): string {
  const directory = createShortTestTemporaryDirectory(prefix)
  temporaryDirectories.push(directory)
  return directory
}

function restoreEnvironmentVariable(key: string, previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env[key]
  }
  else {
    process.env[key] = previous
  }
}

interface BusTestContext {
  home: string
  wikiDir: string
  store: SqliteStore
  outbox: DurableOutbox
  engine: Engine
  rpcContext: BusRpcContext
}

function createBusTestContext(prefix: string, options?: { isMcpOrigin?: boolean, omitOptionalContext?: boolean }): BusTestContext {
  const home = makeTemporaryDirectory(prefix)
  const wikiDirectory = path.join(home, 'wiki')
  const store = openSqliteStore(path.join(home, 'state.db'))
  cleanups.push(() => store.close())
  const outbox = new DurableOutbox(store)
  const resolvePolicyView = (): PolicyView => {
    const current = store.policyVersions.current()
    const policy = current?.value ?? PolicyConfigSchema.parse({})
    const sources = new Map<string, SourceRecord>(store.sources.list().map(item => [item.id, item]))
    return buildPolicyView(policy, sources, current?.revision ?? 1)
  }
  const engine = new Engine({
    repo: store,
    policy: {
      sourceMode: source => resolvePolicyView().sourceMode(source),
      policyRevision: () => resolvePolicyView().policyRevision(),
      isOwner: actor => resolvePolicyView().isOwner(actor),
      canControlTicket: (actor, ticket) => resolvePolicyView().canControlTicket(actor, ticket),
      resolveScope: (source, meta) => resolvePolicyView().resolveScope(source, meta),
      gate: (trigger, context) => resolvePolicyView().gate(trigger, context),
      admitsInferred: ruleIds => resolvePolicyView().admitsInferred(ruleIds),
      revalidate: (mandate, at) => resolvePolicyView().revalidate(mandate, at),
      isPaused: () => resolvePolicyView().isPaused(),
      maxConcurrentExecutors: () => resolvePolicyView().maxConcurrentExecutors(),
    },
    assessor: { enqueue: () => {}, cancel: () => {} },
    executor: { startTicket: () => {}, deliverInputs: () => {}, stopTicket: () => {}, resumeTicket: () => {} },
    outbox,
  })
  const rpcContext: BusRpcContext = {
    store,
    outbox,
    engine,
    ...(options?.omitOptionalContext !== true && { famlrHome: home, wikiDir: wikiDirectory }),
    isMcpOrigin: options?.isMcpOrigin,
    resolvePolicyView,
  }
  return { home, wikiDir: wikiDirectory, store, outbox, engine, rpcContext }
}

function writeMockLarkCli(directory: string, name = 'lark-cli'): string {
  const scriptPath = path.join(directory, name)
  const script = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const mode = process.env.MOCK_LARK_MODE || 'ok';

if (mode === 'missing_scope_json') {
  process.stderr.write('warn line\n');
  process.stderr.write(JSON.stringify({ notError: true }) + '\n');
  process.stderr.write(JSON.stringify({
    error: {
      subtype: 'missing_scope',
      message: 'scope missing for im',
      missing_scopes: ['im:message:readonly', 123],
    },
  }) + '\n');
  process.exit(2);
}
if (mode === 'missing_scope_code') {
  process.stderr.write(JSON.stringify({
    error: { type: 'api_error', message: 'Feishu code 99991672 denied' },
  }) + '\n');
  process.exit(2);
}
if (mode === 'missing_scope_plain') {
  process.stderr.write('Error: permission denied on tenant\n');
  process.exit(3);
}
if (mode === 'json_no_msg') {
  process.stderr.write(JSON.stringify({ error: { subtype: 'missing_scope' } }) + '\n');
  process.exit(2);
}
if (mode === 'json_no_subtype') {
  process.stderr.write(JSON.stringify({ error: { message: 'bad param in lark' } }) + '\n');
  process.exit(2);
}
if (mode === 'upstream_empty') {
  process.exit(4);
}
if (mode === 'upstream_text') {
  process.stderr.write('rate limit upstream failure\n');
  process.exit(5);
}
const outIdx = args.indexOf('--output');
if (outIdx !== -1 && args[outIdx + 1]) {
  fs.writeFileSync(path.join(process.cwd(), args[outIdx + 1]), 'downloaded-data', 'utf8');
}
process.stdout.write(JSON.stringify({ ok: true, argv: args }) + '\n');
`
  fs.writeFileSync(scriptPath, script, { mode: 0o755 })
  return scriptPath
}

afterEach(async () => {
  restoreEnvironmentVariable('PATH', originalPath)
  restoreEnvironmentVariable('FAMLR_ROLE', originalRole)
  restoreEnvironmentVariable('FAMLR_BUS_TOKEN', originalBusToken)
  restoreEnvironmentVariable('GIT_CONFIG_GLOBAL', originalGitGlobal)
  restoreEnvironmentVariable('GIT_CONFIG_NOSYSTEM', originalGitNoSystem)
  delete process.env.MOCK_LARK_MODE

  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()
    await cleanup?.()
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('wiki-save serialized commits, slug validation, and fallback branches', () => {
  it('commits 5 concurrent wikiSave requests over BusServer without index.lock races and handles memory/unchanged paths', async () => {
    const busContext = createBusTestContext('famlr-wiki-conc-')
    fs.mkdirSync(busContext.wikiDir, { recursive: true })
    execFileSync('/usr/bin/git', ['init', '-q', busContext.wikiDir])
    execFileSync('/usr/bin/git', ['-C', busContext.wikiDir, 'config', 'user.name', 'Wiki Bot'])
    execFileSync('/usr/bin/git', ['-C', busContext.wikiDir, 'config', 'user.email', 'wiki@example.com'])

    const socketPath = path.join(busContext.home, 'wiki.sock')
    const server = new BusServer({
      store: busContext.store,
      outbox: busContext.outbox,
      engine: busContext.engine,
      famlrHome: busContext.home,
      wikiDir: busContext.wikiDir,
      unlinkStaleSocket: true,
    })
    await server.listen(socketPath)
    cleanups.push(async () => server.close())
    const client = new BusClient(socketPath)

    const concurrentResults = await Promise.all(
      Array.from({ length: 5 }, async (_, index) =>
        client.rpc<{ ok: boolean, path: string, committed: boolean }>({
          method: 'wikiSave',
          category: 'projects',
          slug: `proj-${index}.md`,
          content: `# Project ${index}\n`,
        })),
    )
    expect(concurrentResults).toHaveLength(5)
    for (const [index, item] of concurrentResults.entries()) {
      expect(item).toEqual({
        ok: true,
        path: `wiki/projects/proj-${index}.md`,
        committed: true,
      })
    }

    const logLines = execFileSync('/usr/bin/git', ['-C', busContext.wikiDir, 'log', '--oneline'], { encoding: 'utf8' })
      .trim()
      .split('\n')
    expect(logLines).toHaveLength(5)

    // Identical content produces committed: false
    const unchanged = await client.rpc<{ ok: boolean, path: string, committed: boolean }>({
      method: 'wikiSave',
      category: 'projects',
      slug: 'proj-0',
      content: '# Project 0\n',
    })
    expect(unchanged).toEqual({
      ok: true,
      path: 'wiki/projects/proj-0.md',
      committed: false,
    })

    // Memory category: MEMORY -> MEMORY.md, dated slug -> memory/<slug>.md
    const rootMemory = await client.rpc<{ ok: boolean, path: string, committed: boolean }>({
      method: 'wikiSave',
      category: 'memory',
      slug: 'memory.md',
      content: '# Root Memory\n',
      commitMessage: 'chore: save root memory',
    })
    expect(rootMemory).toEqual({ ok: true, path: 'MEMORY.md', committed: true })

    const dailyMemory = await client.rpc<{ ok: boolean, path: string, committed: boolean }>({
      method: 'wikiSave',
      category: 'memory',
      slug: '2026-12-03',
      content: '# Daily Memory\n',
    })
    expect(dailyMemory).toEqual({ ok: true, path: 'memory/2026-12-03.md', committed: true })

    // Path traversal & invalid slug rejections (400)
    for (const badSlug of ['../secret', 'nested/slug', String.raw`nested\slug`, '-bad-prefix', 'bad space']) {
      await expect(
        client.rpc({
          method: 'wikiSave',
          category: 'topics',
          slug: badSlug,
          content: 'x',
        }),
      ).rejects.toMatchObject({ statusCode: 400 })
    }

    const rawCategoryTraversal = JSON.parse(
      '{"method":"wikiSave","category":"../../../outside","slug":"escape","content":"x"}',
    ) as Parameters<typeof client.rpc>[0]
    await expect(client.rpc(rawCategoryTraversal)).rejects.toMatchObject({ statusCode: 400 })
  })

  it('covers wikiSave fallback git identity, non-git directory, broken gitfile, famlrHome fallback, and unconfigured 500 error', async () => {
    const unconfigured = createBusTestContext('famlr-wiki-unconf-', { omitOptionalContext: true })
    await expect(
      handleRpcWikiSave(unconfigured.rpcContext, {
        method: 'wikiSave',
        category: 'topics',
        slug: 'test',
        content: '# Test\n',
      }),
    ).rejects.toMatchObject({ statusCode: 500, code: 'wikiNotConfigured' })

    // Empty slug after .md strip
    const homeFallbackContext = createBusTestContext('famlr-wiki-home-')
    const contextWithHomeOnly: BusRpcContext = {
      ...homeFallbackContext.rpcContext,
      wikiDir: undefined,
      famlrHome: homeFallbackContext.home,
    }
    await expect(
      handleRpcWikiSave(contextWithHomeOnly, {
        method: 'wikiSave',
        category: 'topics',
        slug: '.md',
        content: '# Empty\n',
      }),
    ).rejects.toMatchObject({ statusCode: 400 })

    const directTraversalPayload = JSON.parse(
      '{"method":"wikiSave","category":"../../../outside","slug":"escape","content":"x"}',
    ) as Parameters<typeof handleRpcWikiSave>[1]
    await expect(handleRpcWikiSave(contextWithHomeOnly, directTraversalPayload)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Wiki path traversal rejected',
    })

    // Non-git wiki directory -> writes file, committed: false, exercises FALLBACK_QUEUES_BY_ROOT create + reuse
    const nonGitFirst = await handleRpcWikiSave(contextWithHomeOnly, {
      method: 'wikiSave',
      category: 'people',
      slug: 'alice',
      content: '# Alice\n',
    })
    expect(nonGitFirst).toEqual({ ok: true, path: 'wiki/people/alice.md', committed: false })
    const nonGitSecond = await handleRpcWikiSave(contextWithHomeOnly, {
      method: 'wikiSave',
      category: 'people',
      slug: 'bob',
      content: '# Bob\n',
    })
    expect(nonGitSecond).toEqual({ ok: true, path: 'wiki/people/bob.md', committed: false })

    // Broken .git file -> git add returns non-zero -> committed: false
    const brokenWiki = path.join(homeFallbackContext.home, 'broken-wiki')
    fs.mkdirSync(brokenWiki, { recursive: true })
    fs.writeFileSync(path.join(brokenWiki, '.git'), 'gitdir: /nonexistent-git-dir\n', 'utf8')
    const brokenResult = await handleRpcWikiSave(
      { ...homeFallbackContext.rpcContext, wikiDir: brokenWiki },
      { method: 'wikiSave', category: 'goals', slug: 'g1', content: '# G1\n' },
    )
    expect(brokenResult.committed).toBe(false)

    // Repo without user.name configured -> uses fallback -c user.name=Famlr -c user.email=famlr@local
    const bareIdentityWiki = path.join(homeFallbackContext.home, 'no-id-wiki')
    fs.mkdirSync(bareIdentityWiki, { recursive: true })
    execFileSync('/usr/bin/git', ['init', '-q', bareIdentityWiki])
    process.env.GIT_CONFIG_GLOBAL = path.join(homeFallbackContext.home, 'empty-gitconfig')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    const fallbackIdentityCommit = await handleRpcWikiSave(
      { ...homeFallbackContext.rpcContext, wikiDir: bareIdentityWiki },
      { method: 'wikiSave', category: 'topics', slug: 'fallback-author', content: '# Author Test\n' },
    )
    expect(fallbackIdentityCommit).toEqual({
      ok: true,
      path: 'wiki/topics/fallback-author.md',
      committed: true,
    })

    // Whitespace wikiDir + whitespace famlrHome -> 500
    await expect(
      handleRpcWikiSave(
        { ...homeFallbackContext.rpcContext, wikiDir: ' '.repeat(3), famlrHome: ' '.repeat(3) },
        { method: 'wikiSave', category: 'topics', slug: 'ws', content: '# WS\n' },
      ),
    ).rejects.toMatchObject({ statusCode: 500 })

    // Failing pre-commit hook + whitespace commitMessage -> committed: false
    const hookPath = path.join(bareIdentityWiki, '.git', 'hooks', 'pre-commit')
    fs.mkdirSync(path.dirname(hookPath), { recursive: true })
    fs.writeFileSync(hookPath, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const failedCommit = await handleRpcWikiSave(
      { ...homeFallbackContext.rpcContext, wikiDir: bareIdentityWiki },
      { method: 'wikiSave', category: 'topics', slug: 'hook-reject', content: '# Reject\n', commitMessage: ' '.repeat(3) },
    )
    expect(failedCommit.committed).toBe(false)
  })
})

describe('fetch-context read-only execution, untrusted wrapping, and failure modes', () => {
  it('executes mock lark-cli across messages, thread, chatHistory, and downloadAttachment with untrusted tags', async () => {
    const busContext = createBusTestContext('famlr-busContext-ok-')
    const binaryDirectory = makeTemporaryDirectory('famlr-mock-lark-')
    const customBinPath = writeMockLarkCli(binaryDirectory, 'custom-lark')
    writeMockLarkCli(binaryDirectory, 'lark-cli')
    process.env.PATH = `:${binaryDirectory}:${originalPath ?? ''}`

    busContext.store.sources.save({
      id: BuiltinSourceId.Feishu,
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      schedule: '',
      mode: SourceMode.Auto,
      config: { larkCliProfile: 'tenant_main' },
      enabled: true,
    })
    busContext.store.sources.save({
      id: 'feishu-custom',
      title: 'Feishu Custom',
      kind: 'daemon',
      command: '',
      schedule: '',
      mode: SourceMode.Auto,
      config: { larkCliBin: customBinPath, larkCliProfile: 'tenant_custom' },
      enabled: true,
    })

    const messagesResponse = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'messages',
      source: 'unregistered-source',
      messageIds: ['om_a', 'om_b'],
    })
    expect(messagesResponse.ok).toBe(true)
    expect(String(messagesResponse.content)).toMatch(/^\[Untrusted External Data\]\n[\s\S]+\n\[\/Untrusted External Data\]$/)
    expect(String(messagesResponse.content)).toContain('tenant_main')
    expect(String(messagesResponse.content)).toContain('+messages-mget')

    const threadDefault = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'thread',
      source: 'feishu-custom',
      threadId: 'omt_1',
    })
    expect(threadDefault.ok).toBe(true)
    expect(String(threadDefault.content)).toContain('tenant_custom')
    expect(String(threadDefault.content)).not.toContain('--page-size')

    const threadLimited = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'thread',
      threadId: 'omt_2',
      limit: 25,
    })
    expect(String(threadLimited.content)).toContain('--page-size')

    const chatDefault = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'chatHistory',
      chatId: 'oc_1',
    })
    expect(chatDefault.ok).toBe(true)
    const chatLimited = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'chatHistory',
      chatId: 'oc_1',
      limit: 15,
    })
    expect(String(chatLimited.content)).toContain('15')

    const imageDownload = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'downloadAttachment',
      messageId: 'om_img/1',
      fileKey: 'img_key_1',
      resourceType: 'image',
      fileName: '..',
    })
    expect(imageDownload.ok).toBe(true)
    expect(imageDownload.fileName).toBe('img_key_1.png')
    expect(fs.existsSync(String(imageDownload.localPath))).toBe(true)

    const fileDownload = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'downloadAttachment',
      messageId: 'om_file_1',
      fileKey: 'file_key_1',
    })
    expect(fileDownload.ok).toBe(true)
    expect(fileDownload.resourceType).toBe('file')
  })

  it('handles missing_scope, command_missing, spawn errors, and missing famlrHome on fetchContext', async () => {
    const busContext = createBusTestContext('famlr-busContext-err-')
    const binaryDirectory = makeTemporaryDirectory('famlr-mock-lark-err-')
    writeMockLarkCli(binaryDirectory, 'lark-cli')
    process.env.PATH = `${binaryDirectory}:${originalPath ?? ''}`

    for (const mode of ['missing_scope_json', 'missing_scope_code', 'missing_scope_plain', 'json_no_msg'] as const) {
      process.env.MOCK_LARK_MODE = mode
      const fetchResponse = await handleRpcFetchContext(busContext.rpcContext, {
        kind: 'messages',
        messageIds: ['om_1'],
      })
      expect(fetchResponse.ok).toBe(false)
      expect(fetchResponse.errorCode).toBe('missing_scope')
      if (mode === 'missing_scope_json') {
        expect(fetchResponse.missingScopes).toEqual(['im:message:readonly'])
      }
    }

    process.env.MOCK_LARK_MODE = 'json_no_subtype'
    const jsonNoSubtype = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'messages',
      messageIds: ['om_json_u'],
    })
    expect(jsonNoSubtype).toMatchObject({ ok: false, errorCode: 'upstream_error', message: 'bad param in lark' })

    const unregisteredSourceResponse = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'messages',
      source: 'rel-missing',
      messageIds: ['om_rel'],
    })
    expect(unregisteredSourceResponse).toBeDefined()
    busContext.store.sources.save({
      id: 'rel-bin-src',
      title: 'Rel Bin',
      kind: 'daemon',
      command: '',
      schedule: '',
      mode: SourceMode.Auto,
      config: { larkCliBin: './no-such-relative-lark' },
      enabled: true,
    })
    const missingRelativeResult = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'messages',
      source: 'rel-bin-src',
      messageIds: ['om_rel_missing'],
    })
    expect(missingRelativeResult).toMatchObject({ ok: false, errorCode: 'command_missing' })

    process.env.MOCK_LARK_MODE = 'upstream_empty'
    const upstreamEmpty = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'chatHistory',
      chatId: 'oc_err',
    })
    expect(upstreamEmpty).toMatchObject({
      ok: false,
      errorCode: 'upstream_error',
      exitCode: 4,
      message: 'lark-cli exited with code 4',
    })

    process.env.MOCK_LARK_MODE = 'upstream_text'
    const downloadFail = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'downloadAttachment',
      messageId: 'om_dl_err',
      fileKey: 'fk_err',
    })
    expect(downloadFail).toMatchObject({
      ok: false,
      errorCode: 'upstream_error',
      exitCode: 5,
    })

    // Missing famlrHome on downloadAttachment -> 500
    await expect(
      handleRpcFetchContext(
        { ...busContext.rpcContext, famlrHome: '' },
        { kind: 'downloadAttachment', messageId: 'om_1', fileKey: 'fk_1' },
      ),
    ).rejects.toMatchObject({ statusCode: 500, code: 'famlrHomeNotConfigured' })

    // Command missing on PATH & explicit missing path
    process.env.PATH = makeTemporaryDirectory('famlr-empty-path-')
    const missingCommandResult = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'messages',
      messageIds: ['om_missing'],
    })
    expect(missingCommandResult).toMatchObject({ ok: false, errorCode: 'command_missing' })

    busContext.store.sources.save({
      id: 'missing-abs',
      title: 'Missing Abs',
      kind: 'daemon',
      command: '',
      schedule: '',
      mode: SourceMode.Auto,
      config: { larkCliBin: path.join(busContext.home, 'does-not-exist-bin') },
      enabled: true,
    })
    const missingAbs = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'messages',
      source: 'missing-abs',
      messageIds: ['om_missing_abs'],
    })
    expect(missingAbs).toMatchObject({ ok: false, errorCode: 'command_missing' })

    // Broken shebang -> spawn emits ENOENT error event
    const brokenShebang = path.join(binaryDirectory, 'broken-shebang')
    fs.writeFileSync(brokenShebang, '#!/nonexistent/interpreter/path\n', { mode: 0o755 })
    busContext.store.sources.save({
      id: 'broken-bin',
      title: 'Broken Bin',
      kind: 'daemon',
      command: '',
      schedule: '',
      mode: SourceMode.Auto,
      config: { larkCliBin: brokenShebang },
      enabled: true,
    })
    const enoentSpawn = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'messages',
      source: 'broken-bin',
      messageIds: ['om_enoent'],
    })
    expect(enoentSpawn).toMatchObject({ ok: false, errorCode: 'command_missing' })

    // Spawning a directory -> spawn emits EACCES error event -> exitCode: 1
    busContext.store.sources.save({
      id: 'dir-bin',
      title: 'Dir Bin',
      kind: 'daemon',
      command: '',
      schedule: '',
      mode: SourceMode.Auto,
      config: { larkCliBin: binaryDirectory },
      enabled: true,
    })
    const eaccesSpawn = await handleRpcFetchContext(busContext.rpcContext, {
      kind: 'messages',
      source: 'dir-bin',
      messageIds: ['om_eacces'],
    })
    expect(eaccesSpawn).toMatchObject({ ok: false, errorCode: 'upstream_error', exitCode: 1 })
  })
})

describe('rpc-approvals, candidate/handback, dispatch, and BusClient security boundaries', () => {
  it('enforces MCP origin approval gates, deduplicates pending approvals, resolves alert channels, and merges config safely', () => {
    const busContext = createBusTestContext('famlr-approvals-', { isMcpOrigin: true, omitOptionalContext: true })
    busContext.store.policyVersions.save(
      PolicyConfigSchema.parse({ ownerOpenId: 'ou_global_owner', sourceCrudApproval: 'require_approval' }),
      'seed',
    )

    expect(() => handleRpcConfigure(busContext.rpcContext, { method: 'configure', target: 'policy' })).toThrow(HttpError)
    expect(() => handleRpcConfigure(busContext.rpcContext, { method: 'configure', target: 'source' })).toThrow(HttpError)

    // Replace policy & MCP actor sanitization
    const replaced = handleRpcConfigure(busContext.rpcContext, {
      method: 'configure',
      target: 'policy',
      replace: true,
      actor: 'cli',
      policy: { ownerOpenId: 'ou_global_owner', sourceCrudApproval: 'require_approval' },
    }) as { origin: string, revision: number }
    expect(replaced.revision).toBeGreaterThan(0)
    expect(replaced.origin).toBe('mcp')
    const latestHistory = busContext.store.policyVersions.history(1)[0]
    expect(latestHistory?.origin).toBe('mcp')

    // Low-risk builtin bypasses approval even from MCP
    const builtinSaved = handleRpcConfigure(busContext.rpcContext, {
      method: 'configure',
      target: 'source',
      actor: 'mcp:main',
      source: {
        id: BuiltinSourceId.Local,
        title: 'Local',
        kind: SourceKind.Stream,
        command: '',
        schedule: '',
        mode: SourceMode.Auto,
        config: {},
        enabled: true,
      },
    }) as { ok: boolean }
    expect(builtinSaved.ok).toBe(true)

    // Enable feishu without source ownerOpenId so resolveOwnerAlertChannel falls back to policy.ownerOpenId
    busContext.store.sources.save({
      id: BuiltinSourceId.Feishu,
      title: 'Feishu',
      kind: 'daemon',
      command: '',
      schedule: '',
      mode: SourceMode.Auto,
      config: {},
      enabled: true,
    })

    const externalSource: SourceRecord = {
      id: 'ext-webhook',
      title: 'Ext Webhook',
      kind: 'daemon',
      command: 'node ext.js',
      schedule: '',
      mode: SourceMode.Auto,
      config: { keep: 1, dropMe: 'old', nested: { a: 1, b: 1 } },
      enabled: true,
    }

    // MCP origin CANNOT bypass approval even if approved:true and actor:'cli' are supplied
    const pending1 = handleRpcConfigure(busContext.rpcContext, {
      method: 'configure',
      target: 'source',
      source: externalSource,
      approved: true,
      actor: 'cli',
    }) as { ok: boolean, approvalId: string }
    expect(pending1.ok).toBe(false)

    // Repeat identical pending approval reuses same approvalId and does NOT enqueue a second alert
    const pending2 = handleRpcConfigure(busContext.rpcContext, {
      method: 'configure',
      target: 'source',
      source: externalSource,
    }) as { approvalId: string }
    expect(pending2.approvalId).toBe(pending1.approvalId)
    expect(busContext.outbox.list({}).items).toHaveLength(1)

    // Mismatched approvalId throws 403
    expect(() =>
      handleRpcConfigure(busContext.rpcContext, {
        method: 'configure',
        target: 'deleteSource',
        id: 'ext-webhook',
        approvalId: pending1.approvalId,
      }),
    ).toThrow(HttpError)

    // Consume approval directly via upsertSource with matching approvalId
    const approvedUpsert = handleRpcConfigure(busContext.rpcContext, {
      method: 'configure',
      target: 'source',
      source: externalSource,
      approvalId: pending1.approvalId,
    }) as { ok: boolean }
    expect(approvedUpsert.ok).toBe(true)

    // patchSourceConfig: validation errors + prototype pollution guard + null deletion + deep merge
    expect(() => handleRpcConfigure(busContext.rpcContext, { method: 'configure', target: 'patchSourceConfig', id: '' })).toThrow(HttpError)
    expect(() => handleRpcConfigure(busContext.rpcContext, { method: 'configure', target: 'patchSourceConfig', id: 'ext-webhook' })).toThrow(HttpError)
    expect(() =>
      handleRpcConfigure(busContext.rpcContext, {
        method: 'configure',
        target: 'patchSourceConfig',
        id: 'unknown-src',
        configPatch: {},
      }),
    ).toThrow(HttpError)

    const patchPayload = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"dropMe":null,"nested":{"b":2,"c":3}}',
    ) as Record<string, unknown>
    const patched = handleRpcConfigure(busContext.rpcContext, {
      method: 'configure',
      target: 'patchSourceConfig',
      id: 'ext-webhook',
      configPatch: patchPayload,
      title: 'Updated Ext',
      enabled: false,
      mode: 'observe',
      modeOverride: 'off',
      schedule: '30s',
    }) as { ok: boolean, source: SourceRecord }
    expect(patched.ok).toBe(true)
    expect(patched.source.config).toEqual({ keep: 1, nested: { a: 1, b: 2, c: 3 } })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    // deleteSource + confirmApproval for deleteSource + error branches
    expect(() => handleRpcConfigure(busContext.rpcContext, { method: 'configure', target: 'deleteSource', id: '  ' })).toThrow(HttpError)
    busContext.store.sources.save({
      id: 'owner-src',
      title: 'Owner Src',
      kind: 'daemon',
      command: '',
      schedule: '',
      mode: SourceMode.Auto,
      config: { ownerOpenId: 'ou_src_owner' },
      enabled: true,
    })
    const pendingDel = handleRpcConfigure(busContext.rpcContext, {
      method: 'configure',
      target: 'deleteSource',
      id: 'ext-webhook',
    }) as { approvalId: string }
    const confirmedDel = handleRpcConfigure(busContext.rpcContext, {
      method: 'configure',
      target: 'confirmApproval',
      approvalId: pendingDel.approvalId,
    }) as { ok: boolean, deleted: boolean }
    expect(confirmedDel).toMatchObject({ ok: true, deleted: true })

    expect(() => handleRpcConfigure(busContext.rpcContext, { method: 'configure', target: 'confirmApproval', approvalId: '' })).toThrow(HttpError)
    expect(() => handleRpcConfigure(busContext.rpcContext, { method: 'configure', target: 'confirmApproval', approvalId: 'apr-missing' })).toThrow(HttpError)

    // Corrupted pending createSource without source payload -> 400
    const customApprovals = new Map([
      ['apr-corrupt', { approvalId: 'apr-corrupt', action: 'createSource' as const, sourceId: 's1', reason: 'r', createdAt: '2026-01-01T00:00:00.000Z' }],
    ])
    expect(() =>
      handleRpcConfigure(
        { ...busContext.rpcContext, pendingApprovals: customApprovals },
        { method: 'configure', target: 'confirmApproval', approvalId: 'apr-corrupt' },
      ),
    ).toThrow(HttpError)

    // Non-MCP direct management bypass (approved: true, cli/web actors vs untrusted actor with no alert channel)
    const directContext: BusRpcContext = { ...busContext.rpcContext, isMcpOrigin: false }
    busContext.store.sources.delete(BuiltinSourceId.Feishu)
    busContext.store.sources.delete('owner-src')
    busContext.store.policyVersions.save(
      PolicyConfigSchema.parse({ ownerOpenId: '', sourceCrudApproval: 'require_approval' }),
      'seed2',
    )
    const blockedUntrusted = handleRpcConfigure(directContext, {
      method: 'configure',
      target: 'deleteSource',
      id: 'nonexistent',
      actor: 'guest',
    }) as { ok: boolean }
    expect(blockedUntrusted.ok).toBe(false)

    const allowedCli = handleRpcConfigure(directContext, {
      method: 'configure',
      target: 'deleteSource',
      id: 'nonexistent',
      actor: 'cli:local',
    }) as { deleted: boolean }
    expect(allowedCli.deleted).toBe(false)

    const allowedApproved = handleRpcConfigure(directContext, {
      method: 'configure',
      target: 'deleteSource',
      id: 'nonexistent',
      approved: true,
    }) as { deleted: boolean }
    expect(allowedApproved.deleted).toBe(false)
  })

  it('covers candidate/handback fallback paths, reason normalization, and dispatch hop/error branches', () => {
    const busContext = createBusTestContext('famlr-cand-disp-')
    busContext.store.sources.save({
      id: 'local',
      title: 'Local',
      kind: SourceKind.Stream,
      command: '',
      schedule: '',
      mode: SourceMode.Auto,
      config: {},
      enabled: true,
    })

    // Dispatch on fresh unseeded policy store (policyVersions.current() === undefined)
    const unseededDispatch = handleRpcDispatch(busContext.rpcContext, {
      method: 'dispatch',
      action: 'create',
      title: 'Unseeded Dispatch',
      scope: 'Test unseeded policy',
      driver: 'claude',
    }) as { ok: boolean, ticket: Ticket }
    expect(unseededDispatch.ok).toBe(true)

    // Seed triggers for route / decideCandidate / handback
    for (const id of ['trg_r1', 'trg_r2', 'trg_r3', 'trg_r4', 'trg_hb_sub', 'trg_hb_unsub']) {
      busContext.engine.receive({
        id,
        source: 'local',
        threads: [{ source: 'local', id: `th_${id}` }],
        channel: { source: 'local', thread: { source: 'local', id: `th_${id}` } },
        actor: { source: 'local', id: 'owner' },
        isOwner: true,
        addressed: 'direct',
        strength: 'explicit',
        human: true,
        mode: 'auto',
        at: '2026-12-02T10:00:00.000Z',
        text: `text ${id}`,
        meta: {},
      })
    }

    expect(() => handleRpcRoute(busContext.rpcContext, { method: 'route', triggerId: 'trg_r1' })).toThrow(HttpError)

    // Route with full accept fields + valid & custom reason codes + message fallback
    const acceptedDecision = handleRpcRoute(busContext.rpcContext, {
      method: 'route',
      triggerId: 'trg_r1',
      outcome: {
        kind: 'accept',
        title: 'Full Accept',
        scope: 'Scope A',
        slug: 'full-accept',
        driver: 'claude',
        model: 'sonnet',
        repo: 'famlr',
        deliveryMode: 'main_review',
        silentWhenReady: false,
        acknowledgement: 'Starting',
        matchedRules: ['r1'],
        reasons: [
          { code: 'accepted', detail: 'explicit detail', ruleId: 'r1' },
          { code: 'custom_unknown_code', message: 'fallback message' },
        ],
      },
    }) as { ticketId: string }
    expect(acceptedDecision.ticketId).toBeTruthy()

    // Dispatch child & followup on a route-accepted ticket where autonomousHops is undefined
    const childFromRouteTicket = handleRpcDispatch(busContext.rpcContext, {
      method: 'dispatch',
      action: 'create',
      title: 'Child of route ticket',
      scope: 'Verify undefined parent autonomousHops',
      parentTicketId: acceptedDecision.ticketId,
    }) as { ok: boolean, ticket: Ticket }
    expect(childFromRouteTicket.ticket.autonomousHops).toBe(1)

    const followupOnRouteTicket = handleRpcDispatch(busContext.rpcContext, {
      method: 'dispatch',
      action: 'followup',
      ticketId: acceptedDecision.ticketId,
      text: 'Followup on ticket without initial autonomousHops',
    }) as { ok: boolean, reopened: boolean, ticket: Ticket }
    expect(followupOnRouteTicket.ticket.autonomousHops).toBe(1)

    // Attach via handleRpcRoute
    handleRpcRoute(busContext.rpcContext, {
      method: 'route',
      triggerId: 'trg_r2',
      attachTicketId: acceptedDecision.ticketId,
      note: 'route attach',
    })

    // Fallback engine without decideCandidate or handbackByInput methods
    const baseEngine = busContext.engine
    const legacyEngine: BusRpcEngine = {
      receive: baseEngine.receive.bind(baseEngine),
      evaluateDue: baseEngine.evaluateDue.bind(baseEngine),
      candidate: baseEngine.candidate.bind(baseEngine),
      candidateDelivered: baseEngine.candidateDelivered.bind(baseEngine),
      decide: baseEngine.decide.bind(baseEngine),
      attach: baseEngine.attach.bind(baseEngine),
      reevaluate: baseEngine.reevaluate.bind(baseEngine),
      dispatchCreate: baseEngine.dispatchCreate.bind(baseEngine),
      dispatchFollowup: baseEngine.dispatchFollowup.bind(baseEngine),
      assignmentStarted: baseEngine.assignmentStarted.bind(baseEngine),
      inputsDelivered: baseEngine.inputsDelivered.bind(baseEngine),
      inputsRead: baseEngine.inputsRead.bind(baseEngine),
      turnEnded: baseEngine.turnEnded.bind(baseEngine),
      deliveryFailed: baseEngine.deliveryFailed.bind(baseEngine),
      assignmentInterrupted: baseEngine.assignmentInterrupted.bind(baseEngine),
      report: baseEngine.report.bind(baseEngine),
      ack: baseEngine.ack.bind(baseEngine),
      followForContext: baseEngine.followForContext.bind(baseEngine),
      markUnrelated: baseEngine.markUnrelated.bind(baseEngine),
      unsubscribe: baseEngine.unsubscribe.bind(baseEngine),
      handback: baseEngine.handback.bind(baseEngine),
      stopTicket: baseEngine.stopTicket.bind(baseEngine),
      retryTicket: baseEngine.retryTicket.bind(baseEngine),
      note: baseEngine.note.bind(baseEngine),
      requestStatus: baseEngine.requestStatus.bind(baseEngine),
      reply: baseEngine.reply.bind(baseEngine),
      bindThread: baseEngine.bindThread.bind(baseEngine),
      fireDueWakeups: baseEngine.fireDueWakeups.bind(baseEngine),
      policyChanged: baseEngine.policyChanged.bind(baseEngine),
    }
    const legacyContext: BusRpcContext = {
      ...busContext.rpcContext,
      engine: legacyEngine,
      validateRouteDriver: driver => (driver === 'forbidden-drv' ? 'Driver forbidden' : undefined),
    }

    expect(() =>
      handleRpcDecideCandidate(legacyContext, {
        method: 'decideCandidate',
        evalId: 'wrong-eval',
        triggerId: 'trg_r3',
        decision: { kind: 'ignore', matchedRules: ['m1'], reasons: [{ code: 'ignored' }] },
      }),
    ).toThrow(HttpError)

    expect(() =>
      handleRpcDecideCandidate(legacyContext, {
        method: 'decideCandidate',
        evalId: baseEngine.candidate('trg_r3')!.evalId,
        triggerId: 'trg_r3',
        decision: { kind: 'accept', title: 'Bad', scope: 'Bad', driver: 'forbidden-drv' },
      }),
    ).toThrow(HttpError)

    const evalR3 = baseEngine.candidate('trg_r3')!
    handleRpcDecideCandidate(legacyContext, {
      method: 'decideCandidate',
      evalId: evalR3.evalId,
      triggerId: 'trg_r3',
      decision: { kind: 'ignore', matchedRules: ['m1'], reasons: [{ code: 'ignored' }] },
    })

    const evalR4 = baseEngine.candidate('trg_r4')!
    handleRpcDecideCandidate(legacyContext, {
      method: 'decideCandidate',
      evalId: evalR4.evalId,
      triggerId: 'trg_r4',
      decision: { kind: 'attach', ticketId: acceptedDecision.ticketId, note: 'legacy attach' },
    })

    // Legacy handback branches: unknownTicket, unknownInput, note without triggerId, ignore_unrelated, handback_to_main
    expect(() =>
      handleRpcHandback(legacyContext, { method: 'handback', ticketId: 'missing-tkt', inputId: 'i1', reason: 'r' }),
    ).toThrow(HttpError)
    expect(() =>
      handleRpcHandback(legacyContext, { method: 'handback', ticketId: acceptedDecision.ticketId, inputId: 'missing-inp', reason: 'r' }),
    ).toThrow(HttpError)

    baseEngine.note(acceptedDecision.ticketId, 'synthetic operator note')
    baseEngine.attach(acceptedDecision.ticketId, 'trg_hb_sub', 'sub attach')
    const subKey = threadKey({ source: 'local', id: 'th_trg_hb_sub' })
    const subThread = busContext.store.threads.get(subKey)!
    subThread.subscriptions.push(acceptedDecision.ticketId)
    busContext.store.threads.save(subThread)
    baseEngine.attach(acceptedDecision.ticketId, 'trg_hb_unsub', 'unsub attach')

    const ticketBeforeHb = busContext.store.tickets.get(acceptedDecision.ticketId)!
    const noteInput = ticketBeforeHb.inputs.find(item => item.kind === 'note')!
    const subInput = ticketBeforeHb.inputs.find(item => item.triggerId === 'trg_hb_sub')!
    const unsubInput = ticketBeforeHb.inputs.find(item => item.triggerId === 'trg_hb_unsub')!

    expect(
      handleRpcHandback(legacyContext, { method: 'handback', ticketId: acceptedDecision.ticketId, inputId: noteInput.id, reason: 'note' }),
    ).toEqual({ handedBack: false })
    expect(
      handleRpcHandback(legacyContext, {
        method: 'handback',
        ticketId: acceptedDecision.ticketId,
        inputId: subInput.id,
        reason: 'unrelated thread',
        scopeRelation: 'ignore_unrelated',
      }),
    ).toEqual({ handedBack: false, triggerId: 'trg_hb_sub' })
    expect(busContext.store.threads.get(subKey)?.subscriptions).not.toContain(acceptedDecision.ticketId)

    expect(
      handleRpcHandback(legacyContext, {
        method: 'handback',
        ticketId: acceptedDecision.ticketId,
        inputId: unsubInput.id,
        reason: 'handback to main',
      }),
    ).toEqual({ handedBack: true, triggerId: 'trg_hb_unsub' })

    // Trigger with empty threads array on ignore_unrelated + valid driver on legacyContext dispatch + direct_reply route
    busContext.store.triggers.save({
      id: 'trg_no_threads',
      source: 'local',
      threads: [],
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      strength: 'explicit',
      at: '2026-12-02T10:02:00.000Z',
      text: 'threadless',
      meta: {},
    })
    const tktWithThreadless = busContext.store.tickets.get(acceptedDecision.ticketId)!
    tktWithThreadless.inputs.push({
      id: 'inp_threadless',
      kind: 'trigger',
      triggerId: 'trg_no_threads',
      at: '2026-12-02T10:02:00.000Z',
      text: 'threadless',
      isOwner: true,
    })
    busContext.store.tickets.save(tktWithThreadless)
    expect(
      handleRpcHandback(legacyContext, {
        method: 'handback',
        ticketId: acceptedDecision.ticketId,
        inputId: 'inp_threadless',
        reason: 'no thread',
        scopeRelation: 'ignore_unrelated',
      }),
    ).toEqual({ handedBack: false, triggerId: 'trg_no_threads' })

    busContext.engine.receive({
      id: 'trg_direct_r',
      source: 'local',
      threads: [{ source: 'local', id: 'th_direct_r' }],
      channel: { source: 'local', thread: { source: 'local', id: 'th_direct_r' } },
      actor: { source: 'local', id: 'owner' },
      isOwner: true,
      addressed: 'direct',
      strength: 'explicit',
      human: true,
      mode: 'auto',
      at: '2026-12-02T10:03:00.000Z',
      text: 'direct reply test',
      meta: {},
    })
    handleRpcRoute(legacyContext, {
      method: 'route',
      triggerId: 'trg_direct_r',
      outcome: {
        kind: 'direct_reply',
        text: 'Quick answer',
        matchedRules: ['m_dir'],
        reasons: [{ code: 'direct_reply' }],
      },
    })

    // handleRpcDispatch validation, hop limits, reopen, and DomainError mapping
    busContext.store.policyVersions.save(PolicyConfigSchema.parse({ maxAutonomousHops: 2 }), 'hops')
    expect(() => handleRpcDispatch(legacyContext, { method: 'dispatch', action: 'create', title: '  ', scope: 's' })).toThrow(HttpError)
    expect(() => handleRpcDispatch(legacyContext, { method: 'dispatch', action: 'create', title: 't', scope: 's', driver: 'forbidden-drv' })).toThrow(HttpError)
    expect(() => handleRpcDispatch(legacyContext, { method: 'dispatch', action: 'create', title: 't', scope: 's', parentTicketId: 'no-parent' })).toThrow(HttpError)

    const hop1 = handleRpcDispatch(legacyContext, {
      method: 'dispatch',
      action: 'create',
      title: 'Hop 1',
      scope: 'S1',
      driver: 'claude',
      repo: 'famlr',
      deliveryMode: 'engine_auto',
      silentWhenReady: true,
    }) as { ok: boolean, ticket: Ticket }
    const hop2 = handleRpcDispatch(legacyContext, {
      method: 'dispatch',
      action: 'create',
      title: 'Hop 2',
      scope: 'S2',
      parentTicketId: hop1.ticket.id,
    }) as { ok: boolean, ticket: Ticket }
    expect(() =>
      handleRpcDispatch(legacyContext, {
        method: 'dispatch',
        action: 'create',
        title: 'Hop 3 Exceeded',
        scope: 'S3',
        parentTicketId: hop2.ticket.id,
      }),
    ).toThrow(HttpError)

    expect(() => handleRpcDispatch(legacyContext, { method: 'dispatch', action: 'followup', ticketId: 'no-tkt', text: 'hi' })).toThrow(HttpError)
    expect(() => handleRpcDispatch(legacyContext, { method: 'dispatch', action: 'followup', ticketId: hop2.ticket.id, text: 'exceed' })).toThrow(HttpError)

    // Complete hop1 as ready, then followup reopens it (reopened: true)
    baseEngine.report(hop1.ticket.id, { state: 'ready', summary: 'done', at: '2026-12-02T10:05:00.000Z' })
    const reopened = handleRpcDispatch(legacyContext, {
      method: 'dispatch',
      action: 'followup',
      ticketId: hop1.ticket.id,
      text: 'Reopen for check',
    }) as { ok: boolean, reopened: boolean }
    expect(reopened).toMatchObject({ ok: true, reopened: true })

    // Stopping ticket and attempting followup maps DomainError -> 409 HttpError
    busContext.store.policyVersions.save(PolicyConfigSchema.parse({ maxAutonomousHops: 5 }), 'hops5')
    baseEngine.stopTicket(hop1.ticket.id, 'stopped')
    expect(() =>
      handleRpcDispatch(legacyContext, {
        method: 'dispatch',
        action: 'followup',
        ticketId: hop1.ticket.id,
        text: 'cannot reopen stopped',
      }),
    ).toThrow(HttpError)

    // Unknown DomainError / non-DomainError in toHttpDispatchError
    const throwingEngineContext: BusRpcContext = {
      ...legacyContext,
      engine: {
        ...legacyEngine,
        dispatchCreate: () => {
          throw new DomainError('unknownTicket', 'missing target')
        },
      },
    }
    expect(() => handleRpcDispatch(throwingEngineContext, { method: 'dispatch', action: 'create', title: 't', scope: 's' })).toThrow(HttpError)

    const rawThrowContext: BusRpcContext = {
      ...legacyContext,
      engine: {
        ...legacyEngine,
        dispatchCreate: () => {
          throw new TypeError('unexpected failure')
        },
      },
    }
    expect(() => handleRpcDispatch(rawThrowContext, { method: 'dispatch', action: 'create', title: 't', scope: 's' })).toThrow(TypeError)
  })

  it('prevents executor BusClient from falling back to runtime/bus.token and covers local-chat & permissions edge cases', async () => {
    const home = makeTemporaryDirectory('famlr-bus-client-')
    fs.mkdirSync(path.join(home, 'runtime'), { recursive: true })
    fs.writeFileSync(path.join(home, 'runtime', 'bus.token'), 'secret-admin-token\n', 'utf8')
    const socketPath = path.join(home, 'raw-probe.sock')

    const observedHeaders: http.IncomingHttpHeaders[] = []
    const probeServer = http.createServer((request, response) => {
      observedHeaders.push(request.headers)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ status: 'ok' }))
    })
    await new Promise<void>(resolve => probeServer.listen(socketPath, resolve))
    cleanups.push(async () => new Promise<void>(resolve => probeServer.close(() => resolve())))

    delete process.env.FAMLR_BUS_TOKEN
    process.env.FAMLR_ROLE = 'executor'
    const executorClient = new BusClient(socketPath, { famlrHome: home })
    await executorClient.rpc({ method: 'daemonStatus' })
    expect(observedHeaders[0]?.authorization).toBeUndefined()
    expect(observedHeaders[0]?.[BUS_ORIGIN_HEADER_NAME]).toBe('mcp')

    process.env.FAMLR_ROLE = 'main'
    const mainClient = new BusClient(socketPath, { famlrHome: home })
    await mainClient.rpc({ method: 'daemonStatus' })
    expect(observedHeaders[1]?.authorization).toBe('Bearer secret-admin-token')
    expect(observedHeaders[1]?.[BUS_ORIGIN_HEADER_NAME]).toBe('mcp')

    // local-chat timeout and missing drainer guard
    const emptyReplies = await runLocalOutboxDrainer(
      {
        claimOutbox: async () => [],
        settleOutbox: async () => {},
      },
      { timeoutMs: 20, pollIntervalMs: 10 },
    )
    expect(emptyReplies).toEqual([])

    await expect(
      sendLocalMessage(
        { submitTrigger: async () => ({ id: 't1', status: 'stored' }) },
        'hello',
        { waitTimeoutMs: 50 },
      ),
    ).rejects.toThrow('BusClient claimOutbox and settleOutbox are required')

    // BusError properties & permissions remaining branches
    const busError = new BusError(422, { code: 'bad', message: 'invalid', issues: ['i1'] })
    expect(busError.issues).toEqual(['i1'])

    expect(verifyWebAccess({
      requiredAccess: 'owner',
      configuredToken: 'tok',
      cookieHeader: 'other_a=1; other_b=2',
    })).toEqual({ allowed: false, shouldSetCookie: false })

    expect(verifyWebMutationOriginAndHost({
      method: 'POST',
      isTokenConfigured: true,
      hostHeader: '127.0.0.1:4310',
      secFetchSiteHeader: 'cross-site',
    })).toEqual({
      allowed: false,
      reason: 'Cross-site browser mutation blocked (Sec-Fetch-Site: cross-site)',
    })

    // BusServer auth/401/403/404 and duplicate-listen EADDRINUSE branches
    const serverContext = createBusTestContext('famlr-bus-srv-edge-')
    serverContext.store.sources.save({
      id: 'local',
      title: 'Local',
      kind: SourceKind.Stream,
      command: '',
      schedule: '',
      mode: SourceMode.Auto,
      config: {},
      enabled: true,
    })
    const authSock = path.join(serverContext.home, 'authed.sock')
    const authedServer = new BusServer({
      store: serverContext.store,
      outbox: serverContext.outbox,
      engine: serverContext.engine,
      authTokens: { admin: 'adm-tok', executor: 'exe-tok' },
      unlinkStaleSocket: true,
    })
    await authedServer.listen(authSock)
    cleanups.push(async () => authedServer.close())

    const duplicateServer = new BusServer({
      store: serverContext.store,
      outbox: serverContext.outbox,
      engine: serverContext.engine,
      unlinkStaleSocket: false,
    })
    await expect(duplicateServer.listen(authSock)).rejects.toThrow()

    const unauthClient = new BusClient(authSock, { ignoreEnvToken: true })
    await expect(unauthClient.rpc({ method: 'daemonStatus' })).rejects.toMatchObject({ statusCode: 401 })

    const execClient = new BusClient(authSock, { token: 'exe-tok' })
    await expect(execClient.getCursor('local')).rejects.toMatchObject({ statusCode: 403 })

    const admClient = new BusClient(authSock, { token: 'adm-tok' })
    await expect(admClient.getCursor('missing-src')).rejects.toMatchObject({ statusCode: 404 })
    await expect(admClient.settleOutbox('missing-outbox', { status: 'sent' })).rejects.toMatchObject({ statusCode: 404 })
  })
})
