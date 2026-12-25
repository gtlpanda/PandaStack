// plan-approval.mjs - owner approval records for plans (merge-policy P3, inert: nothing reads them yet).
// An agent stores a plan's exact bytes under <git common dir>/pandastack/plans/<sha256>.plan; the owner
// approves it from a terminal (`! pandastack approve <id>`), which writes <sha256>.approved. Editing a plan
// changes its sha256, which has no approval. This stops confused agents, not one that writes the file itself.
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, linkSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { safeGit } from './git-env.mjs'
import { pathProblem } from './repo-path.mjs' // the one path rule, shared with repo-policy.mjs

const MAX_BYTES = 1024 * 1024
const HEADER = 'Protected changes:'
const SHA = /^[0-9a-f]{64}$/
const UTF8 = new TextDecoder('utf-8', { fatal: true })
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }) }
const shellQuote = s => `'${s.replace(/'/g, "'\\''")}'`

// Text plans list entries as '- path' bullets after a line that is exactly 'Protected changes:'. The entry is
// everything after '- ', untrimmed (one pair of backticks around it is markup), so pathProblem judges what is shown.
function textEntries(text) {
  const lines = text.split('\n').map(l => l.replace(/\r$/, ''))
  const at = lines.flatMap((l, i) => (l === HEADER ? [i] : []))
  if (at.length > 1) return { reason: `the "${HEADER}" line appears more than once` }
  const out = []
  for (const line of at.length ? lines.slice(at[0] + 1) : []) {
    if (!line.startsWith('- ')) break
    const e = line.slice(2)
    out.push(e.length >= 2 && e.startsWith('`') && e.endsWith('`') ? e.slice(1, -1) : e)
  }
  return { entries: out }
}

// The first key repeated within one JSON object, decoded, else null. text is valid JSON. One pass that knows
// strings and nesting, so a string VALUE that spells a key is never counted as one.
function duplicateKey(text) {
  const open = [] // per open container: a Set of its keys, or null for an array
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      let k = j + 1
      while (' \t\r\n'.includes(text[k])) k++
      const keys = open.at(-1)
      if (keys && text[k] === ':') { const key = JSON.parse(text.slice(i, j + 1)); if (keys.has(key)) return key; keys.add(key) }
      i = j
    } else if (c === '{') open.push(new Set())
    else if (c === '[') open.push(null)
    else if (c === '}' || c === ']') open.pop()
  }
  return null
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
    const dup = duplicateKey(text)
    if (dup !== null) return { ok: false, reason: `the key ${JSON.stringify(dup)} appears more than once in one object` }
    entries = Object.hasOwn(json, 'protectedChanges') ? json.protectedChanges : []
    if (!Array.isArray(entries) || !entries.every(e => typeof e === 'string')) return { ok: false, reason: 'protectedChanges must be an array of strings' }
  } else {
    const listed = textEntries(text)
    if (listed.reason) return { ok: false, reason: listed.reason }
    entries = listed.entries
  }
  for (const e of entries) { const why = pathProblem(e); if (why) return { ok: false, reason: `protected change ${JSON.stringify(e)} ${why}` } }
  return { ok: true, kind, protectedChanges: entries }
}

export function ownerRecordDirectory(repo, namespace) {
  // A relative path would be read against the current directory (`git -C ''` reads whatever repo holds it).
  if (typeof repo !== 'string' || !isAbsolute(repo)) refuse('NOT_A_REPO', 'an absolute repo path is required')
  const r = safeGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const common = r.stdout.endsWith('\n') ? r.stdout.slice(0, -1) : r.stdout // only git's terminator: a name may end in a space
  if (!r.ok || !isAbsolute(common)) refuse('NOT_A_REPO', `${repo} is not a git repository${r.error ? ` (${r.error})` : ''}`)
  return join(common, 'pandastack', namespace)
}
const storeDir = repo => ownerRecordDirectory(repo, 'plans')

// Writes bytes to a private temp file beside the target, publishes it with place(tmp), then removes the temp.
// Returns { result, warning }: once published, a failed removal is a warning, never a failure.
function viaTemp(dir, bytes, place) {
  const tmp = join(dir, `.tmp-${process.pid}-${randomUUID()}`)
  let result
  try { writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' }); result = place(tmp) } catch (e) {
    try { rmSync(tmp, { force: true }) } catch { /* the first error is the one to report */ }
    throw e
  }
  try { rmSync(tmp, { force: true }) } catch (e) { return { result, warning: `could not remove ${tmp}: ${String(e?.message || e)}` } }
  return { result, warning: null }
}
const withWarning = (out, warning) => (warning ? { ...out, warning } : out)

export function publishOwnerRecord(dir, file, record) {
  return viaTemp(dir, JSON.stringify(record), tmp => {
    try { linkSync(tmp, join(dir, file)); return true } catch (e) { if (e.code === 'EEXIST') return false; throw e }
  })
}

// The one file reader: a regular file, opened once without blocking (a FIFO or device never hangs it), of
// which at most max + 1 bytes are read, so an over-limit file is seen as such. Anything else refuses with code.
function readCapped(path, max, code, what) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    if (!fstatSync(fd).isFile()) refuse(code, `${what} must be a regular file`)
    const buf = Buffer.alloc(max + 1)
    let n = 0, got
    while (n < buf.length && (got = readSync(fd, buf, n, buf.length - n, null)) > 0) n += got
    return buf.subarray(0, n)
  } finally { closeSync(fd) }
}
const readStoredPlan = file => readCapped(file, MAX_BYTES, 'CORRUPT', `stored plan ${file}`) // over MAX_BYTES: parsePlan refuses it
// The stored bytes, or null when there is no such file.
const storedOrNull = file => { try { return readStoredPlan(file) } catch (e) { if (e.code === 'ENOENT') return null; throw e } }

// The approval record of sha in dir, if it is sound: { sha256, approvedAt } or null.
function recordOf(dir, sha) {
  try {
    const rec = JSON.parse(readCapped(join(dir, `${sha}.approved`), 4096, 'CORRUPT', 'an approval record').toString('utf8'))
    return isObject(rec) && rec.sha256 === sha && typeof rec.approvedAt === 'string' ? rec : null
  } catch { return null }
}

export function requestApproval({ repo, planPath }) {
  const bytes = readCapped(planPath, MAX_BYTES, 'INVALID', 'invalid plan: the plan')
  const parsed = parsePlan(bytes)
  if (!parsed.ok) refuse('INVALID', `invalid plan: ${parsed.reason}`)
  const dir = storeDir(repo), sha = sha256(bytes), file = join(dir, `${sha}.plan`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stored = storedOrNull(file)
  const { warning } = stored === null || !stored.equals(bytes) ? viaTemp(dir, bytes, tmp => renameSync(tmp, file)) : {}
  return withWarning({ sha256: sha, shortId: sha.slice(0, 6), kind: parsed.kind, protectedChanges: parsed.protectedChanges, approved: recordOf(dir, sha) !== null }, warning)
}

export function approvePlan({ repo, id, now = new Date() }) {
  if (typeof id !== 'string' || !/^[0-9a-f]{6,64}$/i.test(id)) refuse('USAGE', 'the plan id must be 6 to 64 hex characters')
  const dir = storeDir(repo), prefix = id.toLowerCase()
  const names = existsSync(dir) ? readdirSync(dir) : []
  const candidates = names.filter(n => /^[0-9a-f]{64}\.plan$/.test(n)).map(n => n.slice(0, 64)).filter(s => s.startsWith(prefix)).sort()
  if (!candidates.length) refuse('NOT_FOUND', `no stored plan matches ${prefix}`)
  if (candidates.length > 1) throw Object.assign(new Error(`${prefix} matches ${candidates.length} plans, type a longer id: ${candidates.join(', ')}`), { code: 'AMBIGUOUS', candidates })
  const [sha] = candidates, bytes = readStoredPlan(join(dir, `${sha}.plan`))
  if (sha256(bytes) !== sha) refuse('CORRUPT', `stored plan ${sha} was changed after it was requested`)
  const parsed = parsePlan(bytes)
  if (!parsed.ok) refuse('INVALID', `stored plan ${sha} is invalid: ${parsed.reason}`)
  const result = alreadyApproved => ({ sha256: sha, shortId: sha.slice(0, 6), protectedChanges: parsed.protectedChanges, alreadyApproved })
  const approvedAt = now.toISOString()
  const { result: created, warning } = publishOwnerRecord(dir, `${sha}.approved`, { sha256: sha, approvedAt })
  if (created) return withWarning({ ...result(false), approvedAt }, warning)
  const rec = recordOf(dir, sha)
  if (!rec) refuse('CORRUPT', `the approval record of ${sha} is unreadable`)
  return withWarning({ ...result(true), approvedAt: rec.approvedAt }, warning)
}

// { ok: true, sha256, protectedChanges, approvedAt } only for an approved, unedited plan. Never throws.
export function readApprovedPlan(repo, sha) {
  try {
    if (typeof sha !== 'string' || !SHA.test(sha)) return { ok: false, reason: 'not a lowercase sha256' }
    const dir = storeDir(repo), file = join(dir, `${sha}.plan`)
    if (!existsSync(file)) return { ok: false, reason: `no stored plan ${sha}` }
    const bytes = readStoredPlan(file)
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
  return { command, ...options, repo: options.repo ?? '.' }
}

const listing = list => (list.length ? [HEADER, ...list.map(e => `- ${e}`)] : [`${HEADER} none`])

// The CLI shared by the module and `pandastack approve`: exit 0, 1 (usage) or 2 (refusal).
export function approvalMain(argv) {
  try {
    const a = parseArgs(argv)
    // Resolved once, physically: '..' after a symlink means what the filesystem says. realpathSync.native, since
    // the JS realpathSync normalizes '..' as text before it follows links.
    try { a.repo = realpathSync.native(a.repo) } catch (e) { refuse('NOT_A_REPO', `${a.repo} is not a directory: ${e.code || e.message}`) }
    let lines, warning
    if (a.command === 'request') {
      const r = requestApproval({ repo: a.repo, planPath: a.plan }); warning = r.warning
      const self = realpathSync(fileURLToPath(import.meta.url))
      lines = [`Plan ${r.shortId} stored (${r.sha256})`, ...listing(r.protectedChanges), r.approved ? `Plan ${r.shortId} is already approved (${r.sha256})`
        : `Ask the owner to run: ! node ${shellQuote(self)} approve ${r.sha256} --repo ${shellQuote(a.repo)}`] // the full id stays unique
    } else {
      const r = approvePlan({ repo: a.repo, id: a.id }); warning = r.warning
      lines = [r.alreadyApproved ? `Plan ${r.shortId} was already approved at ${r.approvedAt} (${r.sha256})` : `Approved plan ${r.shortId} (${r.sha256})`, ...listing(r.protectedChanges)]
    }
    process.stdout.write(`${lines.join('\n')}\n`)
    if (warning) process.stderr.write(`plan-approval: warning: ${warning}\n`)
    return 0
  } catch (e) {
    process.stderr.write(`plan-approval: ${String(e?.message || e).replace(/\s*\n\s*/g, ' ')}\n`)
    return e?.code === 'USAGE' ? 1 : 2
  }
}

// Direct run only, also through a symlinked skill dir: import.meta.main (Node 24.2+) is never true for an
// import, whatever argv holds. Older Node falls back to comparing real paths, which `node -e` can fool.
const legacyMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (import.meta.main ?? (process.argv[1] && legacyMain())) process.exitCode = approvalMain(process.argv.slice(2))
