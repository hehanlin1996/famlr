import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const ROOTS = ['src', 'web/src', 'tests']
const EXTENSIONS = ['.ts', '.tsx']

const eslintDisableToken = ['eslint', 'disable'].join('-')
const tsIgnoreToken = ['@ts', 'ignore'].join('-')
const tsExpectErrorToken = ['@ts', 'expect', 'error'].join('-')
const tsNoCheckToken = ['@ts', 'nocheck'].join('-')
const doubleAssertionLabel = ['as', 'unknown/any', 'as'].join(' ')
const moduleMockLabel = ['vi/jest', 'mock()'].join('.')

const FORBIDDEN_PATTERNS = [
  {
    label: eslintDisableToken,
    regex: new RegExp(eslintDisableToken),
    remediation: 'Fix the underlying lint, complexity, or layer-boundary error instead of suppressing ESLint.',
  },
  {
    label: 'v8 ignore',
    regex: /\bv8\s+ignore\b/i,
    remediation: 'Add a focused unit test or simplify unreachable branches instead of masking coverage.',
  },
  {
    label: 'c8 ignore',
    regex: /\bc8\s+ignore\b/i,
    remediation: 'Add a focused unit test instead of masking coverage.',
  },
  {
    label: 'istanbul ignore',
    regex: /\bistanbul\s+ignore\b/i,
    remediation: 'Add a focused unit test instead of masking coverage.',
  },
  {
    label: tsIgnoreToken,
    regex: new RegExp(String.raw`${tsIgnoreToken}\b`),
    remediation: 'Resolve the TypeScript type mismatch with narrowing or Zod validation.',
  },
  {
    label: tsExpectErrorToken,
    regex: new RegExp(String.raw`${tsExpectErrorToken}\b`),
    remediation: 'Test runtime validation errors via unknown inputs rather than compiler suppression.',
  },
  {
    label: tsNoCheckToken,
    regex: new RegExp(String.raw`${tsNoCheckToken}\b`),
    remediation: 'Keep full strict typechecking enabled in every TypeScript module.',
  },
  {
    label: 'as any',
    regex: /\bas\s+any\b/,
    remediation: 'Use unknown + type guards or a narrow structural interface instead of `as any`.',
  },
  {
    label: doubleAssertionLabel,
    regex: new RegExp([String.raw`\bas`, '(?:unknown|any)', String.raw`as\b`].join(String.raw`\s+`)),
    remediation: 'Extract a narrow structural port interface (Pick<...> / ISP) or use src/store/sqlite-rows.ts.',
  },
  {
    label: moduleMockLabel,
    regex: new RegExp([String.raw`\b(?:vi|jest)`, String.raw`(?:mock|doMock)\s*\(`].join(String.raw`\.`)),
    remediation: 'Inject dependencies via constructor/options interfaces or use real SQLite/socket fixtures.',
  },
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
          remediation: pattern.remediation,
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
    console.error(
      `No-bypass check failed: ${violation.file}:${violation.line} contains forbidden "${violation.pattern}". Fix: ${violation.remediation}`,
    )
  }
  process.exitCode = 1
}
else {
  process.stdout.write(
    'No-bypass check passed: zero lint/typecheck/coverage bypasses, double assertions, or module mocks found.\n',
  )
}
