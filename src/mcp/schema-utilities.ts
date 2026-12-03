import { z } from 'zod'

const ARBITRARY_JSON_DESCRIPTION = 'Arbitrary JSON value'
const LITERAL_VALUE_KEYS: ReadonlySet<string> = new Set(['default', 'enum'])

function normalizeAdditionalProperties(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return sanitizeSchemaNode(value)
  }
  const recordValue = value as Record<string, unknown>
  return Object.keys(recordValue).length === 0 ? true : sanitizeSchemaNode(recordValue)
}

function normalizeSchemaEntry(key: string, value: unknown): [string, unknown] | undefined {
  if (key === '$schema' || key === 'propertyNames') {
    return undefined
  }
  if (key === 'const') {
    return ['enum', [structuredClone(value)]]
  }
  if (LITERAL_VALUE_KEYS.has(key)) {
    return [key, structuredClone(value)]
  }
  if (key === 'exclusiveMinimum' && typeof value === 'number') {
    return ['minimum', value + 1]
  }
  if (key === 'additionalProperties') {
    return ['additionalProperties', normalizeAdditionalProperties(value)]
  }
  return [key, sanitizeSchemaNode(value)]
}

function isAllObjectUnionBranches(branches: unknown): boolean {
  if (!Array.isArray(branches) || branches.length === 0) {
    return false
  }
  return branches.every(
    item => typeof item === 'object' && item !== null && !Array.isArray(item) && (item as Record<string, unknown>).type === 'object',
  )
}

function sanitizeSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(item => sanitizeSchemaNode(item))
  }
  if (typeof node !== 'object' || node === null) {
    return node
  }
  const record = node as Record<string, unknown>
  if (Object.keys(record).length === 0) {
    return { description: ARBITRARY_JSON_DESCRIPTION }
  }
  const output: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    const normalized = normalizeSchemaEntry(key, value)
    if (normalized !== undefined) {
      output[normalized[0]] = normalized[1]
    }
  }
  if (output.type === undefined && isAllObjectUnionBranches(output.oneOf)) {
    return { type: 'object', ...output }
  }
  return output
}

/**
 * Converts a Zod schema into a strict Draft-07 compatible JSON Schema accepted by all
 * MCP clients and LLM function-calling validators (Claude, Codex/OpenAI, Gemini/agy, pi, dsh, traex):
 * 1. Preserves literal values inside `default`, `enum`, and `const` without corrupting empty `{}` objects.
 * 2. Adds `"type": "object"` to object `oneOf` unions (from `z.discriminatedUnion`) so all 6 CLI drivers accept them.
 */
export function toMcpInputSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, { target: 'draft-7' })
  const sanitized = sanitizeSchemaNode(raw) as Record<string, unknown>
  if (sanitized.type === undefined && Array.isArray(sanitized.oneOf)) {
    return { type: 'object', ...sanitized }
  }
  return sanitized
}
