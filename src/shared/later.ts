/**
 * Deferral token returned or thrown by an effect handler to reschedule without counting a failure.
 */
export class Later {
  readonly delayMs?: number

  constructor(delayMs?: number) {
    this.delayMs = delayMs
  }
}
