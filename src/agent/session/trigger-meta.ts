import type { SqliteStore } from '../../store/index.ts'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function attachmentDedupeKey(attachment: unknown): string {
  if (isPlainRecord(attachment) && typeof attachment.localPath === 'string' && attachment.localPath !== '') {
    return `localPath:${attachment.localPath}`
  }
  return JSON.stringify(attachment)
}

function appendUniqueStrings(target: string[], seen: Set<string>, items: readonly unknown[]): void {
  for (const item of items) {
    if (typeof item !== 'string' || item === '' || seen.has(item)) {
      continue
    }
    seen.add(item)
    target.push(item)
  }
}

function mergeContextFields(existing: unknown, incoming: unknown): unknown {
  if (isPlainRecord(existing) && isPlainRecord(incoming)) {
    return { ...existing, ...incoming }
  }
  if (Array.isArray(existing) && Array.isArray(incoming)) {
    const seen = new Set<string>()
    const merged: string[] = []
    appendUniqueStrings(merged, seen, existing)
    appendUniqueStrings(merged, seen, incoming)
    return merged
  }
  return incoming
}

function appendUniqueAttachments(target: unknown[], seenKeys: Set<string>, items: readonly unknown[]): void {
  for (const attachment of items) {
    const dedupeKey = attachmentDedupeKey(attachment)
    if (seenKeys.has(dedupeKey)) {
      continue
    }
    seenKeys.add(dedupeKey)
    target.push(attachment)
  }
}

interface TriggerMetaAccumulator {
  target: Record<string, unknown>
  attachments: unknown[]
  seenAttachmentKeys: Set<string>
}

function mergeTriggerMetaRecord(accumulator: TriggerMetaAccumulator, incoming: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(incoming)) {
    if (field === 'attachments') {
      if (Array.isArray(value)) {
        appendUniqueAttachments(accumulator.attachments, accumulator.seenAttachmentKeys, value)
      }
      continue
    }
    if (field === 'contextFields' && Object.hasOwn(accumulator.target, 'contextFields')) {
      accumulator.target.contextFields = mergeContextFields(accumulator.target.contextFields, value)
      continue
    }
    accumulator.target[field] = value
  }
}

export function resolveTriggerMeta(
  store: SqliteStore,
  inputs: Array<{ triggerId?: string }>,
): Record<string, unknown> | undefined {
  const seenTriggerIds = new Set<string>()
  const accumulator: TriggerMetaAccumulator = {
    target: {},
    attachments: [],
    seenAttachmentKeys: new Set<string>(),
  }
  let hasMeta = false

  for (const input of inputs) {
    const triggerId = input.triggerId
    if (triggerId === undefined || triggerId === '' || seenTriggerIds.has(triggerId)) {
      continue
    }
    seenTriggerIds.add(triggerId)
    const trigger = store.triggers.get(triggerId)
    if (!trigger?.meta) {
      continue
    }
    hasMeta = true
    mergeTriggerMetaRecord(accumulator, trigger.meta)
  }

  if (!hasMeta) {
    return undefined
  }
  if (accumulator.attachments.length > 0) {
    accumulator.target.attachments = accumulator.attachments
  }
  return accumulator.target
}
