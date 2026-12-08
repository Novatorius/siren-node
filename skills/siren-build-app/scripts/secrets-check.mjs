#!/usr/bin/env node
// Checks a Siren app's folder for leaked secrets without printing any of them.
//
//   node secrets-check.mjs [folder]
//
// It reads SIREN_API_KEY, SIREN_SIGNING_SECRET and SIREN_TOKEN from the env
// files siren apps apply and siren listen write (.env.sandbox, .env.live)
// and from .env, .env.local and this shell. For each value it prints a
// fingerprint, the first 8 hex characters of its SHA-256, so two copies can
// be compared without showing either. Then it checks, in the git repository
// that holds the folder, that each env file is ignored and untracked, and
// that no staged or unstaged change holds one of those values or text shaped
// like a Siren key or token. It prints file names and line numbers only.
//
// Exit 0: nothing found. Exit 1: something to fix. Exit 2: it could not check.
// Node 18 or later, no dependencies.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const folder = resolve(process.argv[2] ?? '.')
const ENV_FILES = ['.env.sandbox', '.env.live', '.env', '.env.local']
const NAMES = ['SIREN_API_KEY', 'SIREN_SIGNING_SECRET', 'SIREN_TOKEN']
const SHAPES = [
  [/sk_(live|test)_[A-Za-z0-9]{8,}/, 'text shaped like a Siren app key'],
  [/siren_pat_[0-9a-f]{48}/, 'text shaped like a Siren personal access token'],
]

const fingerprint = (value) => createHash('sha256').update(value).digest('hex').slice(0, 8)
const kindOf = (value) => (value.startsWith('sk_test_') ? 'sandbox key' : value.startsWith('sk_live_') ? 'live key' : value.startsWith('siren_pat_') ? 'personal token' : 'secret')

/** The SIREN_ values an env file sets, read by line. Quotes around a value are dropped. */
function readEnv(path) {
  const found = {}
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*)\s*$/.exec(line)
    if (!match || !NAMES.includes(match[1])) continue
    const value = match[2].replace(/^(['"])(.*)\1$/, '$2')
    if (value !== '') found[match[1]] = value
  }
  return found
}

const secrets = [] // { where, name, value }
for (const file of ENV_FILES) {
  const path = join(folder, file)
  if (!existsSync(path)) continue
  for (const [name, value] of Object.entries(readEnv(path))) secrets.push({ where: file, name, value })
}
for (const name of NAMES) {
  const value = process.env[name]
  if (value) secrets.push({ where: 'this shell', name, value })
}

console.log(`Secrets in ${folder}`)
if (secrets.length === 0) console.log('  none found in .env.sandbox, .env.live, .env, .env.local or this shell')
for (const { where, name, value } of secrets) console.log(`  ${where.padEnd(12)} ${name.padEnd(20)} ${kindOf(value).padEnd(14)} fingerprint ${fingerprint(value)}`)

const git = (...args) => spawnSync('git', ['-C', folder, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
const top = git('rev-parse', '--show-toplevel')
if (top.status !== 0) {
  console.log('\nNot inside a git repository, so nothing was checked against git.')
  process.exit(secrets.length === 0 ? 0 : 2)
}

const problems = []
for (const file of ENV_FILES) {
  if (!existsSync(join(folder, file))) continue
  if (git('ls-files', '--error-unmatch', '--', file).status === 0) problems.push(`${file} is tracked by git. Remove it with git rm --cached ${file} and treat its values as leaked.`)
  else if (git('check-ignore', '-q', '--', file).status !== 0) problems.push(`${file} is not ignored. Add it to .gitignore.`)
}

/** Each added line of a diff, with its file and new line number. */
function addedLines(diff) {
  const lines = []
  let file = null
  let at = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) file = line.slice(4).replace(/^b\//, '')
    else if (line.startsWith('@@')) at = Number(/\+(\d+)/.exec(line)?.[1] ?? 0)
    else if (line.startsWith('+')) lines.push({ file, at: at++, text: line.slice(1) })
    else if (!line.startsWith('-')) at++
  }
  return lines
}

const diffs = [git('diff', '--cached', '--unified=0', '--no-color'), git('diff', '--unified=0', '--no-color')]
const root = top.stdout.trim()
const untracked = spawnSync('git', ['-C', root, 'ls-files', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' }).stdout.split('\0').filter(Boolean)
const added = diffs.flatMap((diff) => addedLines(diff.stdout ?? ''))
for (const file of untracked) {
  const path = join(root, file)
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    continue
  }
  if (text.includes('\0')) continue
  text.split('\n').forEach((line, index) => added.push({ file, at: index + 1, text: line }))
}

const seen = new Set()
for (const { file, at, text } of added) {
  for (const { where, name, value } of secrets) {
    if (text.includes(value)) problems.push(`${file}:${at} holds the ${name} from ${where}.`)
  }
  for (const [shape, words] of SHAPES) {
    const spot = `${file}:${at}:${words}`
    if (shape.test(text) && !seen.has(spot) && !secrets.some(({ value }) => text.includes(value))) {
      seen.add(spot)
      problems.push(`${file}:${at} holds ${words}. Check whether it is real.`)
    }
  }
}

console.log('')
if (problems.length === 0) {
  console.log('Git: the env files are ignored, and no change or new file holds a secret.')
  process.exit(0)
}
console.log('Fix before you commit:')
for (const problem of problems) console.log(`  ${problem}`)
process.exit(1)
