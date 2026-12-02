import { Buffer } from 'node:buffer'
import process from 'node:process'
import { BusClient } from '../../bus/client.ts'
import { resolveSocketPath } from '../../shared/runtime.ts'
import { runCronSourceCli } from '../../sources/cron.ts'
import { runFeishuSourceCli } from '../../sources/feishu.ts'
import { runTelemetrySourceCli } from '../../sources/telemetry/index.ts'

function extractSessionIdFromJson(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{'))
    return undefined
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const candidate = parsed.session_id
      ?? parsed.sessionId
      ?? parsed['thread-id']
      ?? parsed.threadId
      ?? parsed.conversationId
      ?? parsed.conversation_id
    return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined
  }
  catch {
    return undefined
  }
}

async function readOptionalStdin(timeoutMs = 50): Promise<string> {
  if (process.stdin.isTTY)
    return ''
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let isSettled = false
    let timer: NodeJS.Timeout | undefined

    const onData = (chunk: Buffer | string): void => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    }

    const finish = (): void => {
      if (isSettled)
        return
      isSettled = true
      if (timer) {
        clearTimeout(timer)
      }
      process.stdin.off('data', onData)
      process.stdin.off('end', finish)
      process.stdin.off('error', finish)
      process.stdin.pause()
      resolve(Buffer.concat(chunks).toString('utf8'))
    }

    timer = setTimeout(finish, timeoutMs)
    process.stdin.on('data', onData)
    process.stdin.once('end', finish)
    process.stdin.once('error', finish)
    process.stdin.resume()
  })
}

const HOOK_EVENT_FLAGS = new Map<string, 'agentName' | 'event' | 'sessionId'>([
  ['--agent', 'agentName'],
  ['--event', 'event'],
  ['--session-id', 'sessionId'],
])

function parseHookEventArguments(arguments_: string[]): {
  agentName: string
  event: string
  sessionId?: string
  positional: string[]
} {
  const result: {
    agentName: string
    event: string
    sessionId?: string
    positional: string[]
  } = {
    agentName: 'famlr-main',
    event: 'stop',
    positional: [],
  }
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]
    const field = HOOK_EVENT_FLAGS.get(argument)
    const nextArgument = arguments_.at(index + 1)
    if (field !== undefined && nextArgument !== undefined && nextArgument !== '') {
      result[field] = nextArgument
      index += 1
    }
    else {
      result.positional.push(argument)
    }
  }
  return result
}

async function resolveHookSessionId(
  explicitSessionId: string | undefined,
  positional: string[],
): Promise<string | undefined> {
  if (explicitSessionId !== undefined && explicitSessionId !== '') {
    return explicitSessionId
  }
  for (const argument of positional) {
    const extracted = extractSessionIdFromJson(argument)
    if (extracted !== undefined && extracted !== '') {
      return extracted
    }
  }
  const stdinText = await readOptionalStdin()
  if (stdinText !== '') {
    return extractSessionIdFromJson(stdinText)
  }
  return undefined
}

async function runHookEventCommand(famlrHome: string, arguments_: string[]): Promise<number> {
  const parsed = parseHookEventArguments(arguments_)
  const sessionId = await resolveHookSessionId(parsed.sessionId, parsed.positional)
  const client = new BusClient(resolveSocketPath(famlrHome))
  await client.rpc({
    method: 'hookEvent',
    event: {
      agentName: parsed.agentName,
      event: parsed.event,
      ...(sessionId !== undefined && sessionId !== '' && { sessionId }),
      at: new Date().toISOString(),
    },
  })
  process.stdout.write('{}\n')
  return 0
}

function buildInternalSourceArguments(famlrHome: string, arguments_: string[]): string[] {
  if (famlrHome !== '') {
    process.env.FAMLR_HOME = famlrHome
  }
  const hasSocket = arguments_.includes('--socket') || arguments_.some(argument => argument.startsWith('--socket='))
  if (hasSocket || famlrHome === '') {
    return arguments_
  }
  return ['--socket', resolveSocketPath(famlrHome), ...arguments_]
}

export async function runInternalCommand(
  famlrHome: string,
  subcommand: string,
  arguments_: string[],
): Promise<number> {
  switch (subcommand) {
    case 'hook-event': {
      return runHookEventCommand(famlrHome, arguments_)
    }
    case 'source-cron': {
      return runCronSourceCli(buildInternalSourceArguments(famlrHome, arguments_))
    }
    case 'source-feishu': {
      return runFeishuSourceCli(buildInternalSourceArguments(famlrHome, arguments_))
    }
    case 'source-telemetry': {
      return runTelemetrySourceCli(buildInternalSourceArguments(famlrHome, arguments_))
    }
    default: {
      throw new Error(`Unknown internal command: ${subcommand}`)
    }
  }
}
