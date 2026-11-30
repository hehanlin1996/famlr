import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MAX_SHORT_TEMPORARY_ROOT_BYTES = 52

/**
 * Resolves a short, user-owned temporary directory root for Unix-socket tests even when
 * the host environment sets a deeply nested `TMPDIR` (e.g. macOS `/var/folders/...` or CI sandboxes).
 */
export function resolveShortTestTemporaryRoot(): string {
  const defaultTemporary = os.tmpdir()
  if (Buffer.byteLength(defaultTemporary) <= MAX_SHORT_TEMPORARY_ROOT_BYTES) {
    return defaultTemporary
  }
  const userCacheRoot = path.join(os.homedir(), '.cache', 'famlr-vt')
  if (Buffer.byteLength(userCacheRoot) <= MAX_SHORT_TEMPORARY_ROOT_BYTES) {
    fs.mkdirSync(userCacheRoot, { recursive: true, mode: 0o700 })
    return userCacheRoot
  }
  return defaultTemporary
}

export function createShortTestTemporaryDirectory(prefix = 'famlr-test-'): string {
  return fs.mkdtempSync(path.join(resolveShortTestTemporaryRoot(), prefix))
}
