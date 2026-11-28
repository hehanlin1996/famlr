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

for (const root of ROOTS) {
  if (fs.existsSync(root.dir)) {
    walkDirectory(root.dir, root.extensions)
  }
}

if (violations.length > 0) {
  for (const violation of violations) {
    console.error(
      `Structure check failed: ${violation.directory} has ${violation.count} source files (max ${MAX_FILES_PER_DIR}).`,
    )
  }
  process.exitCode = 1
}
else {
  process.stdout.write(`Structure check passed: all directories under src/ and web/src/ have <= ${MAX_FILES_PER_DIR} source files.\n`)
}
