/**
 * Tracks active worker slots: `maxWorkers` normal slots plus 1 reserved owner-wake priority slot.
 */
export class WorkerSlots {
  private readonly getMaxWorkers: () => number
  private readonly normal = new Set<string>()
  private priorityTicketId?: string

  constructor(getMaxWorkers: () => number) {
    this.getMaxWorkers = getMaxWorkers
  }

  has(ticketId: string): boolean {
    return this.normal.has(ticketId) || this.priorityTicketId === ticketId
  }

  acquire(ticketId: string, isOwnerWake: boolean): boolean {
    if (this.has(ticketId)) {
      return true
    }
    if (this.normal.size < this.getMaxWorkers()) {
      this.normal.add(ticketId)
      return true
    }
    if (isOwnerWake && this.priorityTicketId === undefined) {
      this.priorityTicketId = ticketId
      return true
    }
    return false
  }

  release(ticketId: string): void {
    this.normal.delete(ticketId)
    if (this.priorityTicketId === ticketId) {
      this.priorityTicketId = undefined
    }
  }

  snapshot(): { normal: string[], priority?: string } {
    return { normal: [...this.normal], priority: this.priorityTicketId }
  }
}
