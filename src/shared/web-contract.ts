import { z } from 'zod'

const TEXT_REQUIRED_MESSAGE = 'text is required'

const OptionalTrimmedStringSchema = z
  .string()
  .optional()
  .transform(value => (value !== undefined && value.trim() !== '' ? value.trim() : undefined))

export const WebGoalCreateRequestSchema = z.object({
  title: z.string().trim().min(1, 'title is required'),
  slug: OptionalTrimmedStringSchema,
  id: OptionalTrimmedStringSchema,
})

export const WebGoalStatusUpdateSchema = z.object({
  status: z.enum(['active', 'paused', 'achieved', 'cancelled'], {
    error: 'status must be active, paused, achieved, or cancelled',
  }),
  reason: OptionalTrimmedStringSchema,
})

export const WebPolicyRollbackRequestSchema = z.object({
  revision: z.number().int().positive('revision must be a positive integer'),
})

export const WebSourceToggleRequestSchema = z.object({
  enabled: z.boolean().optional(),
})

export const WebChatSendRequestSchema = z.object({
  text: z.string().trim().min(1, TEXT_REQUIRED_MESSAGE),
  thread: OptionalTrimmedStringSchema,
  wait: z.boolean().optional(),
  waitTimeoutMs: z.number().nonnegative().optional(),
})

export const WebTicketStopRequestSchema = z.object({
  reason: OptionalTrimmedStringSchema,
})

export const WebTicketFollowupRequestSchema = z.object({
  text: z.string().trim().min(1, TEXT_REQUIRED_MESSAGE),
})

export const WebWikiWriteRequestSchema = z.object({
  path: z.string().optional(),
  content: z.string({ error: 'content must be a string' }),
})

export const WebHostInputRequestSchema = z.object({
  text: z.string().optional(),
  keys: z.array(z.string()).optional(),
})

export * from './web-dto-schemas.ts'
export * from './web-response-schemas.ts'
