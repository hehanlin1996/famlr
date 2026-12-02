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

const UnknownRecordSchema = z.record(z.string(), z.unknown())

export const WebPolicyUpdateRequestSchema = z.strictObject({
  ownerOpenId: z.string().optional(),
  paused: z.boolean().optional(),
  evalTimeoutMs: z.number().int().positive().optional(),
  quietHours: UnknownRecordSchema.optional(),
  maxWorkers: z.number().int().positive().optional(),
  maxAutonomousHops: z.number().int().min(0).max(20).optional(),
  maxStallNudges: z.number().int().min(0).max(10).optional(),
  stallNudgeDelayMs: z.number().int().min(0).max(600_000).optional(),
  defaultMainDriver: z.string().min(1).optional(),
  defaultMainModel: z.string().min(1).optional(),
  defaultMainModels: UnknownRecordSchema.optional(),
  defaultExecutorDriver: z.string().min(1).optional(),
  defaultExecutorModel: z.string().min(1).optional(),
  defaultExecutorModels: UnknownRecordSchema.optional(),
  executorDrivers: UnknownRecordSchema.optional(),
  acceptMode: z.enum(['off', 'observe', 'auto']).optional(),
  sourceCrudApproval: z.enum(['auto', 'require_approval']).optional(),
  sourcePolicies: UnknownRecordSchema.optional(),
  rules: z.array(UnknownRecordSchema).optional(),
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
