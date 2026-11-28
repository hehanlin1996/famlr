import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { logStderr } from '../core/index.ts'
import { runFeishuSourceCli } from './feishu/index.ts'

export * from './feishu/index.ts'

const isDirectExecution
  = typeof process.argv[1] === 'string'
    && (path.basename(process.argv[1]) === 'feishu.ts' || path.basename(process.argv[1]) === 'feishu.js')
    && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

async function runDirectFeishuCli(): Promise<void> {
  try {
    await runFeishuSourceCli()
  }
  catch (error) {
    logStderr('feishu', 'cli.error', {
      error: error instanceof Error ? error.message : String(error),
    })
    process.exitCode = 1
  }
}

if (isDirectExecution) {
  void runDirectFeishuCli()
}
