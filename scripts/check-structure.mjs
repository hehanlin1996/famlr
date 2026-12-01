import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const MAX_FILES_PER_DIR = 15
const ROOTS = [
  { dir: path.resolve(process.cwd(), 'src'), extensions: ['.ts'] },
  { dir: path.resolve(process.cwd(), 'web/src'), extensions: ['.ts', '.tsx'] },
]

const violations = []

function walkDirectory(directory, extensions) {
  const entries = fs.readdirSync(directory, { withFileTypes: true })
  let fileCount = 0

  for (const entry of entries) {
    if (entry.isDirectory()) {
      walkDirectory(path.join(directory, entry.name), extensions)
    }
    else if (entry.isFile() && extensions.some(extension => entry.name.endsWith(extension))) {
      fileCount += 1
    }
  }

  if (fileCount > MAX_FILES_PER_DIR) {
    violations.push({
      directory: path.relative(process.cwd(), directory) || '.',
      count: fileCount,
    })
  }
}

const ROOT_STRAY_PATTERNS = [/\.png$/i, /\.db(?:-wal|-shm)?$/i, /\.sock$/i, /\.log$/i, /\.lock$/i]

function checkRepoRootHygiene() {
  const cwd = process.cwd()
  const entries = fs.readdirSync(cwd, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue
    }
    if (ROOT_STRAY_PATTERNS.some(pattern => pattern.test(entry.name))) {
      violations.push({
        kind: 'hygiene',
        message: `Repo root hygiene check failed: stray artifact "${entry.name}" found in repository root.`,
      })
    }
  }
}

function checkWebHostCoupling(directory) {
  const entries = fs.readdirSync(directory, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      checkWebHostCoupling(fullPath)
    }
    else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      const content = fs.readFileSync(fullPath, 'utf8')
      if (content.includes('/api/herdr/')) {
        violations.push({
          kind: 'coupling',
          message: `Host-coupling check failed: ${path.relative(process.cwd(), fullPath)} references /api/herdr/ directly instead of /api/hosts/.`,
        })
      }
    }
  }
}

function inspectTestFile(fullPath, fileName) {
  const relativePath = path.relative(process.cwd(), fullPath).replaceAll('\\', '/')
  if (/gap/i.test(fileName)) {
    violations.push({
      kind: 'test-naming',
      message: `Test naming check failed: ${relativePath} uses "*gap*" patch naming. Organize tests by domain capability instead of coverage-gap buckets.`,
    })
  }
  if (relativePath.startsWith('tests/e2e/') && fs.readFileSync(fullPath, 'utf8').includes('setMockFetch')) {
    violations.push({
      kind: 'fake-e2e',
      message: `E2E integrity check failed: ${relativePath} calls setMockFetch. Move mocked UI unit tests to tests/web/ and reserve tests/e2e/ for real HTTP/Unix-socket/SQLite end-to-end suites.`,
    })
  }
}

function checkTestsTierIntegrity(directory) {
  const entries = fs.readdirSync(directory, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      checkTestsTierIntegrity(fullPath)
    }
    else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      inspectTestFile(fullPath, entry.name)
    }
  }
}

function checkVitestConfigSeparation() {
  const unitConfigPath = path.resolve(process.cwd(), 'vitest.config.ts')
  const e2eConfigPath = path.resolve(process.cwd(), 'vitest.e2e.config.ts')
  if (fs.existsSync(unitConfigPath) && !fs.readFileSync(unitConfigPath, 'utf8').includes('tests/e2e/**')) {
    violations.push({
      kind: 'vitest-tier',
      message: 'Vitest tier check failed: vitest.config.ts must exclude "tests/e2e/**" so unit coverage cannot be inflated by E2E runs.',
    })
  }
  if (fs.existsSync(e2eConfigPath)) {
    const e2eContent = fs.readFileSync(e2eConfigPath, 'utf8')
    if (!e2eContent.includes('tests/e2e/**/*.test.ts')) {
      violations.push({
        kind: 'vitest-tier',
        message: 'Vitest tier check failed: vitest.e2e.config.ts must scope include strictly to tests/e2e/**.',
      })
    }
    if (!e2eContent.includes('\'src/**/*.ts\'') || !e2eContent.includes('\'web/src/**/*.{ts,tsx}\'')) {
      violations.push({
        kind: 'vitest-tier',
        message: 'Vitest tier check failed: vitest.e2e.config.ts coverage.include must span full repo (src/**/*.ts and web/src/**/*.{ts,tsx}).',
      })
    }
  }
}

for (const root of ROOTS) {
  if (fs.existsSync(root.dir)) {
    walkDirectory(root.dir, root.extensions)
  }
}
checkRepoRootHygiene()
const webSourceDirectory = path.resolve(process.cwd(), 'web/src')
if (fs.existsSync(webSourceDirectory)) {
  checkWebHostCoupling(webSourceDirectory)
}
const testsDirectory = path.resolve(process.cwd(), 'tests')
if (fs.existsSync(testsDirectory)) {
  checkTestsTierIntegrity(testsDirectory)
}
checkVitestConfigSeparation()

if (violations.length > 0) {
  for (const violation of violations) {
    if (violation.message === undefined) {
      console.error(
        `Structure check failed: ${violation.directory} has ${violation.count} source files (max ${MAX_FILES_PER_DIR}).`,
      )
    }
    else {
      console.error(violation.message)
    }
  }
  process.exitCode = 1
}
else {
  process.stdout.write(
    `Structure check passed: <= ${MAX_FILES_PER_DIR} files/dir, root clean, zero /api/herdr/ coupling, and strict unit/E2E tier separation.\n`,
  )
}
