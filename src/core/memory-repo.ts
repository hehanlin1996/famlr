import type { Decision, Goal, Thread, Ticket, Trigger, TriggerDisposition } from './model.ts'
import type {
  DecisionRepo,
  GoalRepo,
  Repositories,
  ThreadRepo,
  TicketRepo,
  TriggerRepo,
} from './ports.ts'

interface Snapshot {
  triggers: Map<string, Trigger>
  dispositions: Map<string, TriggerDisposition>
  threads: Map<string, Thread>
  tickets: Map<string, Ticket>
  decisions: Map<string, Decision>
  goals: Map<string, Goal>
}

function cloneMap<V>(source: Map<string, V>): Map<string, V> {
  const copy = new Map<string, V>()
  for (const [k, v] of source) {
    copy.set(k, structuredClone(v))
  }
  return copy
}

/**
 * Pure in-memory Repositories implementation with deep-cloning snapshot rollback for nested atomic() calls.
 */
export class MemoryRepositories implements Repositories {
  private triggerMap = new Map<string, Trigger>()
  private dispositionMap = new Map<string, TriggerDisposition>()
  private threadMap = new Map<string, Thread>()
  private ticketMap = new Map<string, Ticket>()
  private decisionMap = new Map<string, Decision>()
  private goalMap = new Map<string, Goal>()

  readonly triggers: TriggerRepo = {
    get: (id) => {
      const value = this.triggerMap.get(id)
      return value ? structuredClone(value) : undefined
    },
    save: (trigger) => {
      this.triggerMap.set(trigger.id, structuredClone(trigger))
    },
    getDisposition: (triggerId) => {
      const value = this.dispositionMap.get(triggerId)
      return value ? structuredClone(value) : undefined
    },
    saveDisposition: (triggerId, disposition) => {
      this.dispositionMap.set(triggerId, structuredClone(disposition))
    },
  }

  readonly threads: ThreadRepo = {
    get: (k) => {
      const value = this.threadMap.get(k)
      return value ? structuredClone(value) : undefined
    },
    save: (thread) => {
      this.threadMap.set(thread.key, structuredClone(thread))
    },
    list: () => Array.from(this.threadMap.values(), v => structuredClone(v)),
  }

  readonly tickets: TicketRepo = {
    get: (id) => {
      const value = this.ticketMap.get(id)
      return value ? structuredClone(value) : undefined
    },
    save: (ticket) => {
      this.ticketMap.set(ticket.id, structuredClone(ticket))
    },
    list: () => Array.from(this.ticketMap.values(), v => structuredClone(v)),
  }

  readonly decisions: DecisionRepo = {
    get: (id) => {
      const value = this.decisionMap.get(id)
      return value ? structuredClone(value) : undefined
    },
    save: (decision) => {
      this.decisionMap.set(decision.id, structuredClone(decision))
    },
  }

  readonly goals: GoalRepo = {
    create: (goal) => {
      this.goalMap.set(goal.id, structuredClone(goal))
      return structuredClone(goal)
    },
    get: (id) => {
      const value = this.goalMap.get(id)
      return value ? structuredClone(value) : undefined
    },
    getBySlug: (slug) => {
      for (const goal of this.goalMap.values()) {
        if (goal.slug === slug) {
          return structuredClone(goal)
        }
      }
    },
    list: (filter) => {
      const all = Array.from(this.goalMap.values(), value => structuredClone(value))
      return filter?.status ? all.filter(goal => goal.status === filter.status) : all
    },
    update: (goal) => {
      this.goalMap.set(goal.id, structuredClone(goal))
      return structuredClone(goal)
    },
  }

  atomic<T>(function_: () => T): T {
    const snapshot: Snapshot = {
      triggers: cloneMap(this.triggerMap),
      dispositions: cloneMap(this.dispositionMap),
      threads: cloneMap(this.threadMap),
      tickets: cloneMap(this.ticketMap),
      decisions: cloneMap(this.decisionMap),
      goals: cloneMap(this.goalMap),
    }
    try {
      return function_()
    }
    catch (error) {
      this.triggerMap = snapshot.triggers
      this.dispositionMap = snapshot.dispositions
      this.threadMap = snapshot.threads
      this.ticketMap = snapshot.tickets
      this.decisionMap = snapshot.decisions
      this.goalMap = snapshot.goals
      throw error
    }
  }
}
