import type { AgentDriver, DriverKind } from './types.ts'
import { AgyDriver } from './agy.ts'
import { ClaudeDriver } from './claude.ts'
import { CodexDriver } from './codex.ts'
import { DshDriver } from './dsh.ts'
import { PiDriver } from './pi.ts'
import { TraexDriver } from './traex.ts'

export { AgyDriver } from './agy.ts'
export { ClaudeDriver } from './claude.ts'
export { CodexDriver } from './codex.ts'
export { DshDriver } from './dsh.ts'
export {
  type ExecutorSandboxOptions,
  installExecutorSandboxShims,
  isDirectoryExecutable,
  resolveExecutorShimDirectory,
  type ResolveShimDirectoryOptions,
} from './executor-sandbox.ts'
export { PiDriver } from './pi.ts'
export { TraexDriver } from './traex.ts'
export {
  type AgentDriver,
  asDriverKind,
  detectInstalledDrivers,
  DRIVER_KINDS,
  type DriverKind,
  type DriverLaunchContext,
  type DriverLaunchSpec,
  resolveAvailableExecutorDrivers,
  resolveExecutorModel,
  resolveMainModel,
  resolveTrustedPaths,
  validateExecutorRouteDriver,
} from './types.ts'

/**
 * Creates the built-in map of all supported agent CLI drivers.
 */
export function createBuiltinDrivers(): Record<DriverKind, AgentDriver> {
  return {
    claude: new ClaudeDriver(),
    codex: new CodexDriver(),
    agy: new AgyDriver(),
    traex: new TraexDriver(),
    pi: new PiDriver(),
    dsh: new DshDriver(),
  }
}
