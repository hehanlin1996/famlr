import process from 'node:process'
import { resolveFamlrHome, resolveSocketPath } from '../shared/runtime.ts'

function readCliFlagValue(argv: string[], flag: string): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === flag) {
      const value = argv.at(index + 1)
      return value === undefined || value === '' || value.startsWith('--') ? undefined : value
    }
    if (token.startsWith(`${flag}=`)) {
      const value = token.slice(flag.length + 1)
      return value === '' ? undefined : value
    }
  }
  return undefined
}

function readEnvironmentOption(environment: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = environment[key]
  return value !== undefined && value !== '' ? value : undefined
}

export interface McpConnectionOptions {
  famlrHome: string
  socketPath: string
  role?: string
  ticketId?: string
}

export function resolveMcpConnectionOptions(
  argv: string[] = process.argv.slice(2),
  environment: NodeJS.ProcessEnv = process.env,
): McpConnectionOptions {
  const famlrHome = resolveFamlrHome(readCliFlagValue(argv, '--home'), environment)
  const socketPath = resolveSocketPath(famlrHome, readCliFlagValue(argv, '--socket'), environment)
  const role = readCliFlagValue(argv, '--role') ?? readEnvironmentOption(environment, 'FAMLR_ROLE')
  const ticketId = readCliFlagValue(argv, '--ticket-id') ?? readEnvironmentOption(environment, 'FAMLR_TICKET_ID')
  return {
    famlrHome,
    socketPath,
    ...(role !== undefined && { role }),
    ...(ticketId !== undefined && { ticketId }),
  }
}
