import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const CONTRACT_FILES = [
  'src/shared/web-dto-schemas.ts',
  'src/shared/web-response-schemas.ts',
  'src/shared/web-contract.ts',
]

const violations = []

function collectTypeScriptFiles(directory) {
  const collected = []
  if (!fs.existsSync(directory)) {
    return collected
  }
  const entries = fs.readdirSync(directory, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      collected.push(...collectTypeScriptFiles(fullPath))
    }
    else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      collected.push(fullPath)
    }
  }
  return collected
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

checkContractDag()
checkBackendRouteSchemas()
checkNoDeadContractSchemas()
checkFrontendBoundaryValidation()

if (violations.length > 0) {
  for (const message of violations) {
    console.error(`Contract check failed: ${message}`)
  }
  process.exitCode = 1
}
else {
  process.stdout.write(
    'Contract check passed: acyclic schema DAG, 100% route responseSchema binding, zero dead schemas, and zero unvalidated frontend casts.\n',
  )
}
