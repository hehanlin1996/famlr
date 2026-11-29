import type { TriggerAttachment } from '../../core/index.ts'
import path from 'node:path'
import { asRecord } from '../../shared/json.ts'

export type FeishuResourceType = 'image' | 'file'

const IMAGE_RESOURCE_TYPE: FeishuResourceType = 'image'
const FILE_RESOURCE_TYPE: FeishuResourceType = 'file'

function pickFirstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') {
      return value
    }
  }
  return undefined
}

export function sanitizeAttachmentFileName(fileName: string | undefined, fallback: string): string {
  const base = path.basename(fileName ?? '').replaceAll(/[^\w.-]/g, '_')
  if (['', '.', '..'].includes(base)) {
    return fallback
  }
  return base
}

export function buildFeishuDownloadHint(options: {
  messageId: string
  fileKey: string
  resourceType: FeishuResourceType
  fileName?: string
  larkCliProfile?: string
}): string {
  const fallbackName = options.resourceType === IMAGE_RESOURCE_TYPE ? `${options.fileKey}.png` : options.fileKey
  const outputName = sanitizeAttachmentFileName(options.fileName, fallbackName)
  const profilePart = options.larkCliProfile !== undefined && options.larkCliProfile !== ''
    ? ` --profile ${options.larkCliProfile}`
    : ''
  return `lark-cli${profilePart} im +messages-resources-download --as bot --message-id ${options.messageId} --file-key ${options.fileKey} --type ${options.resourceType} --output ${outputName}`
}

export function buildFeishuAttachment(options: {
  messageId: string
  fileKey: string
  resourceType: FeishuResourceType
  fileName?: string
  sizeBytes?: number
  larkCliProfile?: string
}): TriggerAttachment {
  return {
    kind: options.resourceType,
    ...(options.fileName !== undefined && { fileName: options.fileName }),
    ...(options.sizeBytes !== undefined && { sizeBytes: options.sizeBytes }),
    downloadHint: buildFeishuDownloadHint(options),
    sourceMeta: {
      messageId: options.messageId,
      fileKey: options.fileKey,
      resourceType: options.resourceType,
    },
  }
}

function pickFeishuResourceType(rawType: unknown): FeishuResourceType | undefined {
  if (rawType === IMAGE_RESOURCE_TYPE) {
    return IMAGE_RESOURCE_TYPE
  }
  if (rawType === FILE_RESOURCE_TYPE) {
    return FILE_RESOURCE_TYPE
  }
  return undefined
}

export function extractFeishuAttachmentMetaFromRecord(rec: Record<string, unknown>): {
  messageId: string
  fileKey: string
  resourceType: FeishuResourceType
} | undefined {
  const sourceMeta = asRecord(rec.sourceMeta) ?? {}
  const messageId = pickFirstNonEmptyString(sourceMeta.messageId, rec.messageId)
  const fileKey = pickFirstNonEmptyString(sourceMeta.fileKey, rec.fileKey)
  const resourceType = pickFeishuResourceType(sourceMeta.resourceType ?? rec.resourceType ?? rec.kind)
  if (messageId === undefined || fileKey === undefined || resourceType === undefined) {
    return undefined
  }
  return { messageId, fileKey, resourceType }
}

export function extractFeishuAttachmentMeta(attachment: TriggerAttachment): {
  messageId: string
  fileKey: string
  resourceType: FeishuResourceType
} | undefined {
  return extractFeishuAttachmentMetaFromRecord(attachment as unknown as Record<string, unknown>)
}
