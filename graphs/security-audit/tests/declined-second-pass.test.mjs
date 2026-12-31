// Deep's second pass (audit-ledger.mjs buildCritic) and a decline of that unit by the provider, seen in another audit of the same commit: this run has already covered the unit, so a second
// pass nobody can take leaves it covered, whenever the decline becomes known. Only a unit the critic itself asked for again is a gap, because that work was asked for and is not done.
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { SECOND_PASS_REASON, applyCritic, applyCriticProblems, mergeWave, planWave, seed, stopHunting } from '../skills/security-audit/audit-ledger.mjs'
import { advanceState, loadRun, nextStep } from '../skills/security-audit/audit-run.mjs'
import { STEPS, readDeclined, recordKnown } from '../skills/security-audit/declined-steps.mjs'
import { buildReports, reportContext } from '../skills/security-audit/audit-report.mjs'
import { meta, newRun } from './audit-fixtures.mjs'
import { assignments, coverAll, ledgerValid, priorRun, priorUnit, readLedger, reconInput, refsOf, unitInput } from './ledger-fixtures.mjs'
import { asProfile, byName, critic } from './profile-support.mjs'
import { META, UNIT, fixtureRun } from './report-fixtures.mjs'

const unitStep = u => STEPS.unit(u.coverage_id)
const seen = (runDir, ...units) => recordKnown(runDir, { provider: 'codex', own: [], known: units.map(unitStep), unreadable: [] })
const gapsOf = runDir => readDeclined(runDir)?.gaps ?? []
const NOTE = /second pass was declined by codex; .*keeps? the pass this run gave/

const reportOf = dir => buildReports(reportContext(dir), { findings: null, ledger: null })['REPORT.md']
// What the report of a run that ended complete says did not allow a second pass; undefined when it says nothing of it.
const kept = text => /^- Profile rules: .*; (.*) did not allow every unit an earlier run covered on unchanged source an independent second pass\.$/m.exec(text)?.[1]
const whyKept = ({ runDir }) => {
  const saved = meta(runDir)
  asProfile(runDir, 'deep', { run_status: 'complete' })
  const why = kept(reportOf(runDir))
  asProfile(runDir, 'deep', { run_status: saved.run_status })
  return why
}

// An earlier run covered `keep`, which this deep run has covered too; `fresh` is new and has a hunter of its own. apply-critic is next.
function covered() {
  const run = newRun({ before: repo => priorRun(repo, [priorUnit('keep', 'covered')]) })
  seed(run.runDir, reconInput([unitInput('keep'), unitInput('fresh', { canonical_refs: refsOf('fresh', { subsystem: 'other' }) })]))
  asProfile(run.runDir, 'deep')
  planWave(run.runDir)
  advanceState(run.runDir, 'hunt')
  mergeWave(run.runDir, coverAll(assignments(run.runDir)))
  advanceState(run.runDir, 'critic', { critic_kind: 'post-wave' })
  advanceState(run.runDir, 'mint')
  return { ...run, before: byName(readLedger(run.runDir)).keep }
}
// The same with the second pass planned: plan-wave is next.
function reopened() {
  const run = covered()
  applyCritic(run.runDir, critic(), { units: [] })
  const keep = byName(readLedger(run.runDir)).keep
  assert.deepEqual([keep.status, keep.attempts.map(a => a.reassignment_reason)], ['planned', [SECOND_PASS_REASON]])
  return run
}
function stillCovered({ runDir, before }) {
  const { last_assignment, second_pass_missed, ...now } = byName(readLedger(runDir)).keep, { last_assignment: ignored, ...then } = before
  assert.deepEqual(now, then, 'the unit is as this run covered it')
  assert.ok(ledgerValid(runDir))
  assert.deepEqual(gapsOf(runDir), [], 'and nothing is missing')
}

await test('known before the critic is applied: the unit is not opened for a second pass, and the note says why', () => {
  const run = covered()
  seen(run.runDir, run.before)
  assert.deepEqual(applyCriticProblems(run.runDir, critic(), { units: [] }), [])
  assert.deepEqual(gapsOf(run.runDir), [], 'the dry run writes nothing')
  const out = applyCritic(run.runDir, critic(), { units: [] })
  assert.match(out.summary, / second_pass=0$/)
  assert.ok(out.notes.some(n => NOTE.test(n)) && !out.notes.some(n => /--budget/.test(n)), out.notes.join('\n'))
  stillCovered(run)
  assert.equal(whyKept(run), 'a hunt codex declined at this commit')
  assert.deepEqual([nextStep(loadRun(run.runDir)).step, nextStep(loadRun(run.runDir)).kind], ['critic', 'final-clean'])
})

await test('known once the second pass is planned: plan-wave gives it to no hunter and the unit goes back to its pass', () => {
  const run = reopened()
  seen(run.runDir, run.before)
  const out = planWave(run.runDir)
  assert.match(out.summary, /hunters=0 assigned=0 deferred=0$/)
  assert.ok(out.notes.some(n => NOTE.test(n)), out.notes.join('\n'))
  stillCovered(run)
  assert.equal(whyKept(run), 'a hunt codex declined at this commit')
  assert.equal(nextStep(loadRun(run.runDir)).step, 'critic')
})

await test('known once a hunter has the unit: it is not sent, and the unit goes back to its pass; one it had already failed once does so too', () => {
  for (const failedFirst of [false, true]) {
    const run = reopened()
    planWave(run.runDir)
    if (failedFirst) {
      advanceState(run.runDir, 'hunt')
      mergeWave(run.runDir, Object.fromEntries(Object.keys(assignments(run.runDir)).map(h => [h, null])))
      assert.equal(byName(readLedger(run.runDir)).keep.failed_attempts, 1)
      advanceState(run.runDir, 'critic', { critic_kind: 'post-wave' })
      advanceState(run.runDir, 'mint')
      applyCritic(run.runDir, critic(), { units: [] })
      planWave(run.runDir)
    }
    advanceState(run.runDir, 'hunt')
    seen(run.runDir, run.before)
    const out = mergeWave(run.runDir, Object.fromEntries(Object.keys(assignments(run.runDir)).map(h => [h, null])))
    assert.match(out.summary, /merged=0 failed=0 deferred=0/)
    assert.ok(out.notes.some(n => NOTE.test(n)), out.notes.join('\n'))
    stillCovered(run)
  }
})

await test('hunting stops while a second pass is planned (the critic was declined, or the budget is gone): the unit keeps its pass and nothing is deferred', () => {
  for (const reason of ['provider_declined', 'critic_budget_exhausted']) {
    const run = reopened()
    assert.equal(stopHunting(run.runDir, reason), 0, 'nothing is deferred')
    stillCovered(run)
  }
})

await test('the critic itself asked for the unit again: nobody can take it, so it is deferred and a gap, and its earlier pass stays in the record', () => {
  const run = covered()
  applyCritic(run.runDir, critic({ reassign_ids: [run.before.coverage_id] }), { units: [] })
  seen(run.runDir, run.before)
  assert.match(planWave(run.runDir).summary, /deferred=1 declined=1$/)
  const keep = byName(readLedger(run.runDir)).keep
  assert.deepEqual([keep.status, keep.unresolved, keep.attempts.map(a => a.status)], ['deferred', ['declined by codex'], ['covered']])
  assert.deepEqual(gapsOf(run.runDir), [unitStep(keep)])
})

await test('a declined unit takes no hunter from the second passes a budget can fund', () => {
  const run = covered()
  // 6 agents left fund one hunter (audit-deep-second-pass-budget.test.mjs): the unit the critic asked for again would take it, but no hunter can be given that one.
  asProfile(run.runDir, 'deep', { budget: 40, agents_spent: 34, stage_spend: { earlier: 34 } })
  const fresh = byName(readLedger(run.runDir)).fresh
  seen(run.runDir, fresh)
  const out = applyCritic(run.runDir, critic({ reassign_ids: [fresh.coverage_id] }), { units: [] })
  assert.match(out.summary, / second_pass=1$/, out.notes.join('\n'))
})

await test('the report of a complete run says what kept a unit from its second pass: the decline, the budget, or both', () => {
  const unit = (name, why) => ({ ...UNIT(name), prior_status: 'prior_covered_same_source', ...(why && { second_pass_missed: why }) })
  const why = ledger => {
    const dir = fixtureRun({ meta: META({ profile: 'deep' }), ledger, critic: critic({ stop: true }) })
    seen(dir, ...ledger)   // known of every unit, which says nothing of what decided it
    return kept(reportOf(dir))
  }
  assert.equal(why([unit('a')]), 'the budget')
  assert.equal(why([unit('a', 'declined by codex')]), 'a hunt codex declined at this commit')
  assert.equal(why([unit('a', 'declined by codex'), unit('b')]), 'the budget and a hunt codex declined at this commit')
})

await test('the second pass was left out for the budget: that stays the reason, whether the decline is known before or after', () => {
  for (const before of [true, false]) {
    const run = covered()
    asProfile(run.runDir, 'deep', { budget: 40, agents_spent: 35, stage_spend: { earlier: 35 } })   // 5 left fund no hunter
    if (before) seen(run.runDir, run.before)
    const out = applyCritic(run.runDir, critic(), { units: [] })
    assert.ok(out.notes.some(n => /--budget 40, 35 spent/.test(n)) && !out.notes.some(n => NOTE.test(n)), out.notes.join('\n'))
    seen(run.runDir, run.before)
    assert.equal(whyKept(run), 'the budget')
  }
})

await test('the second pass itself was sent and declined to this run: a gap, and the report says that the pass it had stands', () => {
  const run = reopened()
  planWave(run.runDir)
  advanceState(run.runDir, 'hunt')
  recordKnown(run.runDir, { provider: 'codex', own: [unitStep(run.before)], known: [], unreadable: [] })
  mergeWave(run.runDir, Object.fromEntries(Object.keys(assignments(run.runDir)).map(h => [h, null])))
  const keep = byName(readLedger(run.runDir)).keep
  assert.deepEqual([keep.status, gapsOf(run.runDir)], ['covered', [unitStep(keep)]])
  assert.match(reportOf(run.runDir), /^- the hunt of .*, a second time: what the first one found is used$/m)
})
