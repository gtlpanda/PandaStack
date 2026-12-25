// plan-approval.mjs - owner approval records for plans (merge-policy P3, inert: nothing reads them yet).
// An agent stores a plan's exact bytes under <git common dir>/pandastack/plans/<sha256>.plan; the owner
// approves it from a terminal (`! pandastack approve <id>`), which writes <sha256>.approved. Editing a plan
// changes its sha256, which has no approval. This stops confused agents, not one that writes the file itself.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { git as rawGit } from '../../../build/skills/build-app/driver/proc.mjs'
import { gitEnv } from './git-env.mjs'

const SAFE_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
const MAX_BYTES = 1024 * 1024
const HEADER = 'Protected changes:'
const SHA = /^[0-9a-f]{64}$/
const UTF8 = new TextDecoder('utf-8', { fatal: true })
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }) }
const shellQuote = s => `'${s.replace(/'/g, "'\\''")}'`

// A repo-relative literal path: no C0 or C1 control character, '\', '*', '?', '[' or
// ']', no leading '/' or ':' (pathspec magic), and no empty, '.' or '..' segment. ONE trailing '/'
// marks a directory prefix.
function entryProblem(entry) {
  if (typeof entry !== 'string' || entry === '') return 'is empty'
  if (/[\u0000-\u001f\u007f-\u009f\\*?[\]]/.test(entry)) return 'has a control, backslash or glob character'
  if (entry.startsWith('/') || entry.startsWith(':')) return 'is absolute or pathspec magic'
  return entry.replace(/\/$/, '').split('/').every(s => !['', '.', '..'].includes(s)) ? null : "has an empty, '.' or '..' segment"
}

// Text plans list entries as '- path' bullets after a line that is exactly 'Protected changes:'.
function textEntries(text) {
  const lines = text.split('\n').map(l => l.replace(/\r$/, ''))
  const at = lines.flatMap((l, i) => (l === HEADER ? [i] : []))
  if (at.length > 1) return { reason: `the "${HEADER}" line appears more than once` }
  const out = []
  for (const line of at.length ? lines.slice(at[0] + 1) : []) {
    if (!line.startsWith('- ')) break
    const e = line.slice(2).trim()
    out.push(e.length >= 2 && e.startsWith('`') && e.endsWith('`') ? e.slice(1, -1) : e)
  }
  return { entries: out }
}

// { ok, kind, protectedChanges } or { ok: false, reason }. Never throws.
export function parsePlan(input) {
  if (typeof input === 'string' && !input.isWellFormed()) return { ok: false, reason: 'the plan is not valid UTF-8 text' }
  if (typeof input !== 'string' && !Buffer.isBuffer(input)) return { ok: false, reason: 'a plan must be a Buffer or a string' }
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8')
  if (bytes.length === 0) return { ok: false, reason: 'the plan is empty' }
  if (bytes.length > MAX_BYTES) return { ok: false, reason: `the plan is over ${MAX_BYTES} bytes` }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { ok: false, reason: 'the plan starts with a byte-order mark' }
  let text
  try { text = UTF8.decode(bytes) } catch { return { ok: false, reason: 'the plan is not valid UTF-8' } }
  let json = null
  try { json = JSON.parse(text) } catch { /* not JSON: a text plan */ }
  let kind = 'text', entries
  if (isObject(json)) {
    kind = 'json'
    // What the owner reads must be what is parsed: no escaped keys, no duplicate key (JSON.parse keeps the last).
    if (/\\u/.test(text)) return { ok: false, reason: 'a JSON plan may not use \\u escapes' }
    if (text.split('"protectedChanges"').length > 2) return { ok: false, reason: 'protectedChanges appears more than once' }
    entries = Object.hasOwn(json, 'protectedChanges') ? json.protectedChanges : []
    if (!Array.isArray(entries) || !entries.every(e => typeof e === 'string')) return { ok: false, reason: 'protectedChanges must be an array of strings' }
  } else {
    const listed = textEntries(text)
    if (listed.reason) return { ok: false, reason: listed.reason }
    entries = listed.entries
  }
  for (const e of entries) { const why = entryProblem(e); if (why) return { ok: false, reason: `protected change ${JSON.stringify(e)} ${why}` } }
  return { ok: true, kind, protectedChanges: entries }
}

function storeDir(repo) {
  if (typeof repo !== 'string' || repo === '') refuse('NOT_A_REPO', 'a repo path is required')
  const r = rawGit(repo, [...SAFE_GIT, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeoutMs: 15_000, env: gitEnv() })
  if (!r.ok || !r.stdout.trim()) refuse('NOT_A_REPO', `${repo} is not a git repository`)
  return join(r.stdout.trim(), 'pandastack', 'plans')
}

// Writes bytes to a private temp file beside the target, then publishes it with place(tmp).
function viaTemp(dir, bytes, place) {
  const tmp = join(dir, `.tmp-${process.pid}-${randomUUID()}`)
  try { writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' }); return place(tmp) } finally { rmSync(tmp, { force: true }) }
}

// The approval record of sha in dir, if it is sound: { sha256, approvedAt } or null.
function recordOf(dir, sha) {
  try {
    const rec = JSON.parse(readFileSync(join(dir, `${sha}.approved`), 'utf8'))
    return isObject(rec) && rec.sha256 === sha && typeof rec.approvedAt === 'string' ? rec : null
  } catch { return null }
}

export function requestApproval({ repo, planPath }) {
  const bytes = readFileSync(planPath)
  const parsed = parsePlan(bytes)
  if (!parsed.ok) refuse('INVALID', `invalid plan: ${parsed.reason}`)
  const dir = storeDir(repo), sha = sha256(bytes), file = join(dir, `${sha}.plan`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!existsSync(file) || !readFileSync(file).equals(bytes)) viaTemp(dir, bytes, tmp => renameSync(tmp, file))
  return { sha256: sha, shortId: sha.slice(0, 6), kind: parsed.kind, protectedChanges: parsed.protectedChanges, approved: recordOf(dir, sha) !== null }
}

export function approvePlan({ repo, id, now = new Date() }) {
  if (typeof id !== 'string' || !/^[0-9a-f]{6,64}$/i.test(id)) refuse('USAGE', 'the plan id must be 6 to 64 hex characters')
  const dir = storeDir(repo), prefix = id.toLowerCase()
  const names = existsSync(dir) ? readdirSync(dir) : []
  const candidates = names.filter(n => /^[0-9a-f]{64}\.plan$/.test(n)).map(n => n.slice(0, 64)).filter(s => s.startsWith(prefix)).sort()
  if (!candidates.length) refuse('NOT_FOUND', `no stored plan matches ${prefix}`)
  if (candidates.length > 1) throw Object.assign(new Error(`${prefix} matches ${candidates.length} plans, type a longer id: ${candidates.join(', ')}`), { code: 'AMBIGUOUS', candidates })
  const [sha] = candidates, bytes = readFileSync(join(dir, `${sha}.plan`))
  if (sha256(bytes) !== sha) refuse('CORRUPT', `stored plan ${sha} was changed after it was requested`)
  const parsed = parsePlan(bytes)
  if (!parsed.ok) refuse('INVALID', `stored plan ${sha} is invalid: ${parsed.reason}`)
  const result = alreadyApproved => ({ sha256: sha, shortId: sha.slice(0, 6), protectedChanges: parsed.protectedChanges, alreadyApproved })
  const approvedAt = now.toISOString()
  const created = viaTemp(dir, JSON.stringify({ sha256: sha, approvedAt }), tmp => {
    try { linkSync(tmp, join(dir, `${sha}.approved`)); return true } catch (e) { if (e.code === 'EEXIST') return false; throw e }
  })
  if (created) return { ...result(false), approvedAt }
  const rec = recordOf(dir, sha)
  if (!rec) refuse('CORRUPT', `the approval record of ${sha} is unreadable`)
  return { ...result(true), approvedAt: rec.approvedAt }
}

// { ok: true, sha256, protectedChanges, approvedAt } only for an approved, unedited plan. Never throws.
export function readApprovedPlan(repo, sha) {
  try {
    if (typeof sha !== 'string' || !SHA.test(sha)) return { ok: false, reason: 'not a lowercase sha256' }
    const dir = storeDir(repo), file = join(dir, `${sha}.plan`)
    if (!existsSync(file)) return { ok: false, reason: `no stored plan ${sha}` }
    const bytes = readFileSync(file)
    if (sha256(bytes) !== sha) return { ok: false, reason: `stored plan ${sha} was edited` }
    const parsed = parsePlan(bytes)
    if (!parsed.ok) return { ok: false, reason: parsed.reason }
    const rec = recordOf(dir, sha)
    if (!rec) return { ok: false, reason: `plan ${sha} has no sound approval record` }
    return { ok: true, sha256: sha, protectedChanges: parsed.protectedChanges, approvedAt: rec.approvedAt }
  } catch (e) { return { ok: false, reason: String(e?.message || e) } }
}

// argv: ['request', '--plan', FILE, ...] or ['approve', ID, ...], each with an optional --repo PATH.
function parseArgs(argv) {
  const [command, ...rest] = argv
  const forms = { request: 'request --plan FILE [--repo PATH]', approve: 'approve ID [--repo PATH]' }
  const usage = () => refuse('USAGE', `usage: ${forms[command] ?? Object.values(forms).join(' | ')}`)
  if (!Object.hasOwn(forms, command)) usage()
  const options = {}, flags = command === 'request' ? ['--plan', '--repo'] : ['--repo']
  for (let i = 0; i < rest.length; i++) {
    if (flags.includes(rest[i])) {
      const key = rest[i].slice(2), value = rest[++i]
      if (key in options || !value || value.startsWith('--')) usage()
      options[key] = value
    } else if (command === 'approve' && !rest[i].startsWith('--') && options.id === undefined) options.id = rest[i]
    else usage()
  }
  if ((command === 'request' && !options.plan) || (command === 'approve' && !options.id)) usage()
  return { command, ...options, repo: resolve(options.repo ?? '.') }
}

const listing = list => (list.length ? [HEADER, ...list.map(e => `- ${e}`)] : [`${HEADER} none`])

// The CLI shared by the module and `pandastack approve`: exit 0, 1 (usage) or 2 (refusal).
export function approvalMain(argv) {
  try {
    const a = parseArgs(argv)
    let lines
    if (a.command === 'request') {
      const r = requestApproval({ repo: a.repo, planPath: a.plan })
      const self = realpathSync(fileURLToPath(import.meta.url))
      lines = [`Plan ${r.shortId} stored (${r.sha256})`, ...listing(r.protectedChanges), r.approved ? `Plan ${r.shortId} is already approved (${r.sha256})`
        : `Ask the owner to run: ! node ${shellQuote(self)} approve ${r.shortId} --repo ${shellQuote(a.repo)}`]
    } else {
      const r = approvePlan({ repo: a.repo, id: a.id })
      lines = [r.alreadyApproved ? `Plan ${r.shortId} was already approved at ${r.approvedAt} (${r.sha256})` : `Approved plan ${r.shortId} (${r.sha256})`, ...listing(r.protectedChanges)]
    }
    process.stdout.write(`${lines.join('\n')}\n`)
    return 0
  } catch (e) {
    process.stderr.write(`plan-approval: ${String(e?.message || e).replace(/\s*\n\s*/g, ' ')}\n`)
    return e?.code === 'USAGE' ? 1 : 2
  }
}

// Direct run, also through a symlinked skill dir; an argv[1] that is not a file (node -e) is not one.
const isMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (process.argv[1] && isMain()) process.exitCode = approvalMain(process.argv.slice(2))
