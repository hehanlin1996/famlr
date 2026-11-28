import type { TriggerAttachment } from '../../core/index.ts'
import { asRecord, asString, parseJsonRecord } from '../../shared/json.ts'
import { buildFeishuAttachment, extractFeishuAttachmentMeta } from './lark-cli.ts'

function extractPostElementText(element: unknown): string {
  const rec = asRecord(element)
  const text = asString(rec?.text)
  if (text !== undefined) {
    return text
  }
  if (rec?.tag !== 'at') {
    return ''
  }
  const username = asString(rec.user_name)
  if (username === undefined || username === '') {
    return ''
  }
  return username.startsWith('@') ? username : `@${username}`
}

function extractPostLineText(line: unknown): string {
  if (!Array.isArray(line)) {
    return ''
  }
  return line.map(element => extractPostElementText(element)).join('')
}

function extractPostText(postObject: Record<string, unknown>): string {
  const localeObject
    = asRecord(postObject.zh_cn) ?? asRecord(postObject.en_us) ?? asRecord(postObject.ja_jp) ?? postObject
  const parts: string[] = []
  const title = asString(localeObject.title)
  if (title !== undefined) {
    parts.push(title)
  }

  const content = localeObject.content
  if (Array.isArray(content)) {
    for (const line of content) {
      const lineText = extractPostLineText(line)
      if (lineText !== '') {
        parts.push(lineText)
      }
    }
  }
  return parts.join('\n').trim()
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value)
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Number(value.trim())
  }
  return undefined
}

function parseMessageContentRecord(message: Record<string, unknown>): Record<string, unknown> | undefined {
  const body = asRecord(message.body)
  const rawContent = body?.content ?? message.content
  if (typeof rawContent === 'string') {
    return parseJsonRecord(rawContent)
  }
  return asRecord(rawContent)
}

function parsePostImageElement(element: unknown, messageId: string): TriggerAttachment | undefined {
  const rec = asRecord(element)
  const imageKey = rec?.tag === 'img' ? asString(rec.image_key) : undefined
  if (imageKey === undefined) {
    return undefined
  }
  const sizeBytes = parsePositiveInt(rec?.file_size ?? rec?.size)
  return buildFeishuAttachment({
    messageId,
    fileKey: imageKey,
    resourceType: 'image',
    fileName: asString(rec?.file_name) ?? `${imageKey}.png`,
    sizeBytes,
  })
}

function collectPostLineAttachments(options: {
  line: unknown
  messageId: string
  seen: Set<string>
  attachments: TriggerAttachment[]
}): void {
  if (!Array.isArray(options.line)) {
    return
  }
  for (const element of options.line) {
    const attachment = parsePostImageElement(element, options.messageId)
    if (!attachment) {
      continue
    }
    const meta = extractFeishuAttachmentMeta(attachment)
    const dedupeKey = `image:${meta?.fileKey ?? attachment.fileName ?? ''}`
    if (options.seen.has(dedupeKey)) {
      continue
    }
    options.seen.add(dedupeKey)
    options.attachments.push(attachment)
  }
}

function extractPostAttachments(postObject: Record<string, unknown>, messageId: string): TriggerAttachment[] {
  const localeObject
    = asRecord(postObject.zh_cn) ?? asRecord(postObject.en_us) ?? asRecord(postObject.ja_jp) ?? postObject
  const content = localeObject.content
  if (!Array.isArray(content)) {
    return []
  }
  const attachments: TriggerAttachment[] = []
  const seen = new Set<string>()
  for (const line of content) {
    collectPostLineAttachments({ line, messageId, seen, attachments })
  }
  return attachments
}

function isPostRecord(record: Record<string, unknown>, messageType?: string): boolean {
  return messageType === 'post'
    || record.zh_cn !== undefined
    || record.en_us !== undefined
    || record.content !== undefined
}

function extractSingleAttachment(
  contentRecord: Record<string, unknown>,
  messageId: string,
  messageType?: string,
): TriggerAttachment | undefined {
  const sizeBytes = parsePositiveInt(contentRecord.file_size ?? contentRecord.size)
  const imageKey = asString(contentRecord.image_key)
  if (imageKey !== undefined && messageType !== 'post') {
    return buildFeishuAttachment({
      messageId,
      fileKey: imageKey,
      resourceType: 'image',
      fileName: asString(contentRecord.file_name) ?? `${imageKey}.png`,
      sizeBytes,
    })
  }
  const fileKey = asString(contentRecord.file_key)
  if (fileKey === undefined) {
    return undefined
  }
  const fileName = asString(contentRecord.file_name)
  return buildFeishuAttachment({
    messageId,
    fileKey,
    resourceType: 'file',
    fileName,
    sizeBytes,
  })
}

export function extractMessageAttachments(
  message: Record<string, unknown>,
  messageId: string,
  messageType?: string,
): TriggerAttachment[] {
  const contentRecord = parseMessageContentRecord(message)
  if (!contentRecord) {
    return []
  }
  const single = extractSingleAttachment(contentRecord, messageId, messageType)
  if (single) {
    return [single]
  }
  return isPostRecord(contentRecord, messageType) ? extractPostAttachments(contentRecord, messageId) : []
}

function extractMediaPlaceholderText(
  record: Record<string, unknown>,
  messageType?: string,
): string | undefined {
  const imageKey = asString(record.image_key)
  if (imageKey !== undefined && messageType !== 'post') {
    const fileName = asString(record.file_name)
    return fileName === undefined ? '[image]' : `[image: ${fileName}]`
  }
  const fileKey = asString(record.file_key)
  if (fileKey !== undefined) {
    const fileName = asString(record.file_name)
    return fileName === undefined ? '[file]' : `[file: ${fileName}]`
  }
  return undefined
}

function extractTextFromContentRecord(
  record: Record<string, unknown>,
  messageType?: string,
): string | undefined {
  const text = asString(record.text)
  if (text !== undefined) {
    return text
  }
  const mediaText = extractMediaPlaceholderText(record, messageType)
  if (mediaText !== undefined) {
    return mediaText
  }
  if (!isPostRecord(record, messageType)) {
    return undefined
  }
  const postText = extractPostText(record)
  if (postText !== '') {
    return postText
  }
  return extractPostAttachments(record, '').length > 0 ? '[image]' : undefined
}

function formatMessageTypeFallback(messageType?: string): string {
  return messageType !== undefined && messageType !== '' ? `[${messageType}]` : ''
}

function extractStringContentText(rawContent: string, messageType?: string): string {
  const parsed = parseJsonRecord(rawContent)
  if (parsed !== undefined) {
    return extractTextFromContentRecord(parsed, messageType) ?? formatMessageTypeFallback(messageType)
  }
  const trimmed = rawContent.trim()
  if (trimmed === '') {
    return ''
  }
  return trimmed.startsWith('{') ? formatMessageTypeFallback(messageType) : rawContent
}

export function extractMessageText(message: Record<string, unknown>, messageType?: string): string {
  const directText = asString(message.text)
  if (directText !== undefined) {
    return directText
  }

  const body = asRecord(message.body)
  const rawContent = body?.content ?? message.content
  if (typeof rawContent === 'string') {
    return extractStringContentText(rawContent, messageType)
  }

  const contentRec = asRecord(rawContent)
  if (contentRec !== undefined) {
    return extractTextFromContentRecord(contentRec, messageType) ?? formatMessageTypeFallback(messageType)
  }

  return ''
}
