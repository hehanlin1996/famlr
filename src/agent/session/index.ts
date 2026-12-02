export { SessionManager } from './session-manager.ts'
export type { HookEvent, ReportReplyFallback, SessionManagerOptions } from './types.ts'
export { WorkerSlots } from './worker-slots.ts'
export {
  cleanupEndedTicketWorktree,
  parseWikiRepositories,
  type ResolvedRepoConfig,
  type ResolvedWorkerWorkspace,
  resolveTicketRepo,
  resolveWorkerWorkspace,
  sanitizeWorktreeSegment,
} from './worktree-manager.ts'
