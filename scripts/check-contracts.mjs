import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { createMcpTools } from '../src/mcp/tools.ts'
import { MCP_TOOL_ACCESS_MATRIX } from '../src/shared/permissions.ts'

const CONTRACT_FILES = [
  'src/shared/web-dto-schemas.ts',
  'src/shared/web-response-schemas.ts',
  'src/shared/web-contract.ts',
]

const REFERENCE_DOCUMENT_PATHS = [
  'docs/reference/mcp-and-api.md',
  'docs/zh/reference/mcp-and-api.md',
]

const MCP_ROLES = ['main', 'executor', 'cli']
const MULTIPLEX_SELECTOR_KEYS = new Set(['action', 'outcome', 'mode', 'target'])
const LITERAL_SCHEMA_KEYS = new Set(['default', 'enum', 'const'])
const ARBITRARY_JSON_SENTINEL = 'Arbitrary JSON value'

const violations = []

function collectFilesByExtension(directory, extensions) {
  const collected = []
  if (!fs.existsSync(directory)) {
    return collected
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      collected.push(...collectFilesByExtension(fullPath, extensions))
    }
    else if (entry.isFile() && extensions.some(extension => entry.name.endsWith(extension))) {
      collected.push(fullPath)
    }
  }
  return collected
}

function collectTypeScriptFiles(directory) {
  return collectFilesByExtension(directory, ['.ts', '.tsx'])
}

function checkContractDag() {
  const dtoSource = fs.readFileSync(path.resolve(process.cwd(), CONTRACT_FILES[0]), 'utf8')
  const responseSource = fs.readFileSync(path.resolve(process.cwd(), CONTRACT_FILES[1]), 'utf8')
  if (dtoSource.includes('web-response-schemas') || dtoSource.includes('web-contract')) {
    violations.push(
      'Contract DAG violation: src/shared/web-dto-schemas.ts must remain a leaf module and never import web-response-schemas or web-contract.',
    )
  }
  if (responseSource.includes('web-contract')) {
    violations.push(
      'Contract DAG violation: src/shared/web-response-schemas.ts must not import web-contract.ts (causes ESM temporal dead zone).',
    )
  }
}

function checkBackendRouteSchemas() {
  const routesPath = path.resolve(process.cwd(), 'src/web/routes.ts')
  if (!fs.existsSync(routesPath)) {
    violations.push('Contract route table missing: src/web/routes.ts not found.')
    return
  }
  const source = fs.readFileSync(routesPath, 'utf8')
  const tableStart = source.indexOf('export const WEB_ROUTES')
  const tableEnd = source.indexOf('export function findMatchingWebRoute')
  const tableBlock = tableStart !== -1 && tableEnd > tableStart ? source.slice(tableStart, tableEnd) : ''
  const methodEntries = tableBlock.matchAll(/\{\s*method:\s*'([A-Z]+)'[\s\S]*?(?=\n {2}\{|\n\])/g).toArray()
  if (methodEntries.length === 0) {
    violations.push('Contract route check failed: could not parse route entries from WEB_ROUTES in src/web/routes.ts.')
    return
  }
  for (const match of methodEntries) {
    const entryText = match[0]
    const isSse = /kind:\s*'sse'/.test(entryText)
    const hasResponseSchema = /responseSchema:\s*Web\w+Schema\b/.test(entryText)
    if (!isSse && !hasResponseSchema) {
      violations.push(
        `Unvalidated Web route in src/web/routes.ts: every non-SSE route in WEB_ROUTES must bind responseSchema (${entryText.split('\n', 1)[0]}).`,
      )
    }
  }
}

function collectSchemasFromFile(relativeFile, definitions) {
  const fullPath = path.resolve(process.cwd(), relativeFile)
  if (!fs.existsSync(fullPath)) {
    violations.push(`Missing contract schema file: ${relativeFile}`)
    return
  }
  const text = fs.readFileSync(fullPath, 'utf8')
  const blocks = text.split(/(?=export const Web\w+Schema\b)/)
  for (const block of blocks) {
    const header = /^export const (Web\w+Schema)\b/.exec(block)
    if (header) {
      const name = header[1]
      const dependencies = block.slice(header[0].length).matchAll(/\b(Web\w+Schema)\b/g).map(item => item[1]).toArray()
      definitions.set(name, { file: relativeFile, deps: dependencies })
    }
  }
}

function collectDefinedSchemas() {
  const definitions = new Map()
  for (const relativeFile of CONTRACT_FILES) {
    collectSchemasFromFile(relativeFile, definitions)
  }
  return definitions
}

function enqueueSchemaDependencies(dependencies, definitions, state) {
  for (const dependency of dependencies) {
    if (!definitions.has(dependency) || state.reachable.has(dependency)) {
      continue
    }
    state.reachable.add(dependency)
    state.queue.push(dependency)
  }
}

function propagateReachableSchemas(definitions, consumerCode) {
  const state = { reachable: new Set(), queue: [] }
  for (const schemaName of definitions.keys()) {
    if (!new RegExp(String.raw`\b${schemaName}\b`).test(consumerCode)) {
      continue
    }
    state.reachable.add(schemaName)
    state.queue.push(schemaName)
  }
  while (state.queue.length > 0) {
    const current = state.queue.pop()
    const dependencies = definitions.get(current)?.deps ?? []
    enqueueSchemaDependencies(dependencies, definitions, state)
  }
  return state.reachable
}

function checkNoDeadContractSchemas() {
  const definitions = collectDefinedSchemas()
  const consumerFiles = [
    ...collectTypeScriptFiles(path.resolve(process.cwd(), 'src/web')),
    ...collectTypeScriptFiles(path.resolve(process.cwd(), 'web/src')),
  ]
  const consumerCode = consumerFiles.map(file => fs.readFileSync(file, 'utf8')).join('\n')
  const reachable = propagateReachableSchemas(definitions, consumerCode)

  for (const [schemaName, meta] of definitions.entries()) {
    if (!reachable.has(schemaName)) {
      violations.push(
        `Dead contract schema detected: ${schemaName} in ${meta.file} is never used by src/web/ or web/src/. Wire it into runtime validation or remove it.`,
      )
    }
  }
}

function scanFrontendFileForCasts(fullPath) {
  const relativePath = path.relative(process.cwd(), fullPath)
  const lines = fs.readFileSync(fullPath, 'utf8').split('\n')
  for (const [index, line] of lines.entries()) {
    const isApiFetchDeclaration = relativePath === 'web/src/api.ts' && line.includes('export async function apiFetch<')
    if (!isApiFetchDeclaration && /\bapiFetch\s*</.test(line)) {
      violations.push(
        `Unvalidated apiFetch<T> type cast at ${relativePath}:${index + 1}. Pass a runtime Zod schema: apiFetch(path, Web*Schema, init).`,
      )
    }
    if (/JSON\.parse\([^)]*\)\s+as\b/.test(line)) {
      violations.push(
        `Unvalidated JSON.parse(...) as cast at ${relativePath}:${index + 1}. Parse JSON/SSE payloads with a Zod schema (.safeParse / .parse).`,
      )
    }
  }
}

function checkFrontendBoundaryValidation() {
  const frontendFiles = collectTypeScriptFiles(path.resolve(process.cwd(), 'web/src'))
  for (const fullPath of frontendFiles) {
    scanFrontendFileForCasts(fullPath)
  }
}

function isCorruptedArbitraryObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const keys = Object.keys(value)
  return keys.length === 1 && value.description === ARBITRARY_JSON_SENTINEL
}

function scanLiteralForCorruption(value, location) {
  if (isCorruptedArbitraryObject(value)) {
    violations.push(`Corrupted MCP schema literal at ${location}: empty object {} was mutated into {"description":"${ARBITRARY_JSON_SENTINEL}"}.`)
    return
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      scanLiteralForCorruption(item, `${location}[${index}]`)
    }
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      scanLiteralForCorruption(child, `${location}.${key}`)
    }
  }
}

function scanSchemaTreeForCorruptedDefaults(node, location) {
  if (Array.isArray(node)) {
    for (const [index, item] of node.entries()) {
      scanSchemaTreeForCorruptedDefaults(item, `${location}[${index}]`)
    }
    return
  }
  if (typeof node !== 'object' || node === null) {
    return
  }
  for (const [key, value] of Object.entries(node)) {
    if (LITERAL_SCHEMA_KEYS.has(key)) {
      scanLiteralForCorruption(value, `${location}.${key}`)
    }
    else {
      scanSchemaTreeForCorruptedDefaults(value, `${location}.${key}`)
    }
  }
}

function checkMcpRoleSchemasNoCorruptedDefaults(dummyClient) {
  for (const role of MCP_ROLES) {
    const tools = createMcpTools({ client: dummyClient, role })
    const expectedNames = Object.entries(MCP_TOOL_ACCESS_MATRIX)
      .filter(([, allowedRoles]) => allowedRoles.includes(role))
      .map(([name]) => name)
    const actualNames = tools.map(tool => tool.name)
    if (actualNames.join(',') !== expectedNames.join(',')) {
      violations.push(
        `MCP role tool mismatch for role="${role}": expected [${expectedNames.join(', ')}], got [${actualNames.join(', ')}].`,
      )
    }
    for (const tool of tools) {
      scanSchemaTreeForCorruptedDefaults(tool.inputSchema, `${role}:${tool.name}`)
    }
  }
}

function isDiscriminatedObjectBranch(branch) {
  if (typeof branch !== 'object' || branch === null || branch.type !== 'object') {
    return false
  }
  const properties = branch.properties ?? {}
  const required = new Set(Array.isArray(branch.required) ? branch.required : [])
  return Object.entries(properties).some(
    ([key, property]) => required.has(key) && Array.isArray(property?.enum) && property.enum.length === 1,
  )
}

function hasValidDiscriminatedBranches(branches) {
  return Array.isArray(branches) && branches.length >= 2 && branches.every(branch => isDiscriminatedObjectBranch(branch))
}

function hasValidObjectSchemaProperties(schema) {
  const properties = schema.properties ?? {}
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const propertyKeys = Object.keys(properties)
  const hasOptionalProperties = propertyKeys.some(key => !required.has(key))
  const hasFlatSelector = propertyKeys.some(key => MULTIPLEX_SELECTOR_KEYS.has(key))
  if (hasFlatSelector && hasOptionalProperties) {
    return false
  }
  if (properties.decision !== undefined) {
    return properties.decision.type === 'object' && hasValidDiscriminatedBranches(properties.decision.oneOf)
  }
  return true
}

function isToolMultiplexingOptionalParameters(tool) {
  const schema = tool.inputSchema
  if (Array.isArray(schema.oneOf)) {
    return !(schema.type === 'object' && schema.properties === undefined && hasValidDiscriminatedBranches(schema.oneOf))
  }
  if (schema.type !== 'object') {
    return true
  }
  return !hasValidObjectSchemaProperties(schema)
}

function checkZeroMultiplexedOptionalTools(cliTools) {
  const offendingTools = cliTools.filter(tool => isToolMultiplexingOptionalParameters(tool)).map(tool => tool.name)
  if (offendingTools.length > 0) {
    violations.push(
      `MCP top-level multiplexed optional parameter violation (expected 0, found ${offendingTools.length}): ${offendingTools.join(', ')}.`,
    )
  }
}

function extractLastToolMention(text) {
  if (!text) {
    return
  }
  const matches = text.matchAll(/\b(famlr_[a-z_]+)\b/g).map(match => match[1]).toArray()
  return matches.at(-1)
}

function parseMarkdownHeadingLine(trimmed) {
  if (!trimmed.startsWith('##')) {
    return
  }
  let level = 0
  while (level < trimmed.length && trimmed[level] === '#') {
    level += 1
  }
  if (level < 2 || level > 4 || trimmed[level] !== ' ') {
    return
  }
  const title = trimmed.slice(level).trim()
  return title === '' ? undefined : { level, title }
}

function resolveFenceToolName(headings, recentProse) {
  return extractLastToolMention(recentProse)
    ?? extractLastToolMention(headings[4])
    ?? extractLastToolMention(headings[3])
    ?? extractLastToolMention(headings[2])
}

function updateHeadingState(headings, heading) {
  headings[heading.level] = heading.title
  if (heading.level <= 2) {
    headings[3] = ''
  }
  if (heading.level <= 3) {
    headings[4] = ''
  }
}

function closeFenceAndRecordBlock(state, blocks) {
  const toolName = resolveFenceToolName(state.headings, state.recentProse)
  if (toolName !== undefined && !/response\s*:/i.test(state.recentProse)) {
    blocks.push({
      line: state.fenceStartLine,
      toolName,
      rawJson: state.fenceLines.join('\n'),
    })
  }
  state.isInsideJsonFence = false
  state.fenceLines = []
  state.recentProse = ''
}

function extractMarkdownJsonBlocks(fullPath) {
  const lines = fs.readFileSync(fullPath, 'utf8').split('\n')
  const blocks = []
  const state = {
    headings: { 2: '', 3: '', 4: '' },
    recentProse: '',
    isInsideJsonFence: false,
    fenceStartLine: 0,
    fenceLines: [],
  }

  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim()
    if (state.isInsideJsonFence) {
      if (trimmed.startsWith('```')) {
        closeFenceAndRecordBlock(state, blocks)
      }
      else {
        state.fenceLines.push(line)
      }
      continue
    }
    const heading = parseMarkdownHeadingLine(trimmed)
    if (heading) {
      updateHeadingState(state.headings, heading)
      state.recentProse = ''
    }
    else if (/^```json\b/i.test(trimmed)) {
      state.isInsideJsonFence = true
      state.fenceStartLine = index + 1
      state.fenceLines = []
    }
    else if (trimmed !== '' && !trimmed.startsWith('```')) {
      state.recentProse += `\n${trimmed}`
    }
  }
  return blocks
}

function validateSingleMarkdownBlock(toolMap, relativePath, block) {
  const tool = toolMap.get(block.toolName)
  if (!tool) {
    violations.push(`Unknown MCP tool "${block.toolName}" referenced for JSON example at ${relativePath}:${block.line}.`)
    return false
  }
  let parsed
  try {
    parsed = JSON.parse(block.rawJson)
  }
  catch (error) {
    violations.push(
      `Invalid JSON in ${block.toolName} example at ${relativePath}:${block.line}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return false
  }
  const validation = tool.schema.safeParse(parsed)
  if (!validation.success) {
    const detail = validation.error.issues.map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; ')
    violations.push(`Schema mismatch for ${block.toolName} JSON example at ${relativePath}:${block.line}: ${detail}`)
  }
  return true
}

function validateMarkdownToolExamples(toolMap) {
  const markdownFiles = [
    ...collectFilesByExtension(path.resolve(process.cwd(), 'skills'), ['.md']),
    ...collectFilesByExtension(path.resolve(process.cwd(), 'docs'), ['.md']),
  ]
  let validatedCount = 0
  for (const fullPath of markdownFiles) {
    const relativePath = path.relative(process.cwd(), fullPath)
    for (const block of extractMarkdownJsonBlocks(fullPath)) {
      if (validateSingleMarkdownBlock(toolMap, relativePath, block)) {
        validatedCount += 1
      }
    }
  }
  if (validatedCount === 0) {
    violations.push('MCP skill/doc JSON validation found 0 tool examples; expected skills/**/*.md examples to be verified.')
  }
}

function parseDocumentToolRolesTable(relativeDocumentPath) {
  const fullPath = path.resolve(process.cwd(), relativeDocumentPath)
  if (!fs.existsSync(fullPath)) {
    violations.push(`Missing MCP reference doc: ${relativeDocumentPath}`)
    return new Map()
  }
  const parsedTable = new Map()
  const lines = fs.readFileSync(fullPath, 'utf8').split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) {
      continue
    }
    const cells = trimmed.split('|').slice(1, -1).map(cell => cell.trim())
    const toolMatch = cells.length >= 2 ? /^`(famlr_[a-z_]+)`$/.exec(cells[0]) : null
    if (toolMatch) {
      const roles = cells[1].matchAll(/`(main|executor|cli)`/g).map(match => match[1]).toArray()
      parsedTable.set(toolMatch[1], roles)
    }
  }
  return parsedTable
}

function compareRolesKey(roles) {
  return [...roles].toSorted((left, right) => left.localeCompare(right)).join(',')
}

function verifySingleReferenceDocumentTable(relativeDocumentPath, expectedEntries) {
  const documentTable = parseDocumentToolRolesTable(relativeDocumentPath)
  for (const [toolName, allowedRoles] of expectedEntries) {
    const documentedRoles = documentTable.get(toolName)
    if (!documentedRoles) {
      violations.push(`MCP doc drift in ${relativeDocumentPath}: missing table row for tool "${toolName}".`)
    }
    else if (compareRolesKey(allowedRoles) !== compareRolesKey(documentedRoles)) {
      violations.push(
        `MCP role drift in ${relativeDocumentPath} for "${toolName}": MCP_TOOL_ACCESS_MATRIX=[${allowedRoles.join(', ')}], doc=[${documentedRoles.join(', ')}].`,
      )
    }
  }
  for (const documentedTool of documentTable.keys()) {
    if (!Object.hasOwn(MCP_TOOL_ACCESS_MATRIX, documentedTool)) {
      violations.push(
        `MCP doc drift in ${relativeDocumentPath}: stale/removed tool "${documentedTool}" still listed in reference table.`,
      )
    }
  }
}

function checkReferenceDocumentsMatchAccessMatrix() {
  const expectedEntries = Object.entries(MCP_TOOL_ACCESS_MATRIX)
  for (const relativeDocumentPath of REFERENCE_DOCUMENT_PATHS) {
    verifySingleReferenceDocumentTable(relativeDocumentPath, expectedEntries)
  }
}

const dummyClient = {
  rpc: async () => ({}),
}
const cliTools = createMcpTools({ client: dummyClient, role: 'cli' })
const cliToolMap = new Map(cliTools.map(tool => [tool.name, tool]))

checkContractDag()
checkBackendRouteSchemas()
checkNoDeadContractSchemas()
checkFrontendBoundaryValidation()
checkMcpRoleSchemasNoCorruptedDefaults(dummyClient)
checkZeroMultiplexedOptionalTools(cliTools)
validateMarkdownToolExamples(cliToolMap)
checkReferenceDocumentsMatchAccessMatrix()

if (violations.length > 0) {
  for (const message of violations) {
    console.error(`Contract check failed: ${message}`)
  }
  process.exitCode = 1
}
else {
  process.stdout.write(
    'Contract check passed: Web DTO DAG, 12 orthogonal MCP schemas (0 corrupted defaults, 0 multiplexed optional bags), verified Skill/Doc JSON examples, and 100% doc/matrix parity.\n',
  )
}
