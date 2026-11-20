// Generic durable checkpoint store (spec/contracts/codex-parity-cp-02d.md). It
// implements the reserve/settle/uncertain port exactly as runtime.mjs calls it:
// one atomic 0600 JSON file per call in a 0700 directory, guarded by an exclusive
// `.lock` that is held until close() and never broken automatically.
import { chmod, open, readFile, readdir, rename, unlink, mkdir, lstat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, isAbsolute, join } from 'node:path'
import { fields, json, canonical, record } from './boundary.mjs'

const CALL_ID = /^nr-[0-9a-f]{64}$/
const HELD_CODE = /^[A-Z][A-Z0-9_]{0,63}$/
const LOCK = '.lock'
const VERSION = 1
// State -> the one extra key its row carries. A Map, so no inherited name is a state.
const EXTRA_KEY = new Map([['prepared', null], ['returned', 'completion'], ['failed', 'completion'], ['uncertain', 'code']])

// Own constructor: the message is fixed per code and never carries a path, a
// binding, a completion or system error text.
class CheckpointStoreError extends Error {
  constructor(code) {
    super(`Checkpoint store: ${code}.`)
    this.code = code
  }
}
const fail = code => { throw new CheckpointStoreError(code) }
// Every failure that is not already one of ours (fs errors, bugs) is IO_ERROR.
const ours = e => e instanceof CheckpointStoreError ? e : new CheckpointStoreError('IO_ERROR')

// Boundary helpers throw the runtime's own error; restate it as ours.
function detach(value) {
  try { return json(value) } catch { fail('INVALID_RUNTIME_INPUT') }
}
function plain(value) {
  try { return fields(value) } catch { fail('INVALID_RUNTIME_INPUT') }
}

function callIdInput(callId) {
  if (typeof callId !== 'string' || !CALL_ID.test(callId)) fail('INVALID_RUNTIME_INPUT')
  return callId
}

// The trailing options object is optional; when given it is exactly {signal?}.
// Returns the signal (or undefined) after a brand check that runs no user code.
function signalOption(options) {
  if (options === undefined) return undefined
  const opts = plain(options)
  if (Object.keys(opts).some(key => key !== 'signal')) fail('INVALID_RUNTIME_INPUT')
  const { signal } = opts
  if (signal === undefined) return undefined
  try { Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get.call(signal) }
  catch { fail('INVALID_RUNTIME_INPUT') }
  return signal
}

// Checked on entry and again when a queued operation starts; never mid-call.
function notAborted(signal) {
  if (signal?.aborted) fail('RUNTIME_ABORTED')
}

function bindingInput(binding) {
  const value = detach(binding)
  if (!record(value)) fail('INVALID_RUNTIME_INPUT')
  callIdInput(value.callId)
  return value
}

function completionInput(completion) {
  const value = detach(completion)
  if (!record(value) || (value.outcome !== 'returned' && value.outcome !== 'failed')) fail('INVALID_RUNTIME_INPUT')
  return value
}

function heldCodeInput(value) {
  const input = plain(value)
  const keys = Object.keys(input)
  if (keys.length !== 1 || keys[0] !== 'code' || typeof input.code !== 'string' || !HELD_CODE.test(input.code)) fail('INVALID_RUNTIME_INPUT')
  return input.code
}

// A row is CORRUPT unless it has exactly the keys its state requires and is
// consistent with its file name; nothing in it is repaired.
function parseRow(text, callId) {
  let row
  try { row = JSON.parse(text) } catch { fail('CORRUPT') }
  if (!record(row) || row.version !== VERSION || typeof row.state !== 'string' || !EXTRA_KEY.has(row.state)) fail('CORRUPT')
  const extra = EXTRA_KEY.get(row.state)
  const keys = ['version', 'callId', 'binding', 'state', ...(extra ? [extra] : [])]
  if (Object.keys(row).length !== keys.length || keys.some(key => !Object.hasOwn(row, key))) fail('CORRUPT')
  if (row.callId !== callId || !record(row.binding) || row.binding.callId !== callId) fail('CORRUPT')
  if (extra === 'completion' && (!record(row.completion) || row.completion.outcome !== row.state)) fail('CORRUPT')
  if (extra === 'code' && (typeof row.code !== 'string' || !HELD_CODE.test(row.code))) fail('CORRUPT')
  return row
}

async function syncDirectory(dir) {
  const handle = await open(dir, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

// Lock bytes: a random nonce, compared whole on close. The pid is diagnostic
// only; nothing ever reads it to decide anything.
async function takeLock(dir) {
  const path = join(dir, LOCK)
  const bytes = JSON.stringify({ nonce: randomBytes(32).toString('hex'), pid: process.pid }) + '\n'
  let handle
  try { handle = await open(path, 'wx', 0o600) }
  catch (e) { fail(e?.code === 'EEXIST' ? 'OWNER_BUSY' : 'IO_ERROR') }
  try {
    await handle.chmod(0o600)
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    handle = undefined
    await syncDirectory(dir)
    return bytes
  } catch {
    // Never leave a failed setup looking OWNER_BUSY. If this removal also fails,
    // the lock stays for an operator and the rejection is still IO_ERROR.
    await handle?.close().catch(() => {})
    await unlink(path).catch(() => {})
    fail('IO_ERROR')
  }
}

const fileOf = (dir, callId) => join(dir, callId + '.json')
const NOFOLLOW = constants.O_RDONLY | constants.O_NOFOLLOW

// Absent -> null; anything unreadable -> IO_ERROR; unparseable -> CORRUPT.
async function readRow(dir, callId) {
  let text
  try { text = await readFile(fileOf(dir, callId), { encoding: 'utf8', flag: NOFOLLOW }) }
  catch (e) { if (e?.code === 'ENOENT') return null; fail('IO_ERROR') }
  return parseRow(text, callId)
}

// Unique temp file, fsync, rename over the final name, fsync the directory.
// A temp file is never read and is removed on failure.
async function writeRow(dir, row) {
  const final = fileOf(dir, row.callId)
  const temp = `${final}.tmp-${randomBytes(16).toString('hex')}`
  let handle, created = false, renamed = false
  try {
    handle = await open(temp, 'wx', 0o600)
    created = true
    await handle.chmod(0o600)
    await handle.writeFile(JSON.stringify(row))
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temp, final)
    renamed = true
    await syncDirectory(dir)
  } catch {
    await handle?.close().catch(() => {})
    if (created && !renamed) await unlink(temp).catch(() => {})
    fail('IO_ERROR')
  }
}

// Removes the lock only while it still holds exactly `bytes`. A lock already
// gone, or one whose bytes changed, counts as released (onReleased runs).
async function releaseLock(dir, bytes, onReleased) {
  const path = join(dir, LOCK)
  let current
  try { current = await readFile(path, { encoding: 'utf8', flag: NOFOLLOW }) }
  catch (e) { if (e?.code === 'ENOENT') { onReleased(); return } fail('IO_ERROR') }
  if (current !== bytes) { onReleased(); return }
  try { await unlink(path) }
  catch (e) { if (e?.code !== 'ENOENT') fail('IO_ERROR') }
  onReleased()
  try { await syncDirectory(dir) } catch { fail('IO_ERROR') }
}

async function makeDirectory(dir) {
  try {
    await mkdir(dir, { mode: 0o700 })
  } catch (e) {
    if (e?.code === 'EEXIST') return // an existing directory keeps its mode
    fail('IO_ERROR')
  }
  // mkdir's mode is filtered by the umask; pin 0700 on the directory we created,
  // and make its entry durable so a crash cannot lose a later prepared row.
  try {
    await chmod(dir, 0o700)
    await syncDirectory(dirname(dir))
  } catch { fail('IO_ERROR') }
}

// An absolute path string with no NUL byte; anything else is INVALID_RUNTIME_INPUT.
function pathInput(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) fail('INVALID_RUNTIME_INPUT')
  return value
}

// A plain object (`fields` rules) with exactly these own keys.
function optionsInput(options, keys) {
  const input = plain(options)
  const given = Object.keys(input)
  if (given.length !== keys.length || keys.some(key => !Object.hasOwn(input, key))) fail('INVALID_RUNTIME_INPUT')
  return input
}

export async function createFileCheckpointStore(options) {
  const { dir } = optionsInput(options, ['dir'])
  pathInput(dir)
  await makeDirectory(dir)
  const lockBytes = await takeLock(dir)

  let closed = false, released = false, closing = null
  const inflight = new Set()
  const queues = new Map() // callId -> tail of that id's serialized operations

  // Runs task for callId after every earlier operation on that id. The entry
  // checks (closed, input, signal) already ran synchronously in the caller.
  function serialized(callId, signal, task) {
    const previous = queues.get(callId) || Promise.resolve()
    const result = previous.then(async () => {
      notAborted(signal)
      try { return await task() } catch (e) { throw ours(e) }
    })
    const tail = result.catch(() => {})
    queues.set(callId, tail)
    tail.then(() => { if (queues.get(callId) === tail) queues.delete(callId) })
    inflight.add(tail)
    tail.then(() => inflight.delete(tail))
    return result
  }

  async function reserve(binding, options) {
    if (closed) fail('CLOSED')
    const signal = signalOption(options)
    const given = bindingInput(binding)
    notAborted(signal)
    const { callId } = given
    return serialized(callId, signal, async () => {
      const row = await readRow(dir, callId)
      if (row === null) {
        await writeRow(dir, { version: VERSION, callId, binding: given, state: 'prepared' })
        return { state: 'dispatch' }
      }
      if (canonical(row.binding) !== canonical(given)) fail('CONFLICT')
      if (row.state === 'returned' || row.state === 'failed') return { state: 'completed', completion: row.completion }
      return { state: 'uncertain' }
    })
  }

  async function settle(callId, completion, options) {
    if (closed) fail('CLOSED')
    const signal = signalOption(options)
    callIdInput(callId)
    const given = completionInput(completion)
    notAborted(signal)
    return serialized(callId, signal, async () => {
      const row = await readRow(dir, callId)
      if (row === null) fail('NOT_FOUND')
      if (row.state === 'uncertain') fail('CONFLICT') // a held call is not closed by a late result
      if (row.state === 'prepared') {
        await writeRow(dir, { version: VERSION, callId, binding: row.binding, state: given.outcome, completion: given })
        return undefined
      }
      if (canonical(row.completion) !== canonical(given)) fail('CONFLICT')
      return undefined
    })
  }

  async function uncertain(callId, value, options) {
    if (closed) fail('CLOSED')
    const signal = signalOption(options)
    callIdInput(callId)
    const code = heldCodeInput(value)
    notAborted(signal)
    return serialized(callId, signal, async () => {
      const row = await readRow(dir, callId)
      if (row === null) fail('NOT_FOUND')
      // Only prepared moves; uncertain keeps its first code, terminal rows stay.
      if (row.state === 'prepared') await writeRow(dir, { version: VERSION, callId, binding: row.binding, state: 'uncertain', code })
      return undefined
    })
  }

  // Marked closed before the lock is touched, so a failed close still leaves
  // every other method rejecting CLOSED; a later close retries the release.
  async function close() {
    closed = true
    if (released) return undefined
    closing ??= (async () => {
      try {
        await Promise.allSettled([...inflight])
        if (!released) await releaseLock(dir, lockBytes, () => { released = true })
      } finally { closing = null }
    })()
    return closing
  }

  return Object.freeze({ reserve, settle, uncertain, close })
}

// ---------- operator API (spec/contracts/codex-parity-cp-05a.md) ----------
// Used by the held-call reconcile command. Nothing here creates a directory,
// spawns, writes a `returned` completion, or deletes or renames a call file.

const ROW_NAME = /^(nr-[0-9a-f]{64})\.json$/
const TOKEN = /^[0-9a-f]{16}$/
const tokenOf = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 16)

// The checkpoint directory a native host run uses (CP-02e step 9).
export function checkpointDirOf(runDir) {
  return join(pathInput(runDir), 'checkpoints')
}

// Lock bytes as a Buffer: absent -> null; present but not a readable regular
// file -> 'unreadable'.
async function readLock(dir) {
  try { return await readFile(join(dir, LOCK), { flag: NOFOLLOW }) }
  catch (e) { return e?.code === 'ENOENT' ? null : 'unreadable' }
}

// The diagnostic pid the store writes, or null when the bytes do not carry one.
function lockPid(bytes) {
  let value
  try { value = JSON.parse(bytes.toString('utf8')) } catch { return null }
  if (!record(value) || !Number.isSafeInteger(value.pid) || value.pid <= 0) return null
  return value.pid
}

const text = value => typeof value === 'string' ? value : null
const texts = value => Array.isArray(value) && value.every(item => typeof item === 'string') ? [...value] : null

function selectionOf(value) {
  if (!record(value)) return null
  const { provider, model, effort } = value
  if (![provider, model, effort].every(item => typeof item === 'string')) return null
  return { provider, model, effort }
}

// Only the binding fields an operator needs; never the prompt, the args, a hash
// or a completion's wire.
function rowSummary(callId, row) {
  const { binding } = row
  let code = null
  if (row.state === 'uncertain') code = row.code
  if (row.state === 'failed' && typeof row.completion.code === 'string' && HELD_CODE.test(row.completion.code)) code = row.completion.code
  return {
    callId, state: row.state, code,
    invocationId: text(binding.invocationId), workflowPath: texts(binding.workflowPath),
    agentType: text(binding.agentType), label: text(binding.label), phase: text(binding.phase),
    occurrence: Number.isSafeInteger(binding.occurrence) ? binding.occurrence : null,
    profile: text(binding.profile), selection: selectionOf(binding.selection),
  }
}

const corruptSummary = callId => ({
  callId, state: 'corrupt', code: null, invocationId: null, workflowPath: null, agentType: null,
  label: null, phase: null, occurrence: null, profile: null, selection: null,
})

export async function inspectCheckpoints(options) {
  try {
    const { dir } = optionsInput(options, ['dir'])
    pathInput(dir)
    let names
    try { names = await readdir(dir) }
    catch (e) { fail(e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? 'NOT_FOUND' : 'IO_ERROR') }
    const rows = [], strays = []
    let lock = null
    for (const name of [...names].sort()) {
      if (name === LOCK) {
        const bytes = await readLock(dir)
        if (bytes === 'unreadable') lock = { pid: null, token: null }
        else if (bytes !== null) lock = { pid: lockPid(bytes), token: tokenOf(bytes) }
        continue
      }
      const match = ROW_NAME.exec(name)
      if (!match) { strays.push(name); continue }
      const callId = match[1]
      let row
      try { row = await readRow(dir, callId) }
      catch (e) { if (e instanceof CheckpointStoreError && e.code === 'CORRUPT') { rows.push(corruptSummary(callId)); continue } throw e }
      if (row !== null) rows.push(rowSummary(callId, row))
    }
    return { lock, rows, strays }
  } catch (e) { throw ours(e) }
}

async function existingDirectory(dir) {
  let stat
  try { stat = await lstat(dir) }
  catch (e) { fail(e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? 'NOT_FOUND' : 'IO_ERROR') }
  if (!stat.isDirectory()) fail('NOT_FOUND')
}

export async function failHeldCheckpoint(options) {
  try {
    const { dir, callId, completion } = optionsInput(options, ['dir', 'callId', 'completion'])
    pathInput(dir)
    callIdInput(callId)
    const given = completionInput(completion)
    if (given.outcome !== 'failed') fail('INVALID_RUNTIME_INPUT')
    await existingDirectory(dir)
    const lockBytes = await takeLock(dir)
    let outcome
    try {
      const row = await readRow(dir, callId)
      if (row === null) fail('NOT_FOUND')
      if (row.state !== 'prepared' && row.state !== 'uncertain') fail('NOT_HELD')
      await writeRow(dir, { version: VERSION, callId, binding: row.binding, state: 'failed', completion: given })
    } catch (e) { outcome = ours(e) }
    // Released after success and after every refusal; a release failure is
    // IO_ERROR unless an earlier refusal already decided the result.
    try { await releaseLock(dir, lockBytes, () => {}) }
    catch (e) { outcome ??= ours(e) }
    if (outcome) throw outcome
    return undefined
  } catch (e) { throw ours(e) }
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true }
  catch (e) { return e?.code !== 'ESRCH' }
}

export async function breakCheckpointLock(options) {
  try {
    const { dir, token } = optionsInput(options, ['dir', 'token'])
    pathInput(dir)
    if (typeof token !== 'string' || !TOKEN.test(token)) fail('INVALID_RUNTIME_INPUT')
    const bytes = await readLock(dir)
    if (bytes === null) fail('NOT_FOUND')
    if (bytes === 'unreadable') fail('OWNER_UNKNOWN')
    if (tokenOf(bytes) !== token) fail('CONFIRM_MISMATCH')
    const pid = lockPid(bytes)
    if (pid === null) fail('OWNER_UNKNOWN')
    if (processAlive(pid)) fail('OWNER_ALIVE')
    // Unlink only while the lock still holds the bytes the token named.
    const again = await readLock(dir)
    if (again === null) fail('NOT_FOUND')
    if (again === 'unreadable' || !again.equals(bytes)) fail('CONFIRM_MISMATCH')
    try { await unlink(join(dir, LOCK)) }
    catch (e) { fail(e?.code === 'ENOENT' ? 'NOT_FOUND' : 'IO_ERROR') }
    try { await syncDirectory(dir) } catch { fail('IO_ERROR') }
    return undefined
  } catch (e) { throw ours(e) }
}
