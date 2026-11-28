import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const MAX_TS_FILES_PER_DIR = 15
const SRC_ROOT = path.resolve(process.cwd(), 'src')

const violations = []

function walkDirectory(directory) {
  const entries = fs.readdirSync(directory, { withFileTypes: true })
  let tsFileCount = 0

  for (const entry of entries) {
    if (entry.isDirectory()) {
      walkDirectory(path.join(directory, entry.name))
    }
    else if (entry.isFile() && entry.name.endsWith('.ts')) {
      tsFileCount += 1
    }
  }

  if (tsFileCount > MAX_TS_FILES_PER_DIR) {
    violations.push({
      directory: path.relative(process.cwd(), directory) || 'src',
      count: tsFileCount,
    })
  }
}

if (fs.existsSync(SRC_ROOT)) {
  walkDirectory(SRC_ROOT)
}

if (violations.length > 0) {
  for (const violation of violations) {
    console.error(
      `Structure check failed: ${violation.directory} has ${violation.count} .ts files (max ${MAX_TS_FILES_PER_DIR}).`,
    )
  }
  process.exitCode = 1
}
else {
  process.stdout.write(`Structure check passed: all directories under src/ have <= ${MAX_TS_FILES_PER_DIR} .ts files.\n`)
}
