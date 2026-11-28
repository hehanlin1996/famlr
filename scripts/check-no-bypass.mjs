import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const ROOTS = ['src', 'web/src', 'tests']
const EXTENSIONS = ['.ts', '.tsx']
const FORBIDDEN_PATTERNS = [
  { label: 'eslint-disable', regex: /eslint-disable/ },
  { label: 'v8 ignore', regex: /\bv8\s+ignore\b/i },
  { label: 'c8 ignore', regex: /\bc8\s+ignore\b/i },
  { label: 'istanbul ignore', regex: /\bistanbul\s+ignore\b/i },
  { label: '@ts-ignore', regex: /@ts-ignore\b/ },
  { label: '@ts-expect-error', regex: /@ts-expect-error\b/ },
  { label: '@ts-nocheck', regex: /@ts-nocheck\b/ },
]

const violations = []

function scanFile(fullPath) {
  const lines = fs.readFileSync(fullPath, 'utf8').split('\n')
  for (const [index, line] of lines.entries()) {
    for (const pattern of FORBIDDEN_PATTERNS) {
      if (pattern.regex.test(line)) {
        violations.push({
          file: path.relative(process.cwd(), fullPath),
          line: index + 1,
          pattern: pattern.label,
        })
      }
    }
  }
}

function scanDirectory(directory) {
  const entries = fs.readdirSync(directory, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      scanDirectory(fullPath)
    }
    else if (entry.isFile() && EXTENSIONS.some(extension => entry.name.endsWith(extension))) {
      scanFile(fullPath)
    }
  }
}

for (const root of ROOTS) {
  const resolved = path.resolve(process.cwd(), root)
  if (fs.existsSync(resolved)) {
    scanDirectory(resolved)
  }
}

if (violations.length > 0) {
  for (const violation of violations) {
    console.error(`No-bypass check failed: ${violation.file}:${violation.line} contains forbidden "${violation.pattern}".`)
  }
  process.exitCode = 1
}
else {
  process.stdout.write('No-bypass check passed: zero lint/typecheck/coverage bypass directives found.\n')
}
