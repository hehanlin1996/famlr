import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const MAX_FILES_PER_DIR = 15
const ROOTS = [
  { name: 'src', dir: path.resolve(process.cwd(), 'src'), extensions: ['.ts'] },
  { name: 'web', dir: path.resolve(process.cwd(), 'web'), extensions: ['.js', '.ts', '.css'] },
]

const violations = []

function walkDirectory(directory, extensions) {
  const entries = fs.readdirSync(directory, { withFileTypes: true })
  let matchingFileCount = 0

  for (const entry of entries) {
    if (entry.isDirectory()) {
      walkDirectory(path.join(directory, entry.name), extensions)
    }
    else if (entry.isFile() && extensions.some(extension => entry.name.endsWith(extension))) {
      matchingFileCount += 1
    }
  }

  if (matchingFileCount > MAX_FILES_PER_DIR) {
    violations.push({
      directory: path.relative(process.cwd(), directory) || '.',
      count: matchingFileCount,
      extensions: extensions.join('/'),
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
      `Structure check failed: ${violation.directory} has ${violation.count} ${violation.extensions} files (max ${MAX_FILES_PER_DIR}).`,
    )
  }
  process.exitCode = 1
}
else {
  process.stdout.write(`Structure check passed: all directories under src/ and web/ have <= ${MAX_FILES_PER_DIR} files.\n`)
}
