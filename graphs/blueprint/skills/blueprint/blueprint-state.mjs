// blueprint-state.mjs — the /blueprint saved state as a library
// (spec/contracts/codex-parity-cp-04a.md). It owns the state directory inside
// .git, its five files plus meta.json, secret redaction, the design and backlog
// args, and freshness. Synchronous; it imports only node built-ins. It never
// runs a graph, applies a decision or touches git history.
import {
  chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  renameSync, statSync, unlinkSync, writeSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { basename, isAbsolute, join } from 'node:path'

export const STATE_DIR_NAME = 'harness-blueprint'
export const FILES = Object.freeze({
  request: 'request.json',
  run1: 'run1.json',
  state: 'state.json',
  run2: 'run2.json',
  run3: 'run3.json',
  meta: 'meta.json',
})
const CODES = ['INVALID_INPUT', 'NOT_A_REPO', 'NO_REQUEST', 'DOC_INVALID', 'DOC_MISSING', 'STATE_EXISTS', 'NO_STATE_DIR',
  'MISSING', 'MALFORMED', 'NOT_DESIGN_READY', 'INVALID_ARGS', 'IO_ERROR']
export const BLUEPRINT_STATE_CODES = Object.freeze(Object.fromEntries(CODES.map(c => [c, c])))

const MAX_ARGS_BYTES = 1048576
const RUN_FILES = { 1: FILES.run1, 2: FILES.run2, 3: FILES.run3 }
const RUN_STATUSES = {
  1: ['needs-human', 'escalate'],
  2: ['design-ready', 'needs-human', 'escalate'],
  3: ['backlog-ready', 'needs-human', 'escalate'],
}
const SHA = /^[0-9a-f]{64}$/

// ---------- errors: a fixed message, a fixed code, at most a fixed file name ----------
class BlueprintStateError extends Error {
  constructor(code, file) {
    super(`Blueprint state: ${code}.`)
    this.code = code
    if (file !== undefined) this.file = file
  }
}
const fail = (code, file) => { throw new BlueprintStateError(code, file) }
const ours = (error, file) => (error instanceof BlueprintStateError ? error : new BlueprintStateError('IO_ERROR', file))

// ---------- small checks ----------
const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
const nonEmpty = v => typeof v === 'string' && v.trim() !== ''
const absolute = v => typeof v === 'string' && v !== '' && !v.includes('\0') && isAbsolute(v)
const exactKeys = (o, keys) => {
  const own = Object.keys(o)
  return own.length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(o, k))
}
const unique = list => new Set(list).size === list.length

function stateDirInput(dir) {
  if (!absolute(dir) || basename(dir) !== STATE_DIR_NAME) fail('INVALID_INPUT')
  return dir
}

// ---------- redaction ----------
// Each shape, in order. A private key block runs to its END line, or to the
// end of the text when the block is cut off.
const LABELS = {
  privateKey: '<redacted: private key>',
  apiKey: '<redacted: API key>',
  github: '<redacted: GitHub token>',
  aws: '<redacted: AWS access key>',
  slack: '<redacted: Slack token>',
  google: '<redacted: Google API key>',
  jwt: '<redacted: JSON web token>',
  urlPassword: '<redacted: URL password>',
  value: '<redacted: secret value>',
}
const hasDigit = s => /[0-9]/.test(s)
const SHAPES = [
  [/-----BEGIN[ A-Z0-9]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END[ A-Z0-9]*PRIVATE KEY(?: BLOCK)?-----|$)/g, () => LABELS.privateKey],
  [/(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/g, () => LABELS.apiKey],
  [/(?<![A-Za-z0-9])(?:sk|rk)_[A-Za-z0-9_]{16,}/g, m => (hasDigit(m.slice(3)) ? LABELS.apiKey : m)],
  [/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/g, m => (hasDigit(m.slice(3)) ? LABELS.apiKey : m)],
  [/(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{30,}/g, () => LABELS.github],
  [/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{22,}/g, () => LABELS.github],
  [/(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16,}/g, () => LABELS.aws],
  [/(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/g, () => LABELS.slack],
  [/(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}/g, () => LABELS.google],
  [/(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?/g, () => LABELS.jwt],
  [/(?<=:\/\/[^/:@\s]+:)[^@/\s]{8,}(?=@)/g, () => LABELS.urlPassword],
]
// A long random string after `=` or `:` (optional spaces and one opening quote).
const ASSIGNED = /([=:][ \t]*["']?)([A-Za-z0-9_+/-]{20,}={0,2})(?![A-Za-z0-9_+/=-])/g
function randomLooking(token) {
  const body = token.replace(/=+$/, '')
  if (body.length >= 24 && /[A-Z]/.test(body) && /[a-z]/.test(body) && /[0-9]/.test(body)) return true
  return /^[0-9a-fA-F]+$/.test(body) && body.length >= 32 && body.length !== 40 && body.length !== 64
}

export function redactSecrets(value) {
  if (typeof value !== 'string') return value
  let text = value
  for (const [pattern, label] of SHAPES) text = text.replace(pattern, m => label(m))
  return text.replace(ASSIGNED, (m, lead, token) => (randomLooking(token) ? lead + LABELS.value : m))
}

// A deep copy of a JSON value with every string (keys too) redacted. Anything
// that is not a JSON value, a cycle, or two keys that redact to one is refused.
export function redactJSON(value) {
  const seen = new Set()
  const walk = v => {
    if (v === null || typeof v === 'boolean') return v
    if (typeof v === 'number') { if (!Number.isFinite(v)) fail('INVALID_INPUT'); return v }
    if (typeof v === 'string') return redactSecrets(v)
    if (typeof v !== 'object' || seen.has(v)) fail('INVALID_INPUT')
    if (Array.isArray(v)) {
      seen.add(v)
      const out = []
      for (let i = 0; i < v.length; i++) out.push(walk(v[i]))
      seen.delete(v)
      return out
    }
    if (!isPlain(v)) fail('INVALID_INPUT')
    seen.add(v)
    const entries = Object.keys(v).map(k => [redactSecrets(k), walk(v[k])])
    seen.delete(v)
    if (!unique(entries.map(([k]) => k))) fail('INVALID_INPUT')
    return Object.fromEntries(entries)
  }
  // A nesting too deep for the stack (RangeError) is refused like any other bad input.
  try { return walk(value) } catch (error) {
    throw error instanceof BlueprintStateError ? error : new BlueprintStateError('INVALID_INPUT')
  }
}

// ---------- state directory ----------
export function resolveStateDir(cwd) {
  if (!absolute(cwd)) fail('INVALID_INPUT')
  let result
  try {
    result = spawnSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-path', STATE_DIR_NAME],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 })
  } catch { fail('NOT_A_REPO') }
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') fail('NOT_A_REPO')
  const out = result.stdout.endsWith('\n') ? result.stdout.slice(0, -1) : result.stdout
  if (!absolute(out) || out.includes('\n') || basename(out) !== STATE_DIR_NAME) fail('NOT_A_REPO')
  return out
}

// ---------- low-level file access ----------
function lstatOrNull(path) {
  try { return lstatSync(path) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

// The bytes of a regular file (no symlink followed, a FIFO never blocks), or
// null when it is absent.
function readBytes(path, max = Infinity) {
  const st = lstatOrNull(path)
  if (st === null) return null
  if (!st.isFile()) return undefined
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const fst = fstatSync(fd)
    if (!fst.isFile() || fst.size > max) return undefined
    const chunks = []
    let total = 0
    const chunk = Buffer.alloc(65536)
    for (let n; (n = readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
      total += n
      if (total > max) return undefined
      chunks.push(Buffer.from(chunk.subarray(0, n)))
    }
    return Buffer.concat(chunks, total)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

const decodeJSON = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))

// A state file, parsed and checked. Absent: MISSING; anything wrong with it: MALFORMED.
function readChecked(dir, file, check) {
  stateDirInput(dir)
  let bytes
  try { bytes = readBytes(join(dir, file)) } catch { fail('IO_ERROR', file) }
  if (bytes === null) fail('MISSING', file)
  if (bytes === undefined) fail('MALFORMED', file)
  let value
  try { value = decodeJSON(bytes) } catch { fail('MALFORMED', file) }
  if (!check(value)) fail('MALFORMED', file)
  return value
}

function syncDir(dir) {
  const fd = openSync(dir, constants.O_RDONLY)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

// Unique 0600 temp file (exclusive, no symlink follow), fsync, rename, fsync the directory.
function writeAtomic(dir, file, value) {
  const final = join(dir, file)
  const temp = `${final}.tmp-${randomBytes(16).toString('hex')}`
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
  let fd, created = false, renamed = false
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    created = true
    chmodSync(temp, 0o600)
    for (let off = 0; off < bytes.length;) off += writeSync(fd, bytes, off, bytes.length - off)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, final)
    renamed = true
    syncDir(dir)
  } catch {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* already failing */ } }
    if (created && !renamed) { try { unlinkSync(temp) } catch { /* already failing */ } }
    fail('IO_ERROR', file)
  }
}

// Writers other than initState need the directory to exist as a real directory.
function existingDir(dir) {
  stateDirInput(dir)
  let st
  try { st = lstatOrNull(dir) } catch { fail('IO_ERROR') }
  if (st === null || !st.isDirectory()) fail('NO_STATE_DIR')
  try { chmodSync(dir, 0o700) } catch { fail('IO_ERROR') }
}

// ---------- validators ----------
const docsOk = docs => Array.isArray(docs) && docs.every(absolute)
const requestOk = (request, docs) => (request === null || nonEmpty(request)) && docsOk(docs) &&
  (request !== null || docs.length > 0)

function validRequestFile(v) {
  return isPlain(v) && exactKeys(v, ['request', 'docs']) && requestOk(v.request, v.docs)
}

function validDecision(d) {
  return isPlain(d) && exactKeys(d, ['id', 'question', 'answer', 'resolves', 'note']) && nonEmpty(d.id) &&
    typeof d.question === 'string' && nonEmpty(d.answer) && Array.isArray(d.resolves) &&
    d.resolves.every(r => typeof r === 'string') && (d.note === null || typeof d.note === 'string')
}
const validPreflight = p => isPlain(p) && exactKeys(p, ['what', 'why', 'needed_by', 'have']) &&
  typeof p.what === 'string' && typeof p.why === 'string' && typeof p.needed_by === 'string' && typeof p.have === 'boolean'

export function validateState(v) {
  if (!isPlain(v) || !exactKeys(v, ['request', 'docs', 'brief', 'decisions', 'assumptions', 'preflight', 'gateRounds'])) return false
  if (!requestOk(v.request, v.docs)) return false
  const b = v.brief
  if (!isPlain(b) || !['app', 'feature'].includes(b.mode) || !Array.isArray(b.requirements) || b.requirements.length === 0) return false
  if (!b.requirements.every(r => isPlain(r) && typeof r.id === 'string' && /^R[0-9]+$/.test(r.id))) return false
  if (!unique(b.requirements.map(r => r.id))) return false
  if (!Array.isArray(v.decisions) || !v.decisions.every(validDecision)) return false
  if (!Array.isArray(v.assumptions) || !v.assumptions.every(a => isPlain(a) && nonEmpty(a.id))) return false
  const ids = [...v.decisions.map(d => d.id), ...v.assumptions.map(a => a.id)]
  if (!unique(ids)) return false
  if (!Array.isArray(v.preflight) || !v.preflight.every(validPreflight)) return false
  return Number.isInteger(v.gateRounds) && v.gateRounds >= 0 && v.gateRounds <= 2
}

function runNumber(n) {
  if (n !== 1 && n !== 2 && n !== 3) fail('INVALID_INPUT')
  return n
}

export function validateRun(n, v) {
  runNumber(n)
  if (!isPlain(v) || !RUN_STATUSES[n].includes(v.status)) return false
  if (n === 2 && v.status === 'design-ready') {
    const d = v.design
    if (!isPlain(d)) return false
    if (d.knowledge !== undefined && !(Array.isArray(d.knowledge) && d.knowledge.every(k => isPlain(k) && nonEmpty(k.id)))) return false
  }
  if (n === 3 && v.status === 'backlog-ready' && !isPlain(v.backlog)) return false
  return true
}

function validMeta(v) {
  if (!isPlain(v) || !exactKeys(v, ['version', 'basis']) || v.version !== 1 || !isPlain(v.basis)) return false
  const shapes = { [FILES.run2]: [FILES.state], [FILES.run3]: [FILES.state, FILES.run2] }
  return Object.keys(v.basis).every(k => Object.prototype.hasOwnProperty.call(shapes, k) && isPlain(v.basis[k]) &&
    exactKeys(v.basis[k], shapes[k]) && shapes[k].every(f => typeof v.basis[k][f] === 'string' && SHA.test(v.basis[k][f])))
}

// ---------- init ----------
const INIT_KEYS = ['request', 'docs', 'restart']
export function initState(dir, options) {
  stateDirInput(dir)
  if (!isPlain(options) || !Object.keys(options).every(k => INIT_KEYS.includes(k))) fail('INVALID_INPUT')
  const { request = null, docs = [], restart = false } = options
  if (request !== null && typeof request !== 'string') fail('INVALID_INPUT')
  if (!Array.isArray(docs) || typeof restart !== 'boolean') fail('INVALID_INPUT')
  for (const doc of docs) if (!absolute(doc)) fail('DOC_INVALID')
  for (const doc of docs) {
    let st
    try { st = statSync(doc) } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') fail('DOC_MISSING')
      fail('IO_ERROR')
    }
    if (!st.isFile()) fail('DOC_INVALID')
  }
  const text = request === null || request.trim() === '' ? null : redactSecrets(request.trim())
  if (text === null && docs.length === 0) fail('NO_REQUEST')
  let st
  try { st = lstatOrNull(join(dir, FILES.state)) } catch { fail('IO_ERROR', FILES.state) }
  if (st !== null && !restart) fail('STATE_EXISTS')
  let dirStat
  try { dirStat = lstatOrNull(dir) } catch { fail('IO_ERROR') }
  if (dirStat !== null && !dirStat.isDirectory()) fail('NO_STATE_DIR')
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
  } catch { fail('IO_ERROR') }
  for (const file of Object.values(FILES)) {
    try { unlinkSync(join(dir, file)) } catch (error) { if (error.code !== 'ENOENT') fail('IO_ERROR', file) }
  }
  const stored = { request: text, docs: [...docs] }
  writeAtomic(dir, FILES.request, stored)
  return stored
}

// ---------- readers and writers ----------
export const readRequest = dir => readChecked(dir, FILES.request, validRequestFile)
export const readState = dir => readChecked(dir, FILES.state, validateState)
export function readRun(dir, n) {
  runNumber(n)
  return readChecked(dir, RUN_FILES[n], v => validateRun(n, v))
}

export function writeState(dir, state) {
  existingDir(dir)
  const stored = redactJSON(state)
  if (!validateState(stored)) fail('INVALID_INPUT')
  writeAtomic(dir, FILES.state, stored)
  return stored
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
function hashOf(dir, file) {
  let bytes
  try { bytes = readBytes(join(dir, file)) } catch { fail('IO_ERROR', file) }
  if (bytes === null) fail('MISSING', file)
  if (bytes === undefined) fail('MALFORMED', file)
  return sha256(bytes)
}
function metaOrEmpty(dir) {
  try {
    const bytes = readBytes(join(dir, FILES.meta))
    if (bytes) { const v = decodeJSON(bytes); if (validMeta(v)) return v }
  } catch { /* an unreadable or malformed meta.json is replaced */ }
  return { version: 1, basis: {} }
}

export function writeRun(dir, n, ledger) {
  runNumber(n)
  existingDir(dir)
  const stored = redactJSON(ledger)
  if (!validateRun(n, stored)) fail('INVALID_INPUT')
  const inputs = n === 2 ? [FILES.state] : n === 3 ? [FILES.state, FILES.run2] : []
  const basis = Object.fromEntries(inputs.map(f => [f, hashOf(dir, f)]))
  writeAtomic(dir, RUN_FILES[n], stored)
  if (inputs.length) {
    const meta = metaOrEmpty(dir)
    meta.basis = { ...meta.basis, [RUN_FILES[n]]: basis }
    writeAtomic(dir, FILES.meta, meta)
  }
  return stored
}

// ---------- args for the workflow (SKILL.md sections 4.1 and 5.1) ----------
const coreArgs = s => ({
  mode: s.brief.mode,
  requirements: s.brief.requirements.map(r => r.id),
  decisions: s.decisions.map(d => ({ id: d.id, answer: d.answer })),
  assumptions: s.assumptions.map(a => a.id),
})
export const designArgs = dir => coreArgs(readState(dir))
export function backlogArgs(dir) {
  const s = readState(dir)
  const r = readRun(dir, 2)
  if (r.status !== 'design-ready') fail('NOT_DESIGN_READY')
  return { ...coreArgs(s), knowledge: (r.design.knowledge || []).map(k => k.id) }
}

// ---------- freshness: content hashes against meta.json, never mtimes ----------
export function freshness(dir) {
  stateDirInput(dir)
  const look = file => {
    try {
      const bytes = readBytes(join(dir, file))
      return bytes === null ? { present: false } : { present: true, sha: bytes === undefined ? null : sha256(bytes) }
    } catch { return { present: true, sha: null } }
  }
  const state = look(FILES.state), run2 = look(FILES.run2), run3 = look(FILES.run3)
  const basis = metaOrEmpty(dir).basis
  const matches = (b, current) => b !== undefined && current.sha !== null && b === current.sha
  let design = 'missing'
  if (run2.present) {
    const b = basis[FILES.run2]
    design = b && state.present && matches(b[FILES.state], state) ? 'fresh' : 'stale'
  }
  let backlog = 'missing'
  if (run3.present) {
    const b = basis[FILES.run3]
    backlog = design === 'fresh' && b && matches(b[FILES.state], state) && matches(b[FILES.run2], run2) ? 'fresh' : 'stale'
  }
  return { design, backlog }
}

// ---------- the later CLIs' args file ----------
export function readArgsFile(path, allowedKeys) {
  if (!Array.isArray(allowedKeys) || !allowedKeys.every(nonEmpty) || !unique(allowedKeys)) fail('INVALID_INPUT')
  if (!absolute(path)) fail('INVALID_ARGS')
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > MAX_ARGS_BYTES) fail('INVALID_ARGS')
    const buffer = Buffer.alloc(MAX_ARGS_BYTES + 1)
    let length = 0
    for (let n; length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, null)) > 0;) length += n
    if (length > MAX_ARGS_BYTES) fail('INVALID_ARGS')
    const value = decodeJSON(buffer.subarray(0, length))
    if (!isPlain(value) || !Object.keys(value).every(k => allowedKeys.includes(k))) fail('INVALID_ARGS')
    return value
  } catch {
    fail('INVALID_ARGS')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
