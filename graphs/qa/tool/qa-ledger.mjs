// qa-ledger.mjs - the QA loop ledger rules of loop.md (steps 3.1 to 3.3, 6 and 7) as
// plain functions. The Claude path follows the prose in loop.md; the Codex QA loop
// imports these. Both read and write the same ledger file. Contract:
// spec/contracts/codex-parity-cp-05c.md. This module never runs git.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync, fchmodSync, fsyncSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute } from 'node:path'

export const RUNS_KEPT = 20
export const IDLE_STOP_RUNS = 2
export const DEFAULT_MAX_FIX_ROUNDS = 3
export const LEDGER_GIT_PATH = 'harness-loop'
export const LEDGER_FILE_NAME = 'ledger.json'

export const QA_LEDGER_CODES = Object.freeze({
  LEDGER_UNPARSEABLE: 'LEDGER_UNPARSEABLE',
  INVALID_LEDGER: 'INVALID_LEDGER',
  INVALID_RESULT: 'INVALID_RESULT',
  INVALID_ARGS: 'INVALID_ARGS',
  LEDGER_IO_ERROR: 'LEDGER_IO_ERROR',
})

const KEYS = ['runs', 'stuckSigs', 'blockedOn', 'idleRuns']
const STATUSES = ['done', 'escalate']

function fail(code) {
  const error = new Error(`qa-ledger: ${code}.`)
  error.code = code
  return error
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const isRuns = value => Array.isArray(value) && value.every(isPlainObject)
const isSigs = value => Array.isArray(value) && value.every(sig => typeof sig === 'string')
const isBlockedOn = value => value === null || typeof value === 'string'
const isIdleRuns = value => Number.isSafeInteger(value) && value >= 0

function isLedger(value) {
  if (!isPlainObject(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== KEYS.length || !KEYS.every(key => own(value, key))) return false
  return isRuns(value.runs) && isSigs(value.stuckSigs) && isBlockedOn(value.blockedOn) && isIdleRuns(value.idleRuns)
}

function checkLedger(value) {
  if (!isLedger(value)) throw fail('INVALID_LEDGER')
}

function checkFile(file) {
  if (typeof file !== 'string' || !isAbsolute(file) || file.includes('\0')) throw fail('INVALID_ARGS')
}

const copyLedger = ledger => ({ runs: [...ledger.runs], stuckSigs: [...ledger.stuckSigs], blockedOn: ledger.blockedOn, idleRuns: ledger.idleRuns })

export function emptyLedger() {
  return { runs: [], stuckSigs: [], blockedOn: null, idleRuns: 0 }
}

// A parsed value as a ledger, or null when it is unparseable. Missing keys default.
function ledgerFromJson(value) {
  if (!isPlainObject(value)) return null
  const ledger = emptyLedger()
  if (own(value, 'runs')) { if (!isRuns(value.runs)) return null; ledger.runs = [...value.runs] }
  if (own(value, 'stuckSigs')) { if (!isSigs(value.stuckSigs)) return null; ledger.stuckSigs = [...value.stuckSigs] }
  if (own(value, 'blockedOn')) { if (!isBlockedOn(value.blockedOn)) return null; ledger.blockedOn = value.blockedOn }
  if (own(value, 'idleRuns')) { if (!isIdleRuns(value.idleRuns)) return null; ledger.idleRuns = value.idleRuns }
  return ledger
}

const unparseable = () => ({ ledger: emptyLedger(), warning: QA_LEDGER_CODES.LEDGER_UNPARSEABLE })

export function readLedger(file) {
  checkFile(file)
  let stat
  try { stat = lstatSync(file) } catch (error) {
    if (error.code === 'ENOENT') return { ledger: emptyLedger(), warning: null }
    throw fail('LEDGER_IO_ERROR')
  }
  if (!stat.isFile()) return unparseable()
  let bytes
  let fd = null
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0))
    if (!fstatSync(fd).isFile()) return unparseable()
    bytes = readFileSync(fd)
  } catch (error) {
    if (error.code === 'ELOOP') return unparseable()
    throw fail('LEDGER_IO_ERROR')
  } finally {
    if (fd !== null) closeSync(fd)
  }
  let parsed
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return unparseable()
  }
  const ledger = ledgerFromJson(parsed)
  return ledger ? { ledger, warning: null } : unparseable()
}

export function writeLedger(file, ledger) {
  checkFile(file)
  checkLedger(ledger)
  const body = JSON.stringify(copyLedger(ledger), null, 2) + '\n'
  const dir = dirname(file)
  const temp = `${dir}/.${basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let created = false
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    created = true
    try {
      fchmodSync(fd, 0o600)
      const buffer = Buffer.from(body, 'utf8')
      for (let offset = 0; offset < buffer.length;) offset += writeSync(fd, buffer, offset)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temp, file)
    created = false
  } catch {
    if (created) { try { rmSync(temp, { force: true }) } catch { /* the error below is what matters */ } }
    throw fail('LEDGER_IO_ERROR')
  }
}

// `date -u +%FT%TZ`: seconds, no milliseconds.
const stamp = now => now.toISOString().replace(/\.\d{3}Z$/, 'Z')

function checkOptions(options, allowed) {
  if (!isPlainObject(options)) throw fail('INVALID_ARGS')
  if (Object.keys(options).some(key => !allowed.includes(key))) throw fail('INVALID_ARGS')
}

export function applyResult(ledger, result, options) {
  checkLedger(ledger)
  if (!isPlainObject(result) || !STATUSES.includes(result.status)) throw fail('INVALID_RESULT')
  let now = new Date()
  if (options !== undefined) {
    checkOptions(options, ['now'])
    if (own(options, 'now')) {
      if (!(options.now instanceof Date) || Number.isNaN(options.now.getTime())) throw fail('INVALID_ARGS')
      now = options.now
    }
  }
  let run
  try { run = JSON.parse(JSON.stringify(result)) } catch { throw fail('INVALID_RESULT') }
  if (!isPlainObject(run)) throw fail('INVALID_RESULT')
  delete run.at
  run.at = stamp(now)
  const next = copyLedger(ledger)
  next.runs = [...ledger.runs, run].slice(-RUNS_KEPT)
  if (result.status === 'done') next.stuckSigs = []
  else if (typeof result.stuckSig === 'string' && result.stuckSig !== '' && !next.stuckSigs.includes(result.stuckSig)) {
    next.stuckSigs.push(result.stuckSig)
  }
  return next
}

export function workflowArgs(ledger, options) {
  checkLedger(ledger)
  checkOptions(options, ['repo', 'base', 'maxFixRounds'])
  const { repo, base, maxFixRounds } = options
  if (typeof repo !== 'string' || !isAbsolute(repo) || repo.includes('\0')) throw fail('INVALID_ARGS')
  if (base !== undefined && base !== null && typeof base !== 'string') throw fail('INVALID_ARGS')
  if (maxFixRounds !== undefined && !(Number.isSafeInteger(maxFixRounds) && maxFixRounds > 0)) throw fail('INVALID_ARGS')
  const args = { repo }
  if (typeof base === 'string' && base !== '') args.base = base
  args.maxFixRounds = maxFixRounds === undefined ? DEFAULT_MAX_FIX_ROUNDS : maxFixRounds
  args.knownStuckSigs = ledger.stuckSigs.filter(sig => typeof sig === 'string')
  return args
}

export function applyIdle(ledger, idle) {
  checkLedger(ledger)
  if (typeof idle !== 'boolean') throw fail('INVALID_ARGS')
  const next = copyLedger(ledger)
  next.idleRuns = idle ? ledger.idleRuns + 1 : 0
  return next
}

export function shouldStop(ledger) {
  checkLedger(ledger)
  return ledger.idleRuns >= IDLE_STOP_RUNS
}

export function setBlockedOn(ledger, line) {
  checkLedger(ledger)
  if (line !== null && (typeof line !== 'string' || line === '' || /[\r\n]/.test(line))) throw fail('INVALID_ARGS')
  const next = copyLedger(ledger)
  next.blockedOn = line
  return { ledger: next, notify: line !== null && line !== ledger.blockedOn }
}
