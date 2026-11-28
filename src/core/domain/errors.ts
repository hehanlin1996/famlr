export type DomainErrorCode
  = | 'unknownTrigger'
    | 'unknownTicket'
    | 'ticketEnded'
    | 'ticketStopped'
    | 'handedBackHere'
    | 'notRetryable'
    | 'evalFinished'
    | 'ownedByWorker'
    | 'invalidReport'
    | 'sourceThread'
    | 'notFollowing'

/**
 * Domain invariant violation thrown by synchronous Engine commands.
 */
export class DomainError extends Error {
  readonly code: DomainErrorCode

  constructor(code: DomainErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'DomainError'
    this.code = code
  }
}
