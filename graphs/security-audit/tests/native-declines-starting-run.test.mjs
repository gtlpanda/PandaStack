// native-declines.mjs beside an audit that is only starting: between making its native-dispatch directory and creating the journal in it, a healthy run has no journal to read yet. Another
// audit of the same commit that looks in that moment, and reads the journal in every later check, has no reason to report that it could not be read.
import assert from 'node:assert/strict'
import fs, { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import { test, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { init } from './audit-fixtures.mjs'
import './native-state-home.mjs'
import { newInit } from './stage-fixtures.mjs'
import { writeReport } from '../skills/security-audit/audit-report.mjs'
import { markIncomplete, recordSpend } from '../skills/security-audit/audit-run.mjs'
import { readDeclined } from '../skills/security-audit/declined-steps.mjs'
import { openAuditJournal } from '../skills/security-audit/dispatch-journal.mjs'
import { projectDeclines } from '../skills/security-audit/native-declines.mjs'
import { nativeRunFile, recordNativeRun } from '../skills/security-audit/native-runs.mjs'

const REFUSED = { outcome: 'failed', code: 'PROVIDER_REFUSAL', usage: null, receipt: null }
const open = runDir => openAuditJournal({ runDir, invocationLimit: 20 })

// Runs `work`, and `between` right after the first native-dispatch directory it makes: where another process can look.
function afterDispatchDirectory(work, between) {
  const original = fs.mkdirSync
  const restore = () => { fs.mkdirSync = original; syncBuiltinESMExports() }
  fs.mkdirSync = function (path, options) {
    const made = original.call(fs, path, options)
    if (String(path).endsWith('/native-dispatch')) { restore(); between() }
    return made
  }
  syncBuiltinESMExports()
  try { return work() } finally { restore() }
}

function recorded(runDir) {
  mkdirSync(dirname(nativeRunFile(runDir)), { recursive: true, mode: 0o700 })
  writeFileSync(nativeRunFile(runDir), JSON.stringify({ maxBudget: 20, grant: 20 }))
  recordNativeRun(runDir)
}

await test('a run seen while it creates its journal, and read by every later check, is not reported as one whose journal could not be read', { skip: NO_LINUX_STORES }, async () => {
  const { repo, runDir: running } = newInit()
  const second = init([repo, '--full'])
  assert.ok(second.ok, second.stdout + second.stderr)
  const starting = second.runDir
  const own = open(running)
  try {
    // As audit-native.mjs starts a run: record it, then open its journal.
    recorded(starting)
    const theirs = afterDispatchDirectory(() => open(starting), () => projectDeclines(running))
    try {
      theirs.prepare({ id: 'leaf-1', input: { label: 'recon-1a', invocationId: 'a'.repeat(64), selection: { provider: 'codex', model: 'm', effort: 'high' } } })
      await theirs.execute('leaf-1', async () => ({ outcome: 'returned', result: REFUSED }))
      projectDeclines(running)
    } finally { theirs.close() }
    projectDeclines(running)
  } finally { own.close() }
  assert.deepEqual(readDeclined(running).known, ['recon:1a'], 'the later checks read the journal of the run that was starting')
  markIncomplete(running, 'stopped_here', { final: true })
  writeReport(running)
  assert.doesNotMatch(readFileSync(join(running, 'REPORT.md'), 'utf8'), /Other runs whose journal could not be read/,
    'the report names a run as unreadable although it was only creating its journal and was read by every later check')
})

// A second run of the same commit that another audit knows of; its journal is not there yet.
function twoRuns() {
  const { repo, runDir: running } = newInit()
  const second = init([repo, '--full'])
  assert.ok(second.ok, second.stdout + second.stderr)
  recorded(second.runDir)
  open(running).close()
  return { running, other: second.runDir, named: () => { projectDeclines(running); return readDeclined(running).unreadable.map(u => u.run) } }
}
await test('the same while the journal file is there and still empty', { skip: NO_LINUX_STORES }, () => {
  const { other, named } = twoRuns(), dir = join(other, 'native-dispatch')
  mkdirSync(dir, { mode: 0o700 })
  writeFileSync(join(dir, 'journal.sqlite'), '', { mode: 0o600 })
  assert.deepEqual(named(), [other], 'nobody can tell it from a damaged one yet')
  renameSync(dir, `${dir}-empty`)
  open(other).close()
  assert.deepEqual(named(), [])
})
await test('a run that lost its journal and was given a new one stays named: the new one does not hold what was sent before, also when the stage counts its agents again', { skip: NO_LINUX_STORES }, async () => {
  const { other, named } = twoRuns(), dir = join(other, 'native-dispatch')
  const send = async id => {
    const journal = open(other)
    try {
      journal.prepare({ id, input: { label: 'recon-1a', invocationId: 'a'.repeat(64), selection: { provider: 'codex', model: 'm', effort: 'high' } } })
      await journal.execute(id, async () => ({ outcome: 'returned', result: REFUSED }))
    } finally { journal.close() }
  }
  await send('leaf-1')
  recordSpend(other, '01-recon-facts', 1)
  renameSync(join(dir, 'journal.sqlite'), join(other, 'lost.sqlite'))
  assert.deepEqual(named(), [other])
  open(other).close()
  assert.deepEqual(named(), [other], 'the new journal is empty')
  await send('leaf-2')
  recordSpend(other, '01-recon-facts', 1)   // native-checkpoints.mjs publish: the rows of the new journal
  assert.deepEqual(named(), [other], 'and later holds only what came after')
})
await test('a run whose journal was lost stays named, also when it has none at all afterwards: nobody read what it declined', { skip: NO_LINUX_STORES }, () => {
  const { other, named } = twoRuns(), dir = join(other, 'native-dispatch')
  open(other).close()
  recordSpend(other, '01-recon-facts', 1)
  assert.deepEqual(named(), [])
  renameSync(join(dir, 'journal.sqlite'), join(other, 'lost.sqlite'))
  assert.deepEqual([named(), named()], [[other], [other]])
  renameSync(dir, `${dir}-gone`)
  assert.deepEqual(named(), [other])
})
