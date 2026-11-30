import type { DatabaseSync } from 'node:sqlite'
import type { SourceRepo } from './store.ts'
import { asRecord } from '../shared/json.ts'

const UPKEEP_HEADER = 'Nightly Memory Upkeep (Cold Consolidation):'
const UPKEEP_COMMIT_RULE = '3. Commit only the files you modified using explicit pathspecs (e.g. `git -C <wikiDir> add -- wiki/projects/<slug>.md wiki/topics/<slug>.md && git -C <wikiDir> commit -m "wiki: consolidate memory upkeep"`). Never use `git add -A` or `git add .`.'

export const PREVIOUS_MEMORY_UPKEEP_PROMPTS: readonly string[] = [
  'Nightly Memory Upkeep: review recent conversations and wiki notes, consolidate durable facts into the wiki, and commit updates to Git.',
  [
    UPKEEP_HEADER,
    '1. Review recent conversations, memory logs, and notes under <wikiDir>/wiki/projects/ and <wikiDir>/wiki/topics/.',
    '2. Consolidate, deduplicate, and cross-link related project and topic pages; fold durable facts into MEMORY.md where appropriate.',
    UPKEEP_COMMIT_RULE,
  ].join(' '),
]

export const DEFAULT_MEMORY_UPKEEP_PROMPT = [
  UPKEEP_HEADER,
  '1. Review recent conversations, daily logs under <wikiDir>/memory/, and notes under <wikiDir>/wiki/projects/, <wikiDir>/wiki/topics/, <wikiDir>/wiki/goals/, and <wikiDir>/wiki/people/.',
  '2. Consolidate, deduplicate, and cross-link related project, topic, goal, and people pages; fold durable facts into MEMORY.md where appropriate.',
  UPKEEP_COMMIT_RULE,
  '4. For routine or no-op upkeep runs (especially when `silentUpkeep: true` is present), finish with `famlr_report({ state: \'ready\', silent: true, summary: \'...\' })`.',
].join(' ')

function updateUpkeepJobPrompt(job: unknown): { isUpdated: boolean, value: unknown } {
  const record = asRecord(job)
  if (!record) {
    return { isUpdated: false, value: job }
  }
  if (
    record.id === 'memory-upkeep'
    && typeof record.prompt === 'string'
    && PREVIOUS_MEMORY_UPKEEP_PROMPTS.includes(record.prompt)
  ) {
    return { isUpdated: true, value: { ...record, prompt: DEFAULT_MEMORY_UPKEEP_PROMPT } }
  }
  return { isUpdated: false, value: job }
}

/**
 * Idempotently upgrades an untouched previous default `memory-upkeep` cron prompt
 * to the v0.3 cold-consolidation prompt while preserving user-customized prompts.
 */
export function migrateMemoryUpkeepPrompt(sources: SourceRepo): { migrated: boolean } {
  const cron = sources.get('cron')
  if (!cron) {
    return { migrated: false }
  }
  const rawJobs = cron.config.jobs
  if (!Array.isArray(rawJobs)) {
    return { migrated: false }
  }

  let hasChanges = false
  const nextJobs = rawJobs.map((job) => {
    const updated = updateUpkeepJobPrompt(job)
    if (updated.isUpdated) {
      hasChanges = true
    }
    return updated.value
  })

  if (!hasChanges) {
    return { migrated: false }
  }

  sources.save({
    ...cron,
    config: {
      ...cron.config,
      jobs: nextJobs,
    },
  })
  return { migrated: true }
}

/**
 * Idempotently migrates existing SQLite databases to include the `goals` table and indexes.
 */
export function migrateGoalsSchema(database: DatabaseSync): { migrated: boolean } {
  const existing = database
    .prepare('SELECT name FROM sqlite_master WHERE type = \'table\' AND name = \'goals\'')
    .get() as { name: string } | undefined
  if (existing) {
    return { migrated: false }
  }
  database.exec(`
CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_goals_slug ON goals (slug);
CREATE INDEX IF NOT EXISTS idx_goals_status_updated ON goals (status, updated_at DESC);
`)
  return { migrated: true }
}

/**
 * Idempotently ensures the outbox `(source, channel_key)` index exists on upgraded databases.
 */
export function migrateOutboxChannelIndex(database: DatabaseSync): { migrated: boolean } {
  const outboxTable = database
    .prepare('SELECT name FROM sqlite_master WHERE type = \'table\' AND name = \'outbox\'')
    .get() as { name: string } | undefined
  if (!outboxTable) {
    return { migrated: false }
  }
  const existing = database
    .prepare('SELECT name FROM sqlite_master WHERE type = \'index\' AND name = \'idx_outbox_source_channel\'')
    .get() as { name: string } | undefined
  if (existing) {
    return { migrated: false }
  }
  database.exec('CREATE INDEX IF NOT EXISTS idx_outbox_source_channel ON outbox (source, channel_key);')
  return { migrated: true }
}
