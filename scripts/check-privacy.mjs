import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const GIT_BIN = fs.existsSync('/usr/bin/git') ? '/usr/bin/git' : '/usr/local/bin/git'

function joinParts(...parts) {
  return parts.join('')
}

const FORBIDDEN_IDENTITY_REGEX = new RegExp(
  [
    joinParts('byte', 'dance'),
    joinParts('byted', String.raw`\.org`),
    joinParts('hehanlin', String.raw`\.lq`),
  ].join('|'),
  'i',
)

const FORBIDDEN_CONTENT_PATTERNS = [
  { label: 'corporate domain', regex: new RegExp(joinParts('byte', 'dance'), 'i') },
  { label: 'internal git/grafana host', regex: new RegExp(joinParts('byted', String.raw`\.org`), 'i') },
  { label: 'internal docs host', regex: new RegExp(joinParts('lark', 'office'), 'i') },
  { label: 'corporate username', regex: new RegExp(joinParts('hehanlin', String.raw`\.lq`), 'i') },
  { label: 'personal data00 path', regex: new RegExp(joinParts('/data00/home/', 'hehanlin'), 'i') },
  { label: 'real feishu profile', regex: new RegExp(joinParts('cli_a96cb146', '6af89cc4'), 'i') },
  { label: 'real feishu app id', regex: new RegExp(joinParts('cli_aa8ff7f8', '9bb89bef'), 'i') },
  { label: 'real owner open id', regex: new RegExp(joinParts('ou_e9153c47a90b1b3f', '980a3a3392f073de'), 'i') },
]

function readGitConfigValue(key) {
  try {
    return execFileSync(GIT_BIN, ['config', key], { encoding: 'utf8' }).trim()
  }
  catch {
    return ''
  }
}

function checkGitIdentity(violations) {
  for (const key of ['user.name', 'user.email']) {
    const value = readGitConfigValue(key)
    if (value !== '' && FORBIDDEN_IDENTITY_REGEX.test(value)) {
      violations.push(
        `Git config ${key}="${value}" uses a restricted corporate identity. Fix with:\n`
        + `  git config --local user.name "hehanlin1996"\n`
        + `  git config --local user.email "china.hehanlin@outlook.com"`,
      )
    }
  }
}

function listTrackedFiles() {
  const raw = execFileSync(GIT_BIN, ['ls-files', '-z'], { encoding: 'utf8' })
  return raw.split('\0').filter(Boolean)
}

function scanFileContent(relativePath, content, violations) {
  const lines = content.split('\n')
  for (const [index, line] of lines.entries()) {
    for (const pattern of FORBIDDEN_CONTENT_PATTERNS) {
      if (pattern.regex.test(line)) {
        violations.push(`Tracked file ${relativePath}:${index + 1} contains ${pattern.label}.`)
      }
    }
  }
}

function scanTrackedFiles(violations) {
  for (const relativePath of listTrackedFiles()) {
    const fullPath = path.resolve(process.cwd(), relativePath)
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      continue
    }
    const content = fs.readFileSync(fullPath, 'utf8')
    scanFileContent(relativePath, content, violations)
  }
}

const violations = []
checkGitIdentity(violations)
scanTrackedFiles(violations)

if (violations.length > 0) {
  for (const violation of violations) {
    console.error(`Privacy check failed: ${violation}`)
  }
  process.exitCode = 1
}
else {
  process.stdout.write('Privacy check passed: git identity and tracked files are clean.\n')
}
