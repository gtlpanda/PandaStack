#!/usr/bin/env node
// qa-loop.mjs — one native QA loop iteration: loop.md step 3 ("Repair graph") as code
// (spec/contracts/codex-parity-cp-05d.md). It reads the CP-05c ledger, runs the
// harness-repair graph through the CP-02e host CLI on Codex leaves, records the
// result and, on `done`, runs the two checks step 3.4 puts on the session: verify,
// then the touched check. A failed check downgrades the run to `escalate`.
//
//   node graphs/qa/tool/qa-loop.mjs --args-file <absolute path>
//
// Decision W2-8: it never commits, pushes or merges. Its only git subcommands are
// rev-parse and status. It installs no signal handler and never calls process.exit.
// Steps 1, 2 and 4 to 7 of loop.md stay with the session that calls it.
// Wiring proof on the fake codex only: not runtime certification.
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readSync, realpathSync, renameSync, unlinkSync, writeSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TextDecoder } from 'node:util'
import {
  readLedger, writeLedger, applyResult, workflowArgs, emptyLedger, LEDGER_GIT_PATH, LEDGER_FILE_NAME,
} from './qa-ledger.mjs'

// ---------------------------------------------------------------- constants

const SELF = fileURLToPath(import.meta.url)
// The tree this file lives in: graph-host.mjs and graph-reconcile.mjs always come from here.
const CODE_ROOT = realpathSync(resolve(dirname(SELF), '..', '..', '..'))
const HOST_PATH = join(CODE_ROOT, 'core/skills/native-runtime/graph-host.mjs')
const RECONCILE_PATH = join(CODE_ROOT, 'core/skills/native-runtime/graph-reconcile.mjs')
const VERIFY_REL = 'core/skills/verify/verify.sh'

const WORKFLOW_ID = 'harness-repair'
const OFFERING_ID = 'dev'
const INFLIGHT_NAME = 'native-inflight.json'
const LOCK_NAME = 'native-loop.lock'
const LOCK_BREAK_NAME = 'native-loop.lock.break'
const RUNS_DIR_NAME = 'native-runs'
const RESULT_NAME = 'result.json'

const MAX_ARGS_BYTES = 1048576
const MAX_INFLIGHT_BYTES = 4096
const MAX_RESULT_BYTES = 16777216
const MAX_PATH_BYTES = 4096
const MAX_VERIFY_STDOUT = 64 * 1024 * 1024
// git status names every changed path; the same bound as verify keeps a huge tree bounded.
const MAX_GIT_STDOUT = 64 * 1024 * 1024
// The host prints one short line; anything bigger is not the host's output.
const MAX_HOST_OUTPUT = 1048576
const MIN_TIMEOUT_MS = 1001
const MAX_TIMEOUT_MS = 86400000
const VERIFY_TAIL_LINES = 20

const ARGS_KEYS = ['schemaVersion', 'repo', 'installationRoot', 'codexBin', 'env', 'timeoutMs']
// The optional keys that go to workflowArgs, and `fresh`, which only this CLI reads (D134).
const WORKFLOW_OPTIONAL_KEYS = ['base', 'maxFixRounds']
const OPTIONAL_ARGS_KEYS = [...WORKFLOW_OPTIONAL_KEYS, 'fresh']
const INFLIGHT_KEYS = ['schemaVersion', 'invocationId', 'runDir']
// graph-reconcile list's report, read with `fresh` (D134) and after a host exit CHECKPOINT_UNCERTAIN.
const MAX_RECONCILE_BYTES = 16 * 1024 * 1024
const LOCK_KEYS = ['schemaVersion', 'pid', 'token']
const LOCK_ATTEMPTS = 3
const RESULT_KEYS = ['schemaVersion', 'workflowId', 'offeringId', 'invocationId', 'status', 'result']
const GRAPH_STATUSES = ['done', 'escalate']

const INVOCATION_ID = /^qa-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/
const LOCK_TOKEN = /^[0-9a-f]{16}$/
const CONTROL = /[\x00-\x1f\x7f-\x9f]/
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/

// Never follow a symlink; never block on a FIFO that slipped past lstat.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
// Exclusive create, never through a symlink.
const TEMP_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW

// ---------------------------------------------------------------- outcomes

// A refusal carries only its exit code and fixed error code: never a path or a value.
class LoopError extends Error {
  constructor(exitCode, code) {
    super(`qa-loop: ${code}.`)
    this.exitCode = exitCode
    this.code = code
  }
}
const fail = (exitCode, code) => { throw new LoopError(exitCode, code) }
const invalidInput = () => fail(1, 'INVALID_LOOP_INPUT')
const check = ok => { if (!ok) invalidInput() }

// ---------------------------------------------------------------- small helpers

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

// Exactly `required`, plus any of `optional`, and nothing else.
function hasExactKeys(object, required, optional = []) {
  const keys = Object.keys(object)
  return keys.every(key => required.includes(key) || optional.includes(key)) && required.every(key => keys.includes(key))
}

// CP-02e's path rule.
const isAbsolutePath = value => typeof value === 'string' && value.length > 0 &&
  Buffer.byteLength(value, 'utf8') <= MAX_PATH_BYTES && !CONTROL.test(value) && isAbsolute(value)

const isStringArray = value => Array.isArray(value) && value.every(item => typeof item === 'string')

// Fatal UTF-8 and one JSON value; undefined when either fails.
function parseJsonBytes(bytes) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return undefined
  }
}

// Reads at most `limit` bytes of an open regular file. Returns null when the file is
// not regular or is larger than `limit`. Read errors throw to the caller.
function readBounded(fd, limit) {
  const stat = fstatSync(fd)
  if (!stat.isFile() || stat.size > limit) return null
  const buffer = Buffer.alloc(limit + 1)
  let length = 0
  for (let n; length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, null)) > 0;) length += n
  return length > limit ? null : buffer.subarray(0, length)
}

// lstat that answers undefined for a missing path. Other errors throw.
function lstatOrUndefined(path) {
  return lstatSync(path, { throwIfNoEntry: false })
}

// mkdir at 0700 whatever the umask; an existing directory keeps its mode. The path must
// end up a real directory (a symlink is refused, never followed). IO_ERROR otherwise.
function ensurePrivateDirectory(path) {
  try {
    let created = true
    try { mkdirSync(path, { mode: 0o700 }) } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      created = false
    }
    if (created) chmodSync(path, 0o700)
    if (!lstatSync(path).isDirectory()) fail(3, 'IO_ERROR')
  } catch (error) {
    if (error instanceof LoopError) throw error
    fail(3, 'IO_ERROR')
  }
}

// A unique temp name next to `final`.
const tempPathFor = final => join(dirname(final), `.${final.slice(dirname(final).length + 1)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)

// Creates `temp` exclusively at 0600, writes `bytes`, fsyncs, closes. On failure the
// temp file is removed and the error is rethrown.
function writeTempFile(temp, bytes) {
  let fd
  let created = false
  try {
    fd = openSync(temp, TEMP_FLAGS, 0o600)
    created = true
    fchmodSync(fd, 0o600)
    for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* already failing */ } }
    if (created) { try { unlinkSync(temp) } catch { /* nothing more to undo */ } }
    throw error
  }
}

// Removes a file; a missing one is fine. Another failure is IO_ERROR.
function removeFile(path) {
  try { unlinkSync(path) } catch (error) {
    if (error?.code !== 'ENOENT') fail(3, 'IO_ERROR')
  }
}

// Publishes `bytes` at `final` atomically and exclusively: temp file, link, remove the
// temp. So the file is never visible empty or half written. Returns false when `final`
// already exists (EEXIST); any other failure is IO_ERROR.
function linkExclusive(final, bytes) {
  const temp = tempPathFor(final)
  try { writeTempFile(temp, bytes) } catch { fail(3, 'IO_ERROR') }
  let linkError = null
  try { linkSync(temp, final) } catch (error) { linkError = error }
  try { unlinkSync(temp) } catch { fail(3, 'IO_ERROR') }
  if (linkError?.code === 'EEXIST') return false
  if (linkError !== null) fail(3, 'IO_ERROR')
  return true
}

// A child process, never inheriting qa-loop's stdio. stdout is captured; stderr is
// captured only when asked, otherwise discarded.
function runChild(command, argv, { cwd, timeoutMs, maxBuffer, captureStderr = false }) {
  return spawnSync(command, argv, {
    cwd, env: process.env, stdio: ['ignore', 'pipe', captureStderr ? 'pipe' : 'ignore'],
    maxBuffer, killSignal: 'SIGKILL', ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
  })
}

const succeeded = r => r.error === undefined && r.signal === null && r.status === 0

// ---------------------------------------------------------------- step 1: input

// Exactly `--args-file <absolute path>`.
function argsFilePath(argv) {
  check(argv.length === 2 && argv[0] === '--args-file' && isAbsolutePath(argv[1]))
  return argv[1]
}

function readArgsFile(path) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const bytes = readBounded(fd, MAX_ARGS_BYTES)
    check(bytes !== null)
    const value = parseJsonBytes(bytes)
    check(isPlainObject(value))
    return value
  } catch {
    return invalidInput()
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* the read already settled the outcome */ } }
  }
}

// The checked input. `options` is what goes to workflowArgs besides `repo`: only the
// optional keys the file has.
function loopInput(file) {
  check(hasExactKeys(file, ARGS_KEYS, OPTIONAL_ARGS_KEYS))
  check(file.schemaVersion === 1)
  check(isAbsolutePath(file.repo) && isAbsolutePath(file.installationRoot) && isAbsolutePath(file.codexBin))
  check(isPlainObject(file.env) && Object.values(file.env).every(value => typeof value === 'string'))
  check(Number.isSafeInteger(file.timeoutMs) && file.timeoutMs >= MIN_TIMEOUT_MS && file.timeoutMs <= MAX_TIMEOUT_MS)
  check(!Object.hasOwn(file, 'fresh') || typeof file.fresh === 'boolean')
  const options = {}
  for (const key of WORKFLOW_OPTIONAL_KEYS) if (Object.hasOwn(file, key)) options[key] = file[key]
  // CP-05c decides base and maxFixRounds; its INVALID_ARGS is this CLI's bad input.
  try { workflowArgs(emptyLedger(), { repo: file.repo, ...options }) } catch { invalidInput() }
  return { repo: file.repo, installationRoot: file.installationRoot, codexBin: file.codexBin, env: file.env,
    timeoutMs: file.timeoutMs, options, fresh: file.fresh === true }
}

// ---------------------------------------------------------------- step 2: repository

// The trimmed stdout of one git rev-parse, which must be an absolute path. NOT_A_REPO otherwise.
function revParse(cwd, argv, timeoutMs) {
  const r = runChild('git', ['rev-parse', ...argv], { cwd, timeoutMs, maxBuffer: MAX_PATH_BYTES * 4 })
  const out = succeeded(r) ? r.stdout.toString('utf8').trim() : ''
  if (out === '' || !isAbsolute(out)) fail(2, 'NOT_A_REPO')
  return out
}

function locateRepository(input) {
  const toplevel = revParse(input.repo, ['--show-toplevel'], input.timeoutMs)
  const ledgerDir = revParse(toplevel, ['--path-format=absolute', '--git-path', LEDGER_GIT_PATH], input.timeoutMs)
  return { toplevel, ledgerDir }
}

// ---------------------------------------------------------------- step 3: ledger

// CP-05c's ledger codes pass through; any other thrown code is a filesystem failure.
function ledgerFailure(error) {
  const code = error?.code
  if (code === 'LEDGER_IO_ERROR' || code === 'INVALID_RESULT') fail(3, code)
  fail(3, 'IO_ERROR')
}

function loadLedger(ledgerFile) {
  try { return readLedger(ledgerFile) } catch (error) { return ledgerFailure(error) }
}

// ---------------------------------------------------------------- step 2a: loop lock
//
// One iteration at a time per repository (bughunt F1). A live owner is refused; a dead
// owner's lock is taken over, because qa-loop installs no signal handler and a killed
// iteration must not block the next one. The lock guards only this file's bookkeeping
// (ledger read to inflight removal); a held leaf stays held by the checkpoint store.

// The lock file's bytes, or undefined when there is none. Anything that is not a
// regular file of at most MAX_INFLIGHT_BYTES is IO_ERROR: an operator looks at it.
function readLockBytes(lockFile) {
  let stat
  try { stat = lstatOrUndefined(lockFile) } catch { fail(3, 'IO_ERROR') }
  if (stat === undefined) return undefined
  if (!stat.isFile()) fail(3, 'IO_ERROR')
  let fd, bytes
  try {
    fd = openSync(lockFile, READ_FLAGS)
    bytes = readBounded(fd, MAX_INFLIGHT_BYTES)
  } catch (error) {
    // Removed between the lstat and the open: there is no lock any more.
    if (error?.code === 'ENOENT') return undefined
    fail(3, 'IO_ERROR')
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* the read already settled the outcome */ } }
  }
  if (bytes === null) fail(3, 'IO_ERROR')
  return bytes
}

// The owner's pid when the lock's bytes are valid and that process is alive (kill 0
// succeeds, or EPERM: it exists but belongs to someone else); otherwise null (stale).
function liveLockOwner(bytes) {
  const value = parseJsonBytes(bytes)
  const valid = isPlainObject(value) && hasExactKeys(value, LOCK_KEYS) && value.schemaVersion === 1 &&
    Number.isSafeInteger(value.pid) && value.pid > 0 && typeof value.token === 'string' && LOCK_TOKEN.test(value.token)
  if (!valid) return null
  try {
    process.kill(value.pid, 0)
    return value.pid
  } catch (error) {
    return error?.code === 'EPERM' ? value.pid : null
  }
}

function loopBusy(pid) {
  const refusal = new LoopError(4, 'OWNER_BUSY')
  refusal.invocationId = null
  refusal.hint = `another qa-loop iteration (pid ${pid}) is running in this repository; run it again after that one exits`
  throw refusal
}

// This process's bytes for a lock file: a fresh token each time.
const ownLockBytes = () =>
  Buffer.from(JSON.stringify({ schemaVersion: 1, pid: process.pid, token: randomBytes(8).toString('hex') }) + '\n', 'utf8')

// Removes a stale lock without ever moving or hiding a live one (bughunt F2). Only the
// holder of the break lock removes a stale loop lock, and a lock that exists cannot be
// replaced (every publish is an exclusive link), so the bytes re-read under the break
// lock cannot change before the unlink. A live process holding the break lock is about
// to take the loop lock: refused as busy. A dead one left its break lock mid-takeover:
// IO_ERROR, for an operator to remove it.
function removeStaleLock(paths, staleBytes) {
  const mine = ownLockBytes()
  if (!linkExclusive(paths.lockBreak, mine)) {
    const breaker = readLockBytes(paths.lockBreak)
    if (breaker === undefined) return
    const pid = liveLockOwner(breaker)
    if (pid !== null) loopBusy(pid)
    fail(3, 'IO_ERROR')
  }
  try {
    const again = readLockBytes(paths.lock)
    if (again !== undefined && again.equals(staleBytes) && liveLockOwner(again) === null) removeFile(paths.lock)
  } finally {
    releaseOwnFile(paths.lockBreak, mine)
  }
}

// Step 2a. Returns this process's lock bytes, for the release.
function acquireLoopLock(paths) {
  const mine = ownLockBytes()
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    if (linkExclusive(paths.lock, mine)) return mine
    const seen = readLockBytes(paths.lock)
    if (seen === undefined) continue
    const owner = liveLockOwner(seen)
    if (owner !== null) loopBusy(owner)
    removeStaleLock(paths, seen)
  }
  return fail(3, 'IO_ERROR')
}

// Removes `file` only while it still holds this process's bytes. Best effort: a failure
// here must not replace the iteration's own outcome, and a file left behind names this
// (soon dead) pid. No other process removes a live owner's file, so the bytes cannot
// change between the read and the unlink.
function releaseOwnFile(file, mine) {
  try {
    const seen = readLockBytes(file)
    if (seen !== undefined && seen.equals(mine)) unlinkSync(file)
  } catch { /* see above */ }
}

// ---------------------------------------------------------------- step 5: invocation

function mintInvocationId() {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '')
  return `qa-${stamp}Z-${randomBytes(4).toString('hex')}`
}

const runDirOf = (paths, invocationId) => join(paths.runsDir, invocationId)
const inflightBytes = (invocationId, runDir) => Buffer.from(JSON.stringify({ schemaVersion: 1, invocationId, runDir }) + '\n', 'utf8')

// The existing inflight file's invocation, or INFLIGHT_INVALID. Nothing is written or removed.
function readInflight(paths) {
  let stat
  try { stat = lstatOrUndefined(paths.inflight) } catch { fail(3, 'IO_ERROR') }
  if (stat === undefined) return undefined
  if (!stat.isFile()) fail(2, 'INFLIGHT_INVALID')
  let fd, bytes
  try {
    fd = openSync(paths.inflight, READ_FLAGS)
    bytes = readBounded(fd, MAX_INFLIGHT_BYTES)
  } catch (error) {
    // A symlink swapped in after the lstat.
    if (error?.code === 'ELOOP') fail(2, 'INFLIGHT_INVALID')
    fail(3, 'IO_ERROR')
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* the read already settled the outcome */ } }
  }
  const value = bytes === null ? undefined : parseJsonBytes(bytes)
  const valid = isPlainObject(value) && hasExactKeys(value, INFLIGHT_KEYS) && value.schemaVersion === 1 &&
    typeof value.invocationId === 'string' && INVOCATION_ID.test(value.invocationId) &&
    value.runDir === runDirOf(paths, value.invocationId)
  if (!valid) fail(2, 'INFLIGHT_INVALID')
  return { invocationId: value.invocationId, runDir: value.runDir }
}

// Publishes a new inflight file atomically and exclusively: temp file, link, remove the
// temp. Returns the new invocation, or undefined when another process published first.
function publishInflight(paths) {
  ensurePrivateDirectory(paths.ledgerDir)
  ensurePrivateDirectory(paths.runsDir)
  const invocationId = mintInvocationId()
  const runDir = runDirOf(paths, invocationId)
  if (!linkExclusive(paths.inflight, inflightBytes(invocationId, runDir))) return undefined
  return { invocationId, runDir }
}

// Step 5: the invocation this iteration runs, and whether it was resumed.
function claimInvocation(paths) {
  const existing = readInflight(paths)
  if (existing !== undefined) return { ...existing, resumed: true }
  const minted = publishInflight(paths)
  if (minted !== undefined) return { ...minted, resumed: false }
  // Another process published one between the lstat and the link: resume that one.
  const raced = readInflight(paths)
  if (raced === undefined) fail(3, 'IO_ERROR')
  return { ...raced, resumed: true }
}

// ---------------------------------------------------------------- step 6: host args

function writeHostArgs(paths, input, invocation, toplevel, args) {
  ensurePrivateDirectory(paths.runsDir)
  const value = {
    schemaVersion: 1, installationRoot: input.installationRoot, workflowId: WORKFLOW_ID, offeringId: OFFERING_ID,
    invocationId: invocation.invocationId, args, runDir: invocation.runDir, codexBin: input.codexBin, cwd: toplevel,
    env: input.env, timeoutMs: input.timeoutMs, maxConcurrentSubagents: 1,
  }
  const final = join(paths.runsDir, `${invocation.invocationId}.host-args.json`)
  const temp = tempPathFor(final)
  try { writeTempFile(temp, Buffer.from(JSON.stringify(value), 'utf8')) } catch { fail(3, 'IO_ERROR') }
  try { renameSync(temp, final) } catch {
    try { unlinkSync(temp) } catch { /* nothing more to undo */ }
    fail(3, 'IO_ERROR')
  }
  return final
}

// ---------------------------------------------------------------- steps 7 and 8: host

// The host's one `{"error":<CODE>}` stderr line, or null when stderr is anything else.
function hostErrorCode(stderr) {
  const text = stderr.toString('utf8')
  if (!text.endsWith('\n') || text.indexOf('\n') !== text.length - 1) return null
  let value
  try { value = JSON.parse(text) } catch { return null }
  if (!isPlainObject(value) || !hasExactKeys(value, ['error']) || typeof value.error !== 'string') return null
  if (!ERROR_CODE.test(value.error) || JSON.stringify({ error: value.error }) + '\n' !== text) return null
  return value.error
}

function runHost(hostArgsFile) {
  return runChild(process.execPath, [HOST_PATH, '--args-file', hostArgsFile], { maxBuffer: MAX_HOST_OUTPUT, captureStderr: true })
}

// After a host exit other than 0: an invocation whose run directory exists may hold a
// held call, so it is kept for every later iteration; one with no run directory never
// ran anything and is dropped.
function settleInflightAfterHostFailure(paths, invocation) {
  let runDirExists
  try { runDirExists = lstatOrUndefined(invocation.runDir) !== undefined } catch { runDirExists = true }
  if (!runDirExists) removeFile(paths.inflight)
}

const operatorHint = runDir => `node ${RECONCILE_PATH} list --run-dir ${runDir}`

// D134, for `fresh`: drops the inflight invocation only when nothing of it can still be running. A checkpoint
// lock (its host may be alive) is OWNER_BUSY and a held or unreadable call (a leaf that may still be writing)
// is CHECKPOINT_UNCERTAIN: exit 4 with the reconcile hint, exactly what resuming it would give, so a person
// settles it first. An invalid inflight file stays exit 2 INFLIGHT_INVALID with nothing removed (step 5's rule).
function dropEarlierInvocation(paths) {
  const earlier = readInflight(paths)
  if (earlier === undefined) return
  const held = heldBy(earlier.runDir)
  if (held !== null) {
    const refusal = new LoopError(4, held)
    refusal.invocationId = earlier.invocationId
    refusal.hint = operatorHint(earlier.runDir)
    throw refusal
  }
  removeFile(paths.inflight)
}

// What still holds a run directory, from `graph-reconcile list` (read-only, no lock taken): null when nothing.
function heldBy(runDir) {
  let checkpoints
  try { checkpoints = lstatOrUndefined(join(runDir, 'checkpoints')) } catch { fail(3, 'IO_ERROR') }
  if (checkpoints === undefined) return null // the host never opened its store: nothing ran
  const r = runChild(process.execPath, [RECONCILE_PATH, 'list', '--run-dir', runDir], { timeoutMs: 60_000, maxBuffer: MAX_RECONCILE_BYTES })
  if (!succeeded(r)) fail(3, 'IO_ERROR')
  let report
  try { report = JSON.parse(r.stdout) } catch { fail(3, 'IO_ERROR') }
  if (!isPlainObject(report) || !Array.isArray(report.rows)) fail(3, 'IO_ERROR')
  if (report.lock !== null) return 'OWNER_BUSY'
  const held = report.rows.some(row => !isPlainObject(row) || ['prepared', 'uncertain', 'corrupt'].includes(row.state))
  return held ? 'CHECKPOINT_UNCERTAIN' : null
}

const hostCode = r => r.error === undefined && r.signal === null ? hostErrorCode(r.stderr) : null

// Whether a host that ended CHECKPOINT_UNCERTAIN left nothing held: a save still open at its deadline can finish
// while the host closes its store, and only the store knows. A missing or unreadable store counts as held.
// /dev's driver (dev-native.mjs) imports it, so both decide alike. It lives here because this file must run beside
// qa-ledger.mjs alone and so imports nothing from core/.
export function nothingHeld(runDir) {
  try { return lstatOrUndefined(join(runDir, 'checkpoints')) !== undefined && heldBy(runDir) === null } catch { return false }
}

const uncertainWithNothingHeld = (r, runDir) => r.status === 3 && hostCode(r) === 'CHECKPOINT_UNCERTAIN' && nothingHeld(runDir)

// Runs the host. When it ends uncertain with nothing held, no person has anything to settle: the same invocation runs
// once more (its saved calls replay with no provider call). A second such end is refused with this iteration's own
// command as the hint. That resumes the invocation; with `fresh` it starts over, which needs a rebuilt tree (D134).
function runHostToAnEnd(hostArgsFile, invocation, argsFile, fresh) {
  const first = runHost(hostArgsFile)
  if (!uncertainWithNothingHeld(first, invocation.runDir)) return first
  const second = runHost(hostArgsFile)
  if (!uncertainWithNothingHeld(second, invocation.runDir)) return second
  const refusal = new LoopError(4, 'UNCERTAIN_NOTHING_HELD')
  refusal.invocationId = invocation.invocationId
  refusal.hint = `${fresh ? 'rebuild the tree, then: ' : ''}node ${SELF} --args-file ${argsFile}`
  throw refusal
}

// Maps a host exit other than 0 to qa-loop's refusal. Always throws.
function hostRefusal(r, paths, invocation) {
  const code = hostCode(r)
  const status = r.status
  let refusal
  if (code !== null && ((status === 4 && code === 'OWNER_BUSY') || (status === 3 && code === 'CHECKPOINT_UNCERTAIN'))) {
    refusal = new LoopError(4, code)
    refusal.invocationId = invocation.invocationId
    refusal.hint = operatorHint(invocation.runDir)
  } else if (code !== null && (status === 1 || status === 2 || status === 3)) {
    refusal = new LoopError(status, code)
  } else {
    refusal = new LoopError(3, 'HOST_FAILED')
  }
  // A usage-limit pause holds no call (spec/contracts/g4-limit-pause.md), so nothing needs its invocation kept.
  // Resuming it would replay finished fixes on whatever tree the next run sees, and /build-app sets the final
  // QA's tree aside and rebuilds it from integration: the next iteration starts the QA over instead.
  if (status === 3 && code === 'USAGE_LIMIT_PAUSED') removeFile(paths.inflight)
  else settleInflightAfterHostFailure(paths, invocation)
  throw refusal
}

// ---------------------------------------------------------------- done path, step 1: result

function readResultFile(runDir) {
  const path = join(runDir, RESULT_NAME)
  let stat
  try { stat = lstatOrUndefined(path) } catch { fail(3, 'INVALID_RESULT') }
  if (stat === undefined || !stat.isFile()) fail(3, 'INVALID_RESULT')
  let fd, bytes
  try {
    fd = openSync(path, READ_FLAGS)
    bytes = readBounded(fd, MAX_RESULT_BYTES)
  } catch {
    fail(3, 'INVALID_RESULT')
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* the read already settled the outcome */ } }
  }
  return bytes === null ? undefined : parseJsonBytes(bytes)
}

// The graph's result object, checked against CP-02e's result.json and the host's stdout.
function graphResult(hostStdout, invocation) {
  const record = readResultFile(invocation.runDir)
  const valid = isPlainObject(record) && hasExactKeys(record, RESULT_KEYS) && record.schemaVersion === 1 &&
    record.workflowId === WORKFLOW_ID && record.offeringId === OFFERING_ID && record.invocationId === invocation.invocationId &&
    isPlainObject(record.result) && GRAPH_STATUSES.includes(record.result.status) && record.status === record.result.status &&
    hostStdout.toString('utf8') === JSON.stringify({ status: record.status }) + '\n'
  if (!valid) fail(3, 'INVALID_RESULT')
  return record.result
}

// ---------------------------------------------------------------- done path, step 3: checks

// The non-empty lines of `text`, each with its trailing whitespace removed.
const nonEmptyLines = text => text.split('\n').map(line => line.trimEnd()).filter(line => line !== '')

function runVerify(installationRoot, toplevel, timeoutMs) {
  const r = runChild('bash', [join(installationRoot, VERIFY_REL)], { cwd: toplevel, timeoutMs, maxBuffer: MAX_VERIFY_STDOUT })
  // A spawn failure leaves no stdout; an overflow or a timeout keeps what was read.
  const stdout = r.stdout ? r.stdout.toString('utf8') : ''
  const lines = nonEmptyLines(stdout)
  const last = lines.length > 0 ? lines[lines.length - 1].trim() : ''
  return { verdict: succeeded(r) && last === 'VERIFY: PASS' ? 'PASS' : 'FAIL', tail: lines.slice(-VERIFY_TAIL_LINES).join('\n') }
}

// Every path `git status --porcelain=v1 -z` names, both paths of a rename or copy,
// sorted by code unit; null when git fails.
function changedPaths(toplevel, timeoutMs) {
  const r = runChild('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: toplevel, timeoutMs, maxBuffer: MAX_GIT_STDOUT })
  if (!succeeded(r)) return null
  const fields = r.stdout.toString('utf8').split('\0')
  if (fields.at(-1) === '') fields.pop()
  const paths = new Set()
  for (let i = 0; i < fields.length; i += 1) {
    const entry = fields[i]
    if (entry.length < 4 || entry[2] !== ' ') return null
    paths.add(entry.slice(3))
    // A rename or copy: the source path is the next field.
    if ('RC'.includes(entry[0]) || 'RC'.includes(entry[1])) {
      i += 1
      if (i >= fields.length) return null
      paths.add(fields[i])
    }
  }
  return [...paths].sort()
}

function touchedMatches(touched, changed) {
  if (changed === null || !isStringArray(touched)) return false
  const named = new Set(touched)
  return named.size === changed.length && changed.every(path => named.has(path))
}

// loop.md step 3.4's two checks. Both always run.
function loopChecks(input, toplevel, result) {
  const verify = runVerify(input.installationRoot, toplevel, input.timeoutMs)
  const changed = changedPaths(toplevel, input.timeoutMs)
  return {
    verify: verify.verdict,
    touched: touchedMatches(result.touched, changed) ? 'MATCH' : 'MISMATCH',
    changed: changed ?? [],
    verifyTail: verify.tail,
  }
}

// ---------------------------------------------------------------- done path, step 4: record

function runToRecord(result, invocationId, checks) {
  const run = { ...result, invocationId }
  if (checks === null) return run
  run.loopChecks = checks
  if (checks.verify === 'PASS' && checks.touched === 'MATCH') return run
  // loop.md: "treat the run as escalate". Every other key of the graph's result is kept.
  run.status = 'escalate'
  run.reason = checks.verify === 'PASS' ? 'TOUCHED_MISMATCH' : 'VERIFY_FAILED'
  run.stuckSig = null
  run.downgradedFrom = 'done'
  return run
}

// ---------------------------------------------------------------- report

const valueOrNull = (run, key) => Object.hasOwn(run, key) ? run[key] : null

function reportOf(run, { graphStatus, invocationId, resumed, recorded, ledgerWarning }) {
  return {
    status: run.status,
    graphStatus,
    invocationId,
    resumed,
    recorded,
    reason: valueOrNull(run, 'reason'),
    stuckSig: valueOrNull(run, 'stuckSig'),
    fixRounds: valueOrNull(run, 'fixRounds'),
    touched: Object.hasOwn(run, 'touched') ? run.touched : [],
    checks: valueOrNull(run, 'loopChecks'),
    ledgerWarning,
  }
}

// ---------------------------------------------------------------- the iteration

// Step 5's already-recorded invocation: no host, no check, no ledger write.
function replayRecorded(paths, invocation, stored, ledgerWarning) {
  removeFile(paths.inflight)
  const graphStatus = typeof stored.downgradedFrom === 'string' ? stored.downgradedFrom : stored.status
  return reportOf(stored, { graphStatus, invocationId: invocation.invocationId, resumed: true, recorded: false, ledgerWarning })
}

// The done path (host exit 0), steps 1 and 3 to 7.
function recordHostRun(paths, input, toplevel, ledger, invocation, hostStdout, ledgerWarning) {
  const result = graphResult(hostStdout, invocation)
  const checks = result.status === 'done' ? loopChecks(input, toplevel, result) : null
  const run = runToRecord(result, invocation.invocationId, checks)
  try { writeLedger(paths.ledgerFile, applyResult(ledger, run)) } catch (error) { ledgerFailure(error) }
  removeFile(paths.inflight)
  return reportOf(run, { graphStatus: result.status, invocationId: invocation.invocationId, resumed: invocation.resumed,
    recorded: true, ledgerWarning })
}

function iterate(argv) {
  const argsFile = argsFilePath(argv)
  const input = loopInput(readArgsFile(argsFile))
  const { toplevel, ledgerDir } = locateRepository(input)
  const paths = { ledgerDir, ledgerFile: join(ledgerDir, LEDGER_FILE_NAME), inflight: join(ledgerDir, INFLIGHT_NAME),
    runsDir: join(ledgerDir, RUNS_DIR_NAME), lock: join(ledgerDir, LOCK_NAME), lockBreak: join(ledgerDir, LOCK_BREAK_NAME) }
  ensurePrivateDirectory(paths.ledgerDir)
  const mine = acquireLoopLock(paths)
  try {
    return iterateLocked(input, toplevel, paths, argsFile)
  } finally {
    releaseOwnFile(paths.lock, mine)
  }
}

// Steps 3 to 8, under the loop lock: the ledger is read only after the lock is held.
function iterateLocked(input, toplevel, paths, argsFile) {
  const { ledger, warning } = loadLedger(paths.ledgerFile)
  const args = workflowArgs(ledger, { repo: toplevel, ...input.options })
  // D134: a caller passes `fresh` when it rebuilt the tree since any earlier invocation ran (the /build-app
  // driver rebuilds slice/final from integration before every final QA). That invocation's finished fixes are
  // not on this tree, so it is dropped, never resumed, unless part of it may still be running.
  if (input.fresh) dropEarlierInvocation(paths)
  const invocation = claimInvocation(paths)
  const stored = invocation.resumed ? ledger.runs.find(run => run.invocationId === invocation.invocationId) : undefined
  if (stored !== undefined) return replayRecorded(paths, invocation, stored, warning)
  const hostArgsFile = writeHostArgs(paths, input, invocation, toplevel, args)
  const r = runHostToAnEnd(hostArgsFile, invocation, argsFile, input.fresh)
  if (!succeeded(r)) hostRefusal(r, paths, invocation)
  return recordHostRun(paths, input, toplevel, ledger, invocation, r.stdout, warning)
}

// ---------------------------------------------------------------- CLI

function errorLine(error) {
  if (error.exitCode === 4) return JSON.stringify({ error: error.code, invocationId: error.invocationId, hint: error.hint }) + '\n'
  return JSON.stringify({ error: error.code }) + '\n'
}

function qaLoopMain(argv, out = process.stdout, err = process.stderr) {
  let report
  try {
    report = iterate(argv)
  } catch (error) {
    // Every expected refusal is a LoopError; anything else is a filesystem failure.
    const refusal = error instanceof LoopError ? error : new LoopError(3, 'IO_ERROR')
    err.write(errorLine(refusal))
    return refusal.exitCode
  }
  out.write(JSON.stringify(report) + '\n')
  return 0
}

function isEntryPoint() {
  if (!process.argv[1]) return false
  try { return realpathSync(process.argv[1]) === realpathSync(SELF) } catch { return false }
}

// process.exitCode, not process.exit(): stdout to a pipe may still be flushing.
if (isEntryPoint()) process.exitCode = qaLoopMain(process.argv.slice(2))
