import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

function readCliFlagValue(argv: string[], flag: string): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === flag) {
      const value = argv.at(index + 1)
      return value === '' ? undefined : value
    }
    if (token.startsWith(`${flag}=`)) {
      const value = token.slice(flag.length + 1)
      return value === '' ? undefined : value
    }
  }
  return undefined
}

export function resolveMcpConnectionOptions(
  argv: string[] = process.argv.slice(2),
  environment: NodeJS.ProcessEnv = process.env,
): { famlrHome: string, socketPath: string } {
  const cliHome = readCliFlagValue(argv, '--home')
  const cliSocket = readCliFlagValue(argv, '--socket')
  const famlrHome = path.resolve(cliHome ?? environment.FAMLR_HOME ?? path.join(os.homedir(), '.famlr'))
  const socketPath = path.resolve(cliSocket ?? environment.FAMLR_SOCKET ?? path.join(famlrHome, 'famlr.sock'))
  return { famlrHome, socketPath }
}
