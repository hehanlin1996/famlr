import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const MAX_SHORT_TEMPORARY_ROOT_BYTES = 52
const temporaryRootCache: { value?: string } = {}

function isExecutableTemporaryRoot(directory: string): boolean {
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const probePath = path.join(directory, `.famlr-exec-probe-${process.pid}-${Date.now()}`)
    fs.writeFileSync(probePath, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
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
 * Resolves a short, user-owned, executable temporary directory root for Unix-socket and
 * executable-shim tests even when `TMPDIR` is deeply nested or `/tmp` is mounted `noexec`.
 */
export function resolveShortTestTemporaryRoot(): string {
  if (temporaryRootCache.value !== undefined && fs.existsSync(temporaryRootCache.value)) {
    return temporaryRootCache.value
  }
  const candidates = [
    os.tmpdir(),
    path.join(os.homedir(), '.cache', 'famlr-vt'),
    path.join(process.cwd(), '.cache', 'famlr-vt'),
  ]
  for (const candidate of candidates) {
    if (
      Buffer.byteLength(candidate) <= MAX_SHORT_TEMPORARY_ROOT_BYTES
      && isExecutableTemporaryRoot(candidate)
    ) {
      temporaryRootCache.value = candidate
      return candidate
    }
  }
  const fallback = candidates.find(candidate => isExecutableTemporaryRoot(candidate)) ?? os.tmpdir()
  temporaryRootCache.value = fallback
  return fallback
}

export function createShortTestTemporaryDirectory(prefix = 'famlr-test-'): string {
  return fs.mkdtempSync(path.join(resolveShortTestTemporaryRoot(), prefix))
}
