import fs from 'node:fs'
import path from 'node:path'
import { BusClient } from '../../bus/client.ts'
import { resolveSocketPath } from '../../shared/runtime.ts'
import { openSqliteStore } from '../../store/index.ts'

const OFFLINE_SOCKET_ERROR_CODES: ReadonlySet<string> = new Set([
  'ENOENT',
  'ECONNREFUSED',
  'ENOTSOCK',
])

export async function tryBusRpc<T>(
  famlrHome: string,
  request: Parameters<BusClient['rpc']>[0],
): Promise<T | undefined> {
  const socketPath = resolveSocketPath(famlrHome)
  if (!fs.existsSync(socketPath))
    return undefined
  const client = new BusClient(socketPath, { famlrHome })
  try {
    return await client.rpc<T>(request)
  }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== undefined && OFFLINE_SOCKET_ERROR_CODES.has(code)) {
      return undefined
    }
    throw error
  }
}

export function withStore<T>(
  famlrHome: string,
  function_: (store: ReturnType<typeof openSqliteStore>) => T,
): T {
  const databasePath = path.join(famlrHome, 'state.db')
  const store = openSqliteStore(databasePath)
  try {
    return function_(store)
  }
  finally {
    store.close()
  }
}
