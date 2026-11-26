#!/usr/bin/env node
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  attachAgent,
  daemonStartBackground,
  daemonStartForeground,
  daemonStatus,
  daemonStop,
  policyHistory,
  policyPause,
  policyResume,
  policyRollback,
  policyShow,
  resolveFamlrHome,
  runInternalCommand,
  runSendCommand,
  sourcesDisable,
  sourcesEnable,
  sourcesList,
  sourcesLogs,
  sourcesShow,
  ticketsList,
  ticketsRetry,
  ticketsShow,
  ticketsStop,
} from './commands.ts'
import { initFamlrHome } from './init.ts'

const HELP_TEXT = `famlr - Personal assistant & task orchestrator

Usage:
  famlr [--home <dir>] <command> [options]

Commands:
  init [--owner-open-id <ou_xxx>] [--enable-feishu]
  daemon <start [--foreground] | stop | restart | status>
  send "<message>" [--thread <id>] [--wait | --no-wait]
  tickets [list | show <id> | stop <id> | retry <id>]
  sources [list | show <id> | logs <id> | enable <id> | disable <id>]
  policy [show | pause | resume | history | rollback <rev>]
  attach [main | <ticket-id>]
  internal <hook-event | source-cron | source-feishu>
`

function takeGlobalFlags(argv: string[]): { home?: string; rest: string[] } {
  let home: string | undefined
  const rest: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--home' && argv[i + 1]) {
      home = argv[i + 1]
      i += 1
    } else {
      rest.push(argv[i])
    }
  }
  return { home, rest }
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : undefined
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const { home, rest } = takeGlobalFlags(argv)
  const famlrHome = resolveFamlrHome(home)
  const [cmd, sub, ...tail] = rest

  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    process.stdout.write(HELP_TEXT)
    return 0
  }

  switch (cmd) {
    case 'init': {
      const allArgs = [sub, ...tail].filter((x): x is string => Boolean(x))
      const ownerOpenId = getFlagValue(allArgs, '--owner-open-id')
      const enableFeishu = allArgs.includes('--enable-feishu') ? true : undefined
      const result = await initFamlrHome(famlrHome, { ownerOpenId, enableFeishu })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return 0
    }

    case 'daemon': {
      const action = sub ?? 'status'
      if (action === 'status') {
        process.stdout.write(`${JSON.stringify(await daemonStatus(famlrHome), null, 2)}\n`)
        return 0
      }
      if (action === 'start') {
        if (tail.includes('--foreground')) {
          await daemonStartForeground(famlrHome)
          return 0
        }
        const status = await daemonStartBackground(famlrHome, process.argv[1])
        process.stdout.write(`${JSON.stringify(status, null, 2)}\n`)
        return 0
      }
      if (action === 'stop') {
        process.stdout.write(`${JSON.stringify(await daemonStop(famlrHome), null, 2)}\n`)
        return 0
      }
      if (action === 'restart') {
        await daemonStop(famlrHome)
        const status = await daemonStartBackground(famlrHome, process.argv[1])
        process.stdout.write(`${JSON.stringify(status, null, 2)}\n`)
        return 0
      }
      throw new Error(`Unknown daemon action: ${action}`)
    }

    case 'send': {
      const args = [sub, ...tail].filter((x): x is string => Boolean(x))
      const threadId = getFlagValue(args, '--thread')
      const wait = args.includes('--no-wait') ? false : true
      const messageParts: string[] = []
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '--thread') {
          i += 1
          continue
        }
        if (args[i] === '--wait' || args[i] === '--no-wait') {
          continue
        }
        messageParts.push(args[i])
      }
      const text = messageParts.join(' ').trim()
      if (!text) {
        throw new Error('Usage: famlr send "<message>" [--thread <id>] [--wait]')
      }
      const res = await runSendCommand({ famlrHome, text, threadId, wait })
      if (res.replies.length > 0) {
        for (const reply of res.replies) {
          process.stdout.write(`${reply}\n`)
        }
      } else {
        process.stdout.write(`${JSON.stringify(res)}\n`)
      }
      return 0
    }

    case 'tickets': {
      const action = sub ?? 'list'
      if (action === 'list') {
        const ended = tail.includes('--ended') ? true : tail.includes('--active') ? false : undefined
        process.stdout.write(`${JSON.stringify(await ticketsList(famlrHome, ended), null, 2)}\n`)
        return 0
      }
      const id = tail[0]
      if (!id) throw new Error(`Usage: famlr tickets ${action} <id>`)
      if (action === 'show') {
        process.stdout.write(`${JSON.stringify(await ticketsShow(famlrHome, id), null, 2)}\n`)
        return 0
      }
      if (action === 'stop') {
        const reason = getFlagValue(tail.slice(1), '--reason')
        process.stdout.write(`${JSON.stringify(await ticketsStop(famlrHome, id, reason), null, 2)}\n`)
        return 0
      }
      if (action === 'retry') {
        process.stdout.write(`${JSON.stringify(await ticketsRetry(famlrHome, id), null, 2)}\n`)
        return 0
      }
      throw new Error(`Unknown tickets action: ${action}`)
    }

    case 'sources': {
      const action = sub ?? 'list'
      if (action === 'list') {
        process.stdout.write(`${JSON.stringify(await sourcesList(famlrHome), null, 2)}\n`)
        return 0
      }
      const id = tail[0]
      if (!id) throw new Error(`Usage: famlr sources ${action} <id>`)
      if (action === 'show') {
        process.stdout.write(`${JSON.stringify(await sourcesShow(famlrHome, id), null, 2)}\n`)
        return 0
      }
      if (action === 'logs') {
        const lines = Number(getFlagValue(tail.slice(1), '--lines') ?? '100')
        process.stdout.write(`${sourcesLogs(famlrHome, id, Number.isFinite(lines) ? lines : 100)}\n`)
        return 0
      }
      if (action === 'enable') {
        process.stdout.write(`${JSON.stringify(await sourcesEnable(famlrHome, id), null, 2)}\n`)
        return 0
      }
      if (action === 'disable') {
        process.stdout.write(`${JSON.stringify(await sourcesDisable(famlrHome, id), null, 2)}\n`)
        return 0
      }
      throw new Error(`Unknown sources action: ${action}`)
    }

    case 'policy': {
      const action = sub ?? 'show'
      if (action === 'show') {
        process.stdout.write(`${JSON.stringify(await policyShow(famlrHome), null, 2)}\n`)
        return 0
      }
      if (action === 'pause') {
        process.stdout.write(`${JSON.stringify(await policyPause(famlrHome), null, 2)}\n`)
        return 0
      }
      if (action === 'resume') {
        process.stdout.write(`${JSON.stringify(await policyResume(famlrHome), null, 2)}\n`)
        return 0
      }
      if (action === 'history') {
        process.stdout.write(`${JSON.stringify(policyHistory(famlrHome), null, 2)}\n`)
        return 0
      }
      if (action === 'rollback') {
        const rev = Number(tail[0])
        if (!Number.isInteger(rev) || rev <= 0) {
          throw new Error('Usage: famlr policy rollback <revision>')
        }
        process.stdout.write(`${JSON.stringify(await policyRollback(famlrHome, rev), null, 2)}\n`)
        return 0
      }
      throw new Error(`Unknown policy action: ${action}`)
    }

    case 'attach': {
      return attachAgent(sub ?? 'main')
    }

    case 'internal': {
      if (!sub) throw new Error('Usage: famlr internal <hook-event | source-cron | source-feishu>')
      return runInternalCommand(famlrHome, sub, tail)
    }

    default:
      throw new Error(`Unknown command: ${cmd}. Run \`famlr --help\` for usage.`)
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href

if (isDirectExecution) {
  runCli()
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 1
    })
}
