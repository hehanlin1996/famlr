import type { DatabaseSync } from 'node:sqlite'
import type { SourceRepo } from './store.ts'
import { asRecord } from '../shared/json.ts'
import { readSqliteString } from './sqlite-rows.ts'

const UPKEEP_HEADER = 'Nightly Memory Upkeep (Cold Consolidation):'
const UPKEEP_REVIEW_V03 = '1. Review recent conversations, daily logs under <wikiDir>/memory/, and notes under <wikiDir>/wiki/projects/, <wikiDir>/wiki/topics/, <wikiDir>/wiki/goals/, and <wikiDir>/wiki/people/.'
const UPKEEP_CONSOLIDATE_V03 = '2. Consolidate, deduplicate, and cross-link related project, topic, goal, and people pages; fold durable facts into MEMORY.md where appropriate.'
const LEGACY_UPKEEP_COMMIT_RULE = '3. Commit only the files you modified using explicit pathspecs (e.g. `git -C <wikiDir> add -- wiki/projects/<slug>.md wiki/topics/<slug>.md && git -C <wikiDir> commit -m "wiki: consolidate memory upkeep"`). Never use `git add -A` or `git add .`.'
const OUTBOX_TABLE_QUERY = 'SELECT name FROM sqlite_master WHERE type = \'table\' AND name = \'outbox\''
const OUTBOX_ASSIGNMENT_INDEX_DDL = 'CREATE INDEX IF NOT EXISTS idx_outbox_ticket_assignment ON outbox (ticket_id, assignment_id, kind);'

export const PREVIOUS_MEMORY_UPKEEP_PROMPTS: readonly string[] = [
  'Nightly Memory Upkeep: review recent conversations and wiki notes, consolidate durable facts into the wiki, and commit updates to Git.',
  [
    UPKEEP_HEADER,
    '1. Review recent conversations, memory logs, and notes under <wikiDir>/wiki/projects/ and <wikiDir>/wiki/topics/.',
    '2. Consolidate, deduplicate, and cross-link related project and topic pages; fold durable facts into MEMORY.md where appropriate.',
    LEGACY_UPKEEP_COMMIT_RULE,
  ].join(' '),
  [
    UPKEEP_HEADER,
    UPKEEP_REVIEW_V03,
    UPKEEP_CONSOLIDATE_V03,
    LEGACY_UPKEEP_COMMIT_RULE,
    '4. For routine or no-op upkeep runs (especially when `silentUpkeep: true` is present), finish with `famlr_report({ state: \'ready\', silent: true, summary: \'...\' })`.',
  ].join(' '),
]

export const DEFAULT_MEMORY_UPKEEP_PROMPT = [
  UPKEEP_HEADER,
  UPKEEP_REVIEW_V03,
  UPKEEP_CONSOLIDATE_V03,
  '3. Persist every updated wiki or memory page atomically via `famlr_wiki_save` (`category`, `slug`, `content`, optional `commitMessage`) instead of running raw `git add` / `git commit` commands.',
  '4. Finish the turn with `famlr_complete({ outcome: \'ready\', summary: \'...\' })` (when `silentUpkeep: true` is present, the Engine automatically suppresses user delivery on `ready`).',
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
 * to the orthogonal `famlr_wiki_save` / `famlr_complete` prompt while preserving user-customized prompts.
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
    .prepare(OUTBOX_TABLE_QUERY)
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

/**
 * Idempotently adds `assignment_id` and `idx_outbox_ticket_assignment` to upgraded `outbox` tables.
 */
export function migrateOutboxAssignmentIdColumn(database: DatabaseSync): { migrated: boolean } {
  const outboxTable = database
    .prepare(OUTBOX_TABLE_QUERY)
    .get() as { name: string } | undefined
  if (!outboxTable) {
    return { migrated: false }
  }

  const columns = database.prepare('PRAGMA table_info(outbox)').all()
  const hasColumn = columns.some(row => readSqliteString(row, 'name') === 'assignment_id')
  const existingIndex = database
    .prepare('SELECT name FROM sqlite_master WHERE type = \'index\' AND name = \'idx_outbox_ticket_assignment\'')
    .get() as { name: string } | undefined

  if (hasColumn && existingIndex) {
    return { migrated: false }
  }

  if (!hasColumn) {
    database.exec('ALTER TABLE outbox ADD COLUMN assignment_id TEXT;')
    database.exec(
      `UPDATE outbox
       SET assignment_id = json_extract(payload, '$.assignmentId')
       WHERE assignment_id IS NULL
         AND json_valid(payload) = 1
         AND json_extract(payload, '$.assignmentId') IS NOT NULL;`,
    )
  }

  if (!existingIndex) {
    database.exec(OUTBOX_ASSIGNMENT_INDEX_DDL)
  }

  return { migrated: true }
}
