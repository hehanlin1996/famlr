import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { runCronSourceCli } from './cron/index.ts'

export * from './cron/index.ts'

const isDirectExecution
  = typeof process.argv[1] === 'string'
    && (path.basename(process.argv[1]) === 'cron.ts' || path.basename(process.argv[1]) === 'cron.js')
    && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

async function runDirectCronCli(): Promise<void> {
  try {
    await runCronSourceCli()
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (isDirectExecution) {
  void runDirectCronCli()
}
