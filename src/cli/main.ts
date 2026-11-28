#!/usr/bin/env node
import fs from 'node:fs'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { runWebCommand } from '../web/index.ts'
import {
  attachAgent,
  daemonStartBackground,
  daemonStartForeground,
  daemonStatus,
  daemonStop,
  goalsList,
  goalsShow,
  goalsUpdateStatus,
  parseLifecycleFlags,
  policyHistory,
  policyPause,
  policyResume,
  policyRollback,
  policyShow,
  resolveFamlrHome,
  restartAll,
  runDoctorCommand,
  runInternalCommand,
  runLogsCommand,
  runSendCommand,
  sourcesDisable,
  sourcesEnable,
  sourcesList,
  sourcesLogs,
  sourcesShow,
  startAll,
  statusAll,
  stopAll,
  ticketsList,
  ticketsRetry,
  ticketsShow,
  ticketsStop,
} from './commands/index.ts'
import { initFamlrHome } from './init.ts'
import { runTraceCommand } from './trace.ts'

const HELP_TEXT = `famlr - Personal assistant & task orchestrator

Usage:
  famlr [--home <dir>] <command> [options]

Commands:
  init [--owner-open-id <ou_xxx>] [--enable-feishu] [--lark-profile <profile>]
  doctor [--json]
  start [--host <addr>] [--port <port>] [--no-web]
  stop
  restart [--host <addr>] [--port <port>] [--no-web]
  status
  daemon <start [--foreground] | stop | restart | status>
  send "<message>" [--thread <id>] [--wait | --no-wait] [--timeout <ms>]
  tickets [list | show <id> | stop <id> | retry <id>]
  goals [list | show <id> | pause <id> | resume <id> | close <id>]
  sources [list | show <id> | logs <id> | enable <id> | disable <id>]
  policy [show | pause | resume | history | rollback <rev>]
  trace [<id>] [--limit <n>] [--json]
  logs [<target>] [--lines <n>] [-f | --follow]
  web [start [--foreground] | stop | restart | status] [--host <addr>] [--port <port>]
  attach [main | <ticket-id>]
  internal <hook-event | source-cron | source-feishu | source-telemetry>
`

function takeGlobalFlags(argv: string[]): { home?: string, rest: string[] } {
  let home: string | undefined
  const rest: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--home') {
      const nextValue = argv.at(index + 1)
      if (nextValue !== undefined && nextValue !== '') {
        home = nextValue
        index += 1
        continue
      }
    }
    rest.push(argv[index])
  }
  return { home, rest }
}

function getFlagValue(arguments_: string[], flag: string): string | undefined {
  const index = arguments_.indexOf(flag)
  if (index === -1) {
    return undefined
  }
  const nextValue = arguments_.at(index + 1)
  return nextValue !== undefined && nextValue !== '' ? nextValue : undefined
}

async function handleInitCommand(famlrHome: string, sub: string | undefined, tail: string[]): Promise<number> {
  const allArguments = [sub, ...tail].filter((x): x is string => Boolean(x))
  const ownerOpenId = getFlagValue(allArguments, '--owner-open-id')
  const larkCliProfile = getFlagValue(allArguments, '--lark-profile')
  const enableFeishu = allArguments.includes('--enable-feishu') ? true : undefined
  const result = await initFamlrHome(famlrHome, { ownerOpenId, enableFeishu, larkCliProfile })
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  return 0
}

async function handleDaemonCommand(famlrHome: string, sub: string | undefined, tail: string[]): Promise<number> {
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

function parseSendTimeout(rawTimeout: string | undefined): number | undefined {
  if (rawTimeout === undefined) {
    return undefined
  }
  const timeoutMs = Number(rawTimeout)
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error(`Invalid --timeout value: ${rawTimeout}`)
  }
  return timeoutMs
}

function collectSendText(arguments_: string[]): string {
  const messageParts: string[] = []
  for (let index = 0; index < arguments_.length; index += 1) {
    const token = arguments_[index]
    if (token === '--thread' || token === '--timeout') {
      index += 1
      continue
    }
    if (token !== '--wait' && token !== '--no-wait') {
      messageParts.push(token)
    }
  }
  const text = messageParts.join(' ').trim()
  if (!text) {
    throw new Error('Usage: famlr send "<message>" [--thread <id>] [--wait | --no-wait] [--timeout <ms>]')
  }
  return text
}

async function handleSendCommand(famlrHome: string, sub: string | undefined, tail: string[]): Promise<number> {
  const arguments_ = [sub, ...tail].filter((x): x is string => Boolean(x))
  const threadId = getFlagValue(arguments_, '--thread')
  const timeoutMs = parseSendTimeout(getFlagValue(arguments_, '--timeout'))
  const isWait = !arguments_.includes('--no-wait')
  const text = collectSendText(arguments_)
  const result = await runSendCommand({ famlrHome, text, threadId, wait: isWait, timeoutMs })
  if (result.replies.length > 0) {
    for (const reply of result.replies) {
      process.stdout.write(`${reply}\n`)
    }
  }
  else {
    process.stdout.write(`${JSON.stringify(result)}\n`)
  }
  return 0
}

async function handleTicketsCommand(famlrHome: string, sub: string | undefined, tail: string[]): Promise<number> {
  const action = sub ?? 'list'
  if (action === 'list') {
    let isEnded: boolean | undefined
    if (tail.includes('--ended')) {
      isEnded = true
    }
    else if (tail.includes('--active')) {
      isEnded = false
    }
    process.stdout.write(`${JSON.stringify(await ticketsList(famlrHome, isEnded), null, 2)}\n`)
    return 0
  }
  const id = tail[0]
  if (!id)
    throw new Error(`Usage: famlr tickets ${action} <id>`)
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

const VALID_GOAL_STATUSES = new Set(['active', 'paused', 'achieved', 'cancelled'])

function parseGoalStatusFlag(rawStatus: string | undefined): 'active' | 'paused' | 'achieved' | 'cancelled' | undefined {
  if (rawStatus !== undefined && VALID_GOAL_STATUSES.has(rawStatus)) {
    return rawStatus as 'active' | 'paused' | 'achieved' | 'cancelled'
  }
  return undefined
}

async function handleGoalsCommand(famlrHome: string, sub: string | undefined, tail: string[]): Promise<number> {
  const action = sub ?? 'list'
  if (action === 'list') {
    const status = parseGoalStatusFlag(getFlagValue(tail, '--status'))
    process.stdout.write(`${JSON.stringify(await goalsList(famlrHome, status), null, 2)}\n`)
    return 0
  }
  const id = tail[0]
  if (!id) {
    throw new Error(`Usage: famlr goals ${action} <id>`)
  }
  if (action === 'show') {
    process.stdout.write(`${JSON.stringify(await goalsShow(famlrHome, id), null, 2)}\n`)
    return 0
  }
  const reason = getFlagValue(tail.slice(1), '--reason')
  const statusMap: Record<string, 'paused' | 'active' | 'achieved' | 'cancelled'> = {
    pause: 'paused',
    resume: 'active',
    close: tail.includes('--cancel') ? 'cancelled' : 'achieved',
  }
  const nextStatus = Object.hasOwn(statusMap, action) ? statusMap[action] : undefined
  if (!nextStatus) {
    throw new Error(`Unknown goals action: ${action}`)
  }
  process.stdout.write(`${JSON.stringify(await goalsUpdateStatus(famlrHome, id, nextStatus, reason), null, 2)}\n`)
  return 0
}

async function handleSourcesCommand(famlrHome: string, sub: string | undefined, tail: string[]): Promise<number> {
  const action = sub ?? 'list'
  if (action === 'list') {
    process.stdout.write(`${JSON.stringify(await sourcesList(famlrHome), null, 2)}\n`)
    return 0
  }
  const id = tail[0]
  if (!id)
    throw new Error(`Usage: famlr sources ${action} <id>`)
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

async function handlePolicyCommand(famlrHome: string, sub: string | undefined, tail: string[]): Promise<number> {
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
    if (!Number.isSafeInteger(rev) || rev <= 0) {
      throw new Error('Usage: famlr policy rollback <revision>')
    }
    process.stdout.write(`${JSON.stringify(await policyRollback(famlrHome, rev), null, 2)}\n`)
    return 0
  }
  throw new Error(`Unknown policy action: ${action}`)
}

async function handleTraceCommand(famlrHome: string, sub: string | undefined, tail: string[]): Promise<number> {
  const arguments_ = [sub, ...tail].filter((x): x is string => Boolean(x))
  let id: string | undefined
  let limit = 10
  let isJson = false

  for (let index = 0; index < arguments_.length; index += 1) {
    const token = arguments_[index]
    if (token === '--json') {
      isJson = true
      continue
    }
    if (token === '--limit') {
      const parsed = Number(arguments_.at(index + 1))
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --limit value: ${arguments_.at(index + 1) ?? ''}`)
      }
      limit = Math.floor(parsed)
      index += 1
      continue
    }
    if (id === undefined && !token.startsWith('-')) {
      id = token
    }
  }

  return runTraceCommand({ famlrHome, id, limit, json: isJson })
}

async function handleLogsCommand(famlrHome: string, sub: string | undefined, tail: string[]): Promise<number> {
  const arguments_ = [sub, ...tail].filter((x): x is string => Boolean(x))
  await runLogsCommand(famlrHome, arguments_)
  return 0
}

type CommandHandler = (famlrHome: string, sub: string | undefined, tail: string[]) => Promise<number>

const COMMAND_HANDLERS: Record<string, CommandHandler> = {
  init: handleInitCommand,
  doctor: async (famlrHome, sub, tail) => {
    const arguments_ = [sub, ...tail].filter((x): x is string => Boolean(x))
    return runDoctorCommand({ famlrHome, json: arguments_.includes('--json') })
  },
  start: async (famlrHome, sub, tail) => {
    const options = parseLifecycleFlags([sub, ...tail].filter((x): x is string => Boolean(x)))
    process.stdout.write(`${JSON.stringify(await startAll(famlrHome, process.argv[1], options), null, 2)}\n`)
    return 0
  },
  stop: async (famlrHome, sub, tail) => {
    if (sub !== undefined || tail.length > 0) {
      throw new Error('Usage: famlr stop')
    }
    process.stdout.write(`${JSON.stringify(await stopAll(famlrHome), null, 2)}\n`)
    return 0
  },
  restart: async (famlrHome, sub, tail) => {
    const options = parseLifecycleFlags([sub, ...tail].filter((x): x is string => Boolean(x)))
    process.stdout.write(`${JSON.stringify(await restartAll(famlrHome, process.argv[1], options), null, 2)}\n`)
    return 0
  },
  status: async (famlrHome, sub, tail) => {
    if (sub !== undefined || tail.length > 0) {
      throw new Error('Usage: famlr status')
    }
    process.stdout.write(`${JSON.stringify(await statusAll(famlrHome), null, 2)}\n`)
    return 0
  },
  daemon: handleDaemonCommand,
  send: handleSendCommand,
  tickets: handleTicketsCommand,
  goals: handleGoalsCommand,
  sources: handleSourcesCommand,
  policy: handlePolicyCommand,
  trace: handleTraceCommand,
  logs: handleLogsCommand,
  web: async (famlrHome, sub, tail) => {
    const arguments_ = [sub, ...tail].filter((x): x is string => Boolean(x))
    return runWebCommand(famlrHome, arguments_, process.argv[1])
  },
  attach: async (_famlrHome, sub) => attachAgent(sub ?? 'main'),
  internal: async (famlrHome, sub, tail) => {
    if (sub === undefined || sub === '')
      throw new Error('Usage: famlr internal <hook-event | source-cron | source-feishu | source-telemetry>')
    return runInternalCommand(famlrHome, sub, tail)
  },
}

async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const { home, rest } = takeGlobalFlags(argv)
  const famlrHome = resolveFamlrHome(home)
  const [command, sub, ...tail] = rest

  if (!command || ['--help', '-h', 'help'].includes(command)) {
    process.stdout.write(HELP_TEXT)
    return 0
  }

  const handler = Object.hasOwn(COMMAND_HANDLERS, command) ? COMMAND_HANDLERS[command] : undefined
  if (!handler) {
    throw new Error(`Unknown command: ${command}. Run \`famlr --help\` for usage.`)
  }
  return handler(famlrHome, sub, tail)
}

const isDirectExecution
  = typeof process.argv[1] === 'string'
    && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href

if (isDirectExecution) {
  try {
    process.exitCode = await runCli()
  }
  catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
