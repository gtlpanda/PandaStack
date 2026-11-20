#!/usr/bin/env node
// Held-call reconcile CLI (spec/contracts/codex-parity-cp-05b.md). The operator's
// only way to resolve a native host run whose leaf was left held: list the run's
// checkpoints, fail one held call, or break a stale run lock by its token. W2-1:
// it never spawns, never writes a `returned` completion, never deletes or renames a
// row (only `.lock`), never creates a directory, never acts while `.lock` is held
// or without the confirm token, and never prints prompt or completion text.
//   node graph-reconcile.mjs list   --run-dir <abs>
//   node graph-reconcile.mjs fail   --run-dir <abs> --call-id <id> --confirm <id>
//   node graph-reconcile.mjs unlock --run-dir <abs> --token <token>
import { realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkpointDirOf, inspectCheckpoints, failHeldCheckpoint, breakCheckpointLock } from './checkpoint-store.mjs'
import { failedCompletion } from './completion.mjs'
import { ownErrorCode } from './boundary.mjs'

const INPUT = 'INVALID_RECONCILE_INPUT'
const OPERATOR_CODE = 'OPERATOR_ABANDONED'
const CALL_ID = /^nr-[0-9a-f]{64}$/
const TOKEN = /^[0-9a-f]{16}$/
const CONTROL = /[\x00-\x1f\x7f-\x9f]/
const MAX_PATH_BYTES = 4096
const VERBS = new Map([
  ['list', ['--run-dir']],
  ['fail', ['--run-dir', '--call-id', '--confirm']],
  ['unlock', ['--run-dir', '--token']],
])
// Code -> exit. Anything else (no own code, or an unlisted one) is exit 3 IO_ERROR.
const EXIT = new Map([
  [INPUT, 1], ['INVALID_RUNTIME_INPUT', 1],
  ['NOT_FOUND', 2], ['CORRUPT', 2], ['NOT_HELD', 2], ['SELECTION_MISSING', 2],
  ['CONFIRM_MISMATCH', 2], ['OWNER_UNKNOWN', 2], ['OWNER_ALIVE', 2],
  ['IO_ERROR', 3],
  ['OWNER_BUSY', 4],
])

class ReconcileError extends Error {
  constructor(code) { super(`Graph reconcile: ${code}.`); this.code = code }
}
const refuse = code => { throw new ReconcileError(code) }
const check = ok => { if (!ok) refuse(INPUT) }

const absolutePath = value => typeof value === 'string' && value.length > 0 &&
  Buffer.byteLength(value, 'utf8') <= MAX_PATH_BYTES && !CONTROL.test(value) && isAbsolute(value)

// `<verb>` then each of the verb's flags exactly once, in any order, each with a value.
function parseArgv(argv) {
  check(Array.isArray(argv) && argv.length >= 1 && VERBS.has(argv[0]))
  const verb = argv[0], flags = VERBS.get(verb), rest = argv.slice(1)
  check(rest.length === flags.length * 2)
  const values = new Map()
  for (let i = 0; i < rest.length; i += 2) {
    check(flags.includes(rest[i]) && !values.has(rest[i]) && typeof rest[i + 1] === 'string')
    values.set(rest[i], rest[i + 1])
  }
  check(absolutePath(values.get('--run-dir')))
  if (verb === 'fail') check(CALL_ID.test(values.get('--call-id')) && typeof values.get('--confirm') === 'string')
  if (verb === 'unlock') check(TOKEN.test(values.get('--token')))
  return { verb, runDir: values.get('--run-dir'), callId: values.get('--call-id'),
    confirm: values.get('--confirm'), token: values.get('--token') }
}

async function list({ runDir }) {
  return inspectCheckpoints({ dir: checkpointDirOf(runDir) })
}

// A read-only preview names the refusal and supplies the stored selection; the
// store's failHeldCheckpoint then re-checks everything under the lock.
async function failHeld({ runDir, callId, confirm }) {
  if (confirm !== callId) refuse('CONFIRM_MISMATCH')
  const dir = checkpointDirOf(runDir)
  const report = await inspectCheckpoints({ dir })
  if (report.lock !== null) refuse('OWNER_BUSY')
  const row = report.rows.find(r => r.callId === callId)
  if (!row) refuse('NOT_FOUND')
  if (row.state === 'corrupt') refuse('CORRUPT')
  if (row.state !== 'prepared' && row.state !== 'uncertain') refuse('NOT_HELD')
  if (row.selection === null) refuse('SELECTION_MISSING')
  const completion = failedCompletion({ selection: row.selection, code: OPERATOR_CODE, invocationId: `reconcile:${callId}` })
  await failHeldCheckpoint({ dir, callId, completion })
  return { callId, state: 'failed', code: OPERATOR_CODE }
}

async function unlock({ runDir, token }) {
  await breakCheckpointLock({ dir: checkpointDirOf(runDir), token })
  return { unlocked: true }
}

const ACTIONS = { list, fail: failHeld, unlock }

async function reconcileMain(argv, out = process.stdout, err = process.stderr) {
  let line, code
  try {
    const input = parseArgv(argv)
    line = await ACTIONS[input.verb](input)
  } catch (e) {
    const own = ownErrorCode(e)
    code = typeof own === 'string' && EXIT.has(own) ? own : 'IO_ERROR'
    if (code === 'INVALID_RUNTIME_INPUT') code = INPUT
  }
  if (code === undefined) { out.write(JSON.stringify(line) + '\n'); return 0 }
  err.write(JSON.stringify({ error: code }) + '\n')
  return EXIT.get(code)
}

function isEntryPoint() {
  if (!process.argv[1]) return false
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}

// process.exitCode, not process.exit(): stdout to a pipe may still be flushing.
if (isEntryPoint()) process.exitCode = await reconcileMain(process.argv.slice(2))
