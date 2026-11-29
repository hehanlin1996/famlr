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
  process.stdout.write(`Structure check passed: all directories under src/ and web/src/ have <= ${MAX_FILES_PER_DIR} source files, root hygiene clean, and zero /api/herdr/ coupling in web/src.\n`)
}
