import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { key } from '../../shared/ids.ts'

const SHIM_FILE_MODE = 0o755
const SHIM_DIR_MODE = 0o700
const CHECK_EMPTY_REAL_BIN = 'if [ -z "$REAL_BIN" ]; then'
const EXEC_REAL_BIN_LINE = 'exec "$REAL_BIN" "$@"'

export interface ResolveShimDirectoryOptions {
  homeDir?: string
  isExecutableDir?: (directory: string) => boolean
}

export interface ExecutorSandboxOptions extends ResolveShimDirectoryOptions {
  runtimeDir: string
  famlrInvocation?: readonly string[]
  basePath?: string
}

function shBrace(expression: string): string {
  return ['$', '{', expression, '}'].join('')
}

function quotePosixSingle(value: string): string {
  const escaped = value.replaceAll('\'', String.raw`'\''`)
  return `'${escaped}'`
}

function tryRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath)
  }
  catch {
    return targetPath
  }
}

/**
 * Probes whether a directory resides on a filesystem allowing script execution (`X_OK`),
 * returning `false` when `/tmp` or `runtimeDir` is mounted with `noexec`.
 */
export function isDirectoryExecutable(directory: string): boolean {
  try {
    fs.mkdirSync(directory, { recursive: true, mode: SHIM_DIR_MODE })
    const probePath = path.join(directory, `.famlr-exec-probe-${process.pid}-${Date.now()}`)
    fs.writeFileSync(probePath, '#!/bin/sh\nexit 0\n', { mode: SHIM_DIR_MODE })
    try {
      fs.accessSync(probePath, fs.constants.X_OK)
      return true
    }
    finally {
      fs.rmSync(probePath, { force: true })
    }
  }
  catch {
    return false
  }
}

/**
 * Resolves an `execve`-capable directory for executor CLI shims, preferring `<runtimeDir>/bin`
 * and falling back to `~/.cache/famlr-exec-shims/<hash>` when `<runtimeDir>` sits on `noexec`.
 */
export function resolveExecutorShimDirectory(
  runtimeDirectory: string,
  options?: ResolveShimDirectoryOptions,
): string {
  const checkExecutable = options?.isExecutableDir ?? isDirectoryExecutable
  const runtimeBin = path.join(runtimeDirectory, 'bin')
  if (checkExecutable(runtimeBin)) {
    return runtimeBin
  }
  const fallback = path.join(
    options?.homeDir ?? os.homedir(),
    '.cache',
    'famlr-exec-shims',
    key('shim', path.resolve(runtimeDirectory)),
  )
  fs.mkdirSync(fallback, { recursive: true, mode: SHIM_DIR_MODE })
  return fallback
}

function buildPathStripBlock(shimDirectory: string, realShimDirectory: string): string[] {
  return [
    `SHIM_DIR=${quotePosixSingle(shimDirectory)}`,
    `SHIM_REAL_DIR=${quotePosixSingle(realShimDirectory)}`,
    'CLEAN_PATH=""',
    'OLD_IFS="$IFS"',
    'IFS=":"',
    `for entry in ${shBrace('PATH:-')}; do`,
    '  if [ -n "$entry" ] && [ "$entry" != "$SHIM_DIR" ] && [ "$entry" != "$SHIM_REAL_DIR" ]; then',
    '    if [ -z "$CLEAN_PATH" ]; then',
    '      CLEAN_PATH="$entry"',
    '    else',
    '      CLEAN_PATH="$CLEAN_PATH:$entry"',
    '    fi',
    '  fi',
    'done',
    'IFS="$OLD_IFS"',
    'export PATH="$CLEAN_PATH"',
  ]
}

function buildLarkCliShimScript(shimDirectory: string, realShimDirectory: string): string {
  return [
    '#!/bin/sh',
    'set -eu',
    'is_allowed_readonly() {',
    `  if [ "${shBrace('1:-')}" = "--profile" ]; then`,
    '    if [ "$#" -lt 2 ]; then',
    '      return 1',
    '    fi',
    '    shift 2',
    `  elif [ "${shBrace('1#--profile=')}" != "${shBrace('1:-')}" ]; then`,
    '    shift 1',
    '  fi',
    `  if [ "${shBrace('1:-')}" != "im" ]; then`,
    '    return 1',
    '  fi',
    `  case "${shBrace('2:-')}" in`,
    '    +messages-mget|+threads-messages-list|+chat-messages-list|+messages-resources-download)',
    '      return 0',
    '      ;;',
    '    *)',
    '      return 1',
    '      ;;',
    '  esac',
    '}',
    'if ! is_allowed_readonly "$@"; then',
    '  echo "[famlr-sandbox] Direct lark-cli write commands are forbidden in executor panes; use famlr_complete / famlr_progress." >&2',
    '  exit 126',
    'fi',
    ...buildPathStripBlock(shimDirectory, realShimDirectory),
    'REAL_BIN="$(command -v lark-cli || true)"',
    CHECK_EMPTY_REAL_BIN,
    '  echo "[famlr-sandbox] lark-cli executable not found on host PATH." >&2',
    '  exit 127',
    'fi',
    EXEC_REAL_BIN_LINE,
    '',
  ].join('\n')
}

function buildFamlrShimScript(
  shimDirectory: string,
  realShimDirectory: string,
  famlrInvocation?: readonly string[],
): string {
  const hasExplicitTarget = famlrInvocation !== undefined
    && famlrInvocation.length > 0
    && !(famlrInvocation.length === 1 && famlrInvocation[0] === 'famlr')
  const delegateLines = hasExplicitTarget
    ? [`exec ${famlrInvocation.map(part => quotePosixSingle(part)).join(' ')} "$@"`]
    : [
        ...buildPathStripBlock(shimDirectory, realShimDirectory),
        'REAL_BIN="$(command -v famlr || true)"',
        CHECK_EMPTY_REAL_BIN,
        '  echo "[famlr-sandbox] famlr executable not found on host PATH." >&2',
        '  exit 127',
        'fi',
        EXEC_REAL_BIN_LINE,
      ]

  return [
    '#!/bin/sh',
    'set -eu',
    `if [ "${shBrace('1:-')}" != "internal" ] || [ "${shBrace('2:-')}" != "hook-event" ]; then`,
    '  echo "[famlr-sandbox] Direct famlr CLI commands are forbidden in executor panes; only internal hook-event is permitted." >&2',
    '  exit 126',
    'fi',
    'export FAMLR_ROLE=executor',
    ...delegateLines,
    '',
  ].join('\n')
}

function writeExecutableShim(filePath: string, content: string): void {
  fs.rmSync(filePath, { force: true })
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: SHIM_FILE_MODE })
}

/**
 * Writes read-only `lark-cli` and `famlr` CLI shims (`0o755`) for an executor pane
 * and returns `shimBinDir` plus the prepended `PATH` string.
 */
export function installExecutorSandboxShims(
  options: ExecutorSandboxOptions,
): { shimBinDir: string, pathEnv: string } {
  const shimBinDirectory = resolveExecutorShimDirectory(options.runtimeDir, options)
  const realShimDirectory = tryRealpath(shimBinDirectory)
  writeExecutableShim(
    path.join(shimBinDirectory, 'lark-cli'),
    buildLarkCliShimScript(shimBinDirectory, realShimDirectory),
  )
  writeExecutableShim(
    path.join(shimBinDirectory, 'famlr'),
    buildFamlrShimScript(shimBinDirectory, realShimDirectory, options.famlrInvocation),
  )

  const currentPath = options.basePath ?? process.env.PATH ?? ''
  const segments = currentPath
    .split(path.delimiter)
    .filter(segment => segment !== '' && segment !== shimBinDirectory && segment !== realShimDirectory)
  const pathEnvironment = [shimBinDirectory, ...segments].join(path.delimiter)
  return { shimBinDir: shimBinDirectory, pathEnv: pathEnvironment }
}
