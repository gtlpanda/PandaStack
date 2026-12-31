// A validate or verify step cut off after it saved that a candidate or record is lost and before it marked the run incomplete: planned again, it still marks the run, each for its own reason,
// so the records that were validated are written and the run does not end complete.
import { mkdirSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { recordSpend } from '../skills/security-audit/audit-run.mjs'
import { writeFindings } from '../skills/security-audit/audit-findings.mjs'
import { meta } from './audit-fixtures.mjs'
import { readJsonFile } from './ledger-fixtures.mjs'
import { stage, stageDirs } from './stage-fixtures.mjs'
import { STEPS, readDeclined, recordKnown } from '../skills/security-audit/declined-steps.mjs'
import { atVerify, decisions, good, next, passed, round, toValidate, verifyRound } from './verdict-fixtures.mjs'

// `work` with one file that cannot be written: writeJson goes through `<file>.tmp`, and a directory of that name makes that write fail. run-metadata.json holds the incomplete mark.
function unwritable(runDir, file, work) {
  const blocker = join(runDir, `${file}.tmp`)
  mkdirSync(blocker)
  try { return work() } finally { rmdirSync(blocker) }
}
const interruptedPlan = runDir => unwritable(runDir, 'run-metadata.json', () => stage(['plan', runDir]))
const DEFS = ['a', 'b', 'c'].map(n => ({ name: n, candidates: [`fp-${n}`] }))
const statusOf = runDir => [meta(runDir).run_status, meta(runDir).incomplete_reason]

await test('a validate plan interrupted before it marked the run incomplete: the resumed run writes the validated records and ends incomplete', async () => {
  const { runDir } = toValidate(DEFS, { args: ['--budget', '40'] })
  recordSpend(runDir, 'earlier', 35)   // 5 left: two candidates, each with a Phase 5 verifier to come; the third is not funded
  const cut = interruptedPlan(runDir)
  assert.notEqual(cut.status, 0, cut.stdout)
  assert.match(cut.stdout + cut.stderr, /EISDIR/)
  assert.deepEqual([stageDirs(runDir), meta(runDir).run_status], [[], 'in_progress'], 'the interrupted plan opened no stage and did not mark the run')

  const resumed = await round(runDir, (label, c) => good(c))
  assert.deepEqual(resumed.input.candidates.map(c => c.fingerprint), ['fp-a', 'fp-b'])
  assert.equal(resumed.apply.status, 0, resumed.apply.stdout)

  assert.doesNotThrow(() => writeFindings(runDir))
  assert.deepEqual(readJsonFile(runDir, 'findings.json').map(f => f.fingerprint), ['fp-a', 'fp-b'])
  assert.deepEqual(statusOf(runDir), ['incomplete', 'validation_budget_exhausted'])
})

await test('the same when the budget funds none: the next plan has nothing left to validate, and marks the run before it closes the step', () => {
  const { runDir } = toValidate(DEFS, { args: ['--budget', '40'] })
  recordSpend(runDir, 'earlier', 39)
  assert.match(interruptedPlan(runDir).stdout, /EISDIR/)
  assert.deepEqual(decisions(runDir).entries.map(e => e.state), ['unvalidated', 'unvalidated', 'unvalidated'])
  assert.deepEqual(statusOf(runDir), ['in_progress', null])
  assert.match(stage(['plan', runDir]).stdout, /every candidate is already decided or unvalidated/)
  assert.deepEqual(statusOf(runDir), ['incomplete', 'validation_budget_exhausted'])
  assert.match(next(runDir), /^NEXT: write-findings/)
  assert.doesNotThrow(() => writeFindings(runDir))
})

// A decline named here by the entry the applier saved: known, and not yet a gap.
const seen = (runDir, steps) => recordKnown(runDir, { provider: 'codex', own: [], known: steps, unreadable: [] })
await test('a validate result cut off before it marked what it lost, and then planned again instead of applied again: a declined candidate is a gap, one lost for its own reason is not', async () => {
  const { runDir } = toValidate(DEFS)
  const answer = (label, c) => (c.fingerprint === 'fp-c' ? good(c) : null)
  assert.equal((await round(runDir, answer)).apply.status, 0)   // fp-a and fp-b have used a first try
  const cut = await round(runDir, label => { if (label === 'v02-t2') { seen(runDir, [STEPS.validate('fp-b')]); mkdirSync(join(runDir, 'declined.json.tmp')) } return null })
  rmdirSync(join(runDir, 'declined.json.tmp'))
  assert.notEqual(cut.apply.status, 0)
  assert.deepEqual(decisions(runDir).entries.map(e => [e.state, e.unresolved]), [['unvalidated', 'validation_budget_exhausted'], ['unvalidated', 'declined by codex'], ['decided', null]])
  assert.deepEqual([statusOf(runDir), readDeclined(runDir).gaps], [['in_progress', null], []])
  assert.match(stage(['plan', runDir]).stdout, /every candidate is already decided or unvalidated/)
  assert.equal(meta(runDir).run_status, 'incomplete')
  assert.deepEqual(readDeclined(runDir).gaps, [STEPS.validate('fp-b')])
  assert.doesNotThrow(() => writeFindings(runDir))
})

await test('a verify result cut off before it marked the record it removed, and then planned again: the run is marked, for that reason, and does not end complete', async () => {
  const { runDir } = await atVerify(DEFS)
  const answer = item => (item.fingerprint === 'fp-a' ? { decision: 'maybe' } : passed(item))
  await verifyRound(runDir, (label, item) => answer(item))
  const cut = await verifyRound(runDir, () => { mkdirSync(join(runDir, 'run-metadata.json.tmp')); return { decision: 'maybe' } })
  rmdirSync(join(runDir, 'run-metadata.json.tmp'))
  assert.notEqual(cut.apply.status, 0)
  const lost = decisions(runDir).entries.find(e => e.fingerprint === 'fp-a')
  assert.deepEqual([lost.phase5.state, meta(runDir).run_status], ['removed', 'in_progress'])
  stage(['plan', runDir])
  assert.deepEqual(statusOf(runDir), ['incomplete', lost.phase5.reason])
  assert.deepEqual(readJsonFile(runDir, 'findings.json').map(f => f.fingerprint), ['fp-b', 'fp-c'])
})
