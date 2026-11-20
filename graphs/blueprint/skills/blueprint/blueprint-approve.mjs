#!/usr/bin/env node
// blueprint-approve.mjs — SKILL.md section 6 (the one approval) as a command
// (spec/contracts/codex-parity-cp-04d.md). THROWAWAY REFERENCE, not for merge.
//
//   node blueprint-approve.mjs <show|approve> --args-file <absolute path>
//
// show prints the compact design and backlog report and the sha256 of run3.json.
// approve takes that hash back, creates integration/<app>, writes the docs with
// write-docs.mjs and commits them; any failure after the switch is rolled back.
// No model call; never pushes.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FILES, freshness, readArgsFile, readRun, readState, redactSecrets, resolveStateDir } from './blueprint-state.mjs'
import { BACKLOG, KNOWLEDGE_MAP, designDoc, main as writeDocs } from './write-docs.mjs'

const CODES = ['INVALID_ARGS', 'NOT_A_REPO', 'MISSING', 'MALFORMED', 'STALE', 'NOT_DESIGN_READY', 'NOT_BACKLOG_READY',
  'INVALID_APP', 'APPROVAL_MISMATCH', 'STAGED_CHANGES', 'BRANCH_EXISTS', 'TARGET_INVALID', 'COMMIT_FAILED', 'GIT_FAILED',
  'WRITE_DOCS_FAILED', 'IO_ERROR', 'ROLLBACK_FAILED']
export const BLUEPRINT_APPROVE_CODES = Object.freeze(Object.fromEntries(CODES.map(c => [c, c])))

const APP_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/
const WROTE = 'write-docs: wrote '
const PASS_THROUGH = new Set(['NOT_A_REPO', 'MISSING', 'MALFORMED', 'INVALID_ARGS', 'IO_ERROR'])

class ApproveError extends Error {
  constructor(code, exit) { super(code); this.code = code; this.exit = exit }
}
const fail = (code, exit = 2) => { throw new ApproveError(code, exit) }

// A CP-04a call: its known codes pass through, anything else is IO_ERROR.
function stateCall(fn) {
  try { return fn() } catch (error) {
    if (error instanceof ApproveError) throw error
    fail(PASS_THROUGH.has(error?.code) ? error.code : 'IO_ERROR', error?.code === 'INVALID_ARGS' ? 1 : 2)
  }
}

function git(repo, args) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  return { status: r.error ? null : r.status, stdout: typeof r.stdout === 'string' ? r.stdout : '' }
}
const chomp = s => (s.endsWith('\n') ? s.slice(0, -1) : s)

// ---------- input ----------
function parseArgv(argv) {
  if (argv.length !== 3 || !['show', 'approve'].includes(argv[0]) || argv[1] !== '--args-file') fail('INVALID_ARGS', 1)
  const allowed = argv[0] === 'show' ? ['repo'] : ['repo', 'approvalSha256']
  const args = stateCall(() => readArgsFile(argv[2], allowed))
  if (typeof args.repo !== 'string' || !isAbsolute(args.repo) || args.repo.includes('\0')) fail('INVALID_ARGS', 1)
  return { verb: argv[0], args }
}

// ---------- the checks both verbs run ----------
function check(repo) {
  const top = git(repo, ['rev-parse', '--show-toplevel'])
  let real
  try { real = realpathSync(repo) } catch { fail('NOT_A_REPO') }
  if (top.status !== 0 || chomp(top.stdout) !== real) fail('NOT_A_REPO')
  const dir = stateCall(() => resolveStateDir(repo))
  const state = stateCall(() => readState(dir))
  const run2 = stateCall(() => readRun(dir, 2))
  const run3 = stateCall(() => readRun(dir, 3))
  const fresh = stateCall(() => freshness(dir))
  if (fresh.design !== 'fresh' || fresh.backlog !== 'fresh') fail('STALE')
  if (run2.status !== 'design-ready') fail('NOT_DESIGN_READY')
  if (run3.status !== 'backlog-ready') fail('NOT_BACKLOG_READY')
  const app = run3.backlog.app
  if (typeof app !== 'string' || !APP_SLUG.test(app)) fail('INVALID_APP')
  let bytes
  try { bytes = readFileSync(join(dir, FILES.run3)) } catch { fail('IO_ERROR') }
  return { dir, state, run2, run3, app, hash: createHash('sha256').update(bytes).digest('hex') }
}

// ---------- show ----------
const list = x => (Array.isArray(x) ? x : [])
const isPlain = v => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype
function value(v) {
  const s = typeof v === 'string' ? v : v === null || v === undefined ? '' : JSON.stringify(v)
  return redactSecrets(s).replace(/\s+/g, ' ').trim()
}
const ids = (x, empty = 'none') => (list(x).length ? list(x).map(value).join(', ') : empty)
const orNone = s => (s === '' ? 'none' : s)
const section = (title, lines) => [title, ...(lines.length ? lines : ['- None.'])]
const noteLine = note => {
  if (!isPlain(note)) return `- ${value(note)}`
  const fix = value(note.fix)
  return `- ${value(note.issue)}${fix ? ` (fix: ${fix})` : ''}`
}

function report({ state, run2, run3, app, hash }) {
  const d = run2.design
  const owners = new Map(list(run3.owners).filter(isPlain).map(o => [o.id, o]))
  const modules = list(d.modules).flatMap(m => {
    const lines = [`- ${value(m.id)} ${value(m.name)}: ${value(m.responsibility)} (${ids(m.requirements, 'no requirement')})`]
    if (m.boundary) {
      const others = list(m.shapes).map(s => s && s.name).filter(name => name !== m.pick)
      lines.push(`  Boundary: picked ${value(m.pick)} over ${others.map(value).join(', ')}`)
    }
    return lines
  })
  const lines = [
    `Blueprint approval: ${app}`,
    `Branch: integration/${app}`,
    `Summary: ${value(d.summary)}`,
    ...section('Modules:', modules),
    ...section('ADRs:', list(d.adrs).map(a => `- ${value(a.id)} ${value(a.title)}: ${value(a.decision)}`)),
    ...section('Departures from the default stack:', list(d.departures).map(x => `- ${value(x.what)} instead of ${value(x.default)}`)),
    ...section('Knowledge:', list(d.knowledge).map(k => `- ${value(k.id)} ${value(k.knowledge)}: owner ${orNone(value(k.owner))}, built in ${orNone(value(owners.get(k.id)?.built_in))}`)),
    ...section('Unverified premises:', list(d.premises).filter(p => p && p.status === 'UNVERIFIED')
      .map(p => `- ${value(p.claim)} (${value(p.evidence) || 'no evidence yet'})`)),
    ...section('Design notes:', list(run2.notes).map(noteLine)),
    ...section('Slices:', list(run3.backlog.slices).map(s => `- ${value(s.id)} ${value(s.title)}: ${value(s.goal)} (requirements: ${ids(s.requirements)}; depends on: ${ids(s.depends_on)}; criteria: ${list(s.acceptance).length})`)),
    ...section('Backlog notes:', list(run3.notes).map(noteLine)),
    ...section('Preflight still owed:', list(state.preflight).filter(p => p.have !== true).map(p => `- ${value(p.what)}`)),
    `approvalSha256: ${hash}`,
  ]
  return `${lines.join('\n')}\n`
}

// ---------- approve ----------
function kind(path) {
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink()) return 'link'
    return st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other'
  } catch (error) {
    if (error.code === 'ENOENT') return 'absent'
    fail('IO_ERROR')
  }
}

function approve(repo, checked, approvalSha256) {
  const { dir, app } = checked
  if (typeof approvalSha256 !== 'string' || approvalSha256 !== checked.hash) fail('APPROVAL_MISMATCH')
  const staged = git(repo, ['diff', '--cached', '--quiet'])
  if (staged.status === 1) fail('STAGED_CHANGES')
  if (staged.status !== 0) fail('GIT_FAILED')
  const branch = `integration/${app}`
  const exists = git(repo, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`])
  if (exists.status === 0) fail('BRANCH_EXISTS')
  if (exists.status !== 1) fail('GIT_FAILED')
  const targets = [designDoc(app), BACKLOG, KNOWLEDGE_MAP]
  // Directories first: a docs that is a file would make the target lstat fail with ENOTDIR.
  for (const d of ['docs', 'docs/blueprint']) if (!['absent', 'dir'].includes(kind(join(repo, d)))) fail('TARGET_INVALID')
  for (const t of targets) if (!['absent', 'file'].includes(kind(join(repo, t)))) fail('TARGET_INVALID')

  const head = git(repo, ['rev-parse', '-q', '--verify', 'HEAD'])
  if (head.status === 1) {
    if (git(repo, ['commit', '--allow-empty', '-m', `blueprint: start ${app}`]).status !== 0) fail('COMMIT_FAILED')
  } else if (head.status !== 0) fail('GIT_FAILED')

  const sym = git(repo, ['symbolic-ref', '-q', 'HEAD'])
  let back
  if (sym.status === 0) back = ['switch', chomp(sym.stdout).replace(/^refs\/heads\//, '')]
  else if (sym.status === 1) {
    const sha = git(repo, ['rev-parse', 'HEAD'])
    if (sha.status !== 0) fail('GIT_FAILED')
    back = ['switch', '--detach', chomp(sha.stdout)]
  } else fail('GIT_FAILED')

  if (git(repo, ['switch', '-c', branch]).status !== 0) fail('GIT_FAILED')

  // From here on every failure rolls back.
  let snapshot = null
  let added = null
  try {
    try {
      snapshot = {
        files: targets.map(t => [t, kind(join(repo, t)) === 'file' ? readFileSync(join(repo, t)) : null]),
        dirs: ['docs/blueprint', 'docs'].map(d => [d, kind(join(repo, d)) === 'dir']),
      }
    } catch { fail('IO_ERROR', 3) }
    const { code, out } = writeDocs([join(dir, FILES.run2), join(dir, FILES.run3), repo])
    if (code !== 0 || typeof out !== 'string' || !out.startsWith(WROTE)) fail('WRITE_DOCS_FAILED', 3)
    const paths = out.slice(WROTE.length).split(' ')
    if (!paths.length || !paths.every(p => targets.includes(p)) || new Set(paths).size !== paths.length) fail('WRITE_DOCS_FAILED', 3)
    added = paths
    if (git(repo, ['add', '--', ...paths]).status !== 0) fail('COMMIT_FAILED', 3)
    if (git(repo, ['commit', '-m', `blueprint: design and backlog for ${app}`]).status !== 0) fail('COMMIT_FAILED', 3)
  } catch (error) {
    const code = error instanceof ApproveError ? error.code : 'IO_ERROR'
    const ok = rollback(repo, { snapshot, added, back, branch })
    throw ok ? new ApproveError(code, 3) : new ApproveError('ROLLBACK_FAILED', 4)
  }
  // The commit exists: no rollback from here (contract step 11).
  const commit = git(repo, ['rev-parse', 'HEAD'])
  if (commit.status !== 0) fail('GIT_FAILED', 3)
  return { branch, commit: chomp(commit.stdout), paths: added }
}

// Every step runs, even after one fails. Returns true only when all succeeded.
function rollback(repo, { snapshot, added, back, branch }) {
  let ok = true
  const step = fn => { try { if (fn() === false) ok = false } catch { ok = false } }
  if (added) step(() => git(repo, ['reset', '-q', '--', ...added]).status === 0)
  if (snapshot) {
    for (const [t, bytes] of snapshot.files) {
      step(() => {
        const path = join(repo, t)
        if (bytes !== null) writeFileSync(path, bytes)
        else if (kind(path) !== 'absent') unlinkSync(path)
      })
    }
    for (const [d, existed] of snapshot.dirs) {
      step(() => {
        const path = join(repo, d)
        if (!existed && kind(path) === 'dir' && readdirSync(path).length === 0) rmdirSync(path)
      })
    }
  }
  step(() => git(repo, back).status === 0)
  step(() => git(repo, ['branch', '-D', branch]).status === 0)
  return ok
}

// ---------- CLI ----------
export function run(argv) {
  try {
    const { verb, args } = parseArgv(argv)
    const checked = check(args.repo)
    if (verb === 'show') return { exitCode: 0, stdout: report(checked), stderr: '' }
    const result = approve(args.repo, checked, args.approvalSha256)
    return { exitCode: 0, stdout: `${JSON.stringify(result)}\n`, stderr: '' }
  } catch (error) {
    const known = error instanceof ApproveError
    return { exitCode: known ? error.exit : 2, stdout: '', stderr: `${JSON.stringify({ error: known ? error.code : 'IO_ERROR' })}\n` }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const { exitCode, stdout, stderr } = run(process.argv.slice(2))
  process.stdout.write(stdout)
  process.stderr.write(stderr)
  process.exitCode = exitCode
}
