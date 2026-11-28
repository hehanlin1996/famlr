import process from 'node:process'
import { startWebServer } from './server.ts'

export { startWebServer, type WebServerHandle, type WebServerOptions } from './server.ts'

function parseWebFlags(arguments_: string[]): { host: string, port: number } {
  let host = '127.0.0.1'
  let port = 4310

  for (let index = 0; index < arguments_.length; index += 1) {
    const token = arguments_[index]
    if (token === '--host') {
      const next = arguments_.at(index + 1)
      if (next === undefined || next === '') {
        throw new Error('Usage: famlr web [--host <addr>] [--port <port>]')
      }
      host = next
      index += 1
      continue
    }
    if (token === '--port') {
      const next = Number(arguments_.at(index + 1))
      if (!Number.isSafeInteger(next) || next <= 0 || next > 65_535) {
        throw new Error(`Invalid --port value: ${arguments_.at(index + 1) ?? ''}`)
      }
      port = next
      index += 1
      continue
    }
    throw new Error(`Unknown web option: ${token}`)
  }

  return { host, port }
}

export async function runWebCommand(famlrHome: string, arguments_: string[]): Promise<number> {
  const { host, port } = parseWebFlags(arguments_)
  const handle = await startWebServer({ famlrHome, host, port })
  process.stdout.write(`famlr web listening on ${handle.url}\n`)

  await new Promise<void>((resolve) => {
    let isStopping = false
    const shutdown = (): void => {
      if (isStopping) {
        return
      }
      isStopping = true
      process.off('SIGINT', shutdown)
      process.off('SIGTERM', shutdown)
      void handle.close().finally(resolve)
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  })
  return 0
}
