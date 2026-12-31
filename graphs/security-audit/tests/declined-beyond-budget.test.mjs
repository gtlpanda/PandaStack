// A step the provider declined in another audit of the same commit, and that this run's budget would not have paid for anyway: the budget is asked first, so the run ends as it would without
// the decline, and the step is no gap. What the budget would have paid for is one.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { applyCritic, mergeWave, planWave } from '../skills/security-audit/audit-ledger.mjs'
import { writeFindings } from '../skills/security-audit/audit-findings.mjs'
import { advanceState, waveAllowance } from '../skills/security-audit/audit-run.mjs'
import { STEPS, readDeclined, recordKnown } from '../skills/security-audit/declined-steps.mjs'
import { planNativeStage } from '../skills/security-audit/audit-stage.mjs'
import { meta } from './audit-fixtures.mjs'
import { assignments, coverAll, readLedger, refsOf, seeded, unitInput } from './ledger-fixtures.mjs'
import { afterWave, asProfile, byName, critic, gap } from './profile-support.mjs'
import { newInit, stage } from './stage-fixtures.mjs'
import { atVerify, decisions, toValidate } from './verdict-fixtures.mjs'

const seen = (runDir, ...steps) => recordKnown(runDir, { provider: 'codex', own: [], known: steps, unreadable: [] })
const gapsOf = runDir => readDeclined(runDir)?.gaps ?? []
const left = (runDir, n) => asProfile(runDir, meta(runDir).profile, { budget: 40, agents_spent: 40 - n, stage_spend: { earlier: 40 - n } })
const ONE_HUNTER = [...Array(40).keys()].find(n => waveAllowance('standard', n).hunters === 1)
const DEFS = ['a', 'b', 'c'].map(n => ({ name: n, candidates: [`fp-${n}`] }))

await test('units: a wave the budget gives no hunter defers them all for the budget, and the run still ends complete', () => {
  for (const declined of [false, true]) {
    const { runDir, ids } = seeded([unitInput('a'), unitInput('b')])
    left(runDir, 5)
    if (declined) seen(runDir, STEPS.unit(ids[0]))
    assert.match(planWave(runDir).summary, /deferred=2 reason=budget_cannot_reserve_critics_and_validation$/)
    advanceState(runDir, 'critic', { critic_kind: 'final-clean' })
    advanceState(runDir, 'mint')
    applyCritic(runDir, critic(), { units: [] })
    writeFindings(runDir)
    assert.deepEqual([gapsOf(runDir), meta(runDir).ending_reason ?? meta(runDir).incomplete_reason], [[], null])
  }
})

await test('units: with a budget for one hunter of two, a declined unit is a gap when that hunter would have had it, and waits like any other when not', () => {
  for (const [name, gap, first, second] of [['a', true, 'deferred', 'in_progress'], ['b', false, 'in_progress', 'planned']]) {
    const { runDir } = seeded(['a', 'b'].map((n, i) => unitInput(n, { canonical_refs: refsOf(n, { subsystem: n }), subsystem: n, priority_class: i + 1 })))
    left(runDir, ONE_HUNTER)
    const units = byName(readLedger(runDir))
    seen(runDir, STEPS.unit(units[name].coverage_id))
    planWave(runDir)
    const { a, b } = byName(readLedger(runDir))
    assert.deepEqual([gapsOf(runDir), a.status, b.status], [gap ? [STEPS.unit(a.coverage_id)] : [], first, second])
  }
})

await test('units: one hunter left for three units, two of them declined: each declined one gives the hunter to the next', () => {
  const { runDir } = seeded(['a', 'b', 'c'].map((n, i) => unitInput(n, { canonical_refs: refsOf(n, { subsystem: n }), subsystem: n, priority_class: i + 1 })))
  left(runDir, ONE_HUNTER)
  const { a, b } = byName(readLedger(runDir))
  seen(runDir, STEPS.unit(a.coverage_id), STEPS.unit(b.coverage_id))
  planWave(runDir)
  assert.deepEqual(Object.values(byName(readLedger(runDir))).map(u => u.status), ['deferred', 'deferred', 'in_progress'])
  assert.equal(gapsOf(runDir).length, 2)
})

await test('the critic and the minter: with the budget gone, that is why hunting stops', () => {
  for (const plan of [dir => stage(['plan', dir]).stdout, dir => { try { planNativeStage(dir); return 'planned' } catch (e) { return e.message } }]) {
    const { runDir } = seeded([unitInput('a')])
    planWave(runDir)
    advanceState(runDir, 'hunt')
    mergeWave(runDir, coverAll(assignments(runDir)))
    left(runDir, 0)
    seen(runDir, STEPS.critic)
    assert.match(plan(runDir), /critic_budget_exhausted/)
    assert.deepEqual([gapsOf(runDir), meta(runDir).incomplete_reason], [[], 'critic_budget_exhausted'])
  }
  const { runDir } = afterWave([unitInput('a')], { profile: 'standard' })
  advanceState(runDir, 'critic', { critic_kind: 'post-wave' })
  writeFileSync(join(runDir, 'critic.json'), JSON.stringify(critic({ missing_units: [gap('elsewhere')] })))
  left(runDir, 0)
  seen(runDir, STEPS.mint)
  assert.match(stage(['plan', runDir]).stdout, /critic_budget_exhausted/)
  assert.deepEqual(gapsOf(runDir), [])
})

await test('reconnaissance: a budget that cannot pay for it is the reason', () => {
  const { runDir } = newInit(['--budget', '40'])
  left(runDir, 3)
  seen(runDir, STEPS.synthesis)
  assert.match(stage(['plan', runDir]).stdout, /^AUDIT: FAIL budget_/m)
  assert.deepEqual(gapsOf(runDir), [])
  assert.match(meta(runDir).incomplete_reason, /^budget_/)
})

await test('candidates: one beyond the budget is unvalidated for the budget; one within it is a gap, and what it would have cost goes to the next', async () => {
  for (const [names, gaps, states] of [
    [['fp-a', 'fp-b'], [STEPS.validate('fp-a'), STEPS.validate('fp-b')], [['fp-a', 'declined by codex'], ['fp-b', 'declined by codex'], ['fp-c', 'pending']]],
    [['fp-c'], [], [['fp-a', 'pending'], ['fp-b', 'validation_budget_exhausted'], ['fp-c', 'validation_budget_exhausted']]],
    [['fp-a'], [STEPS.validate('fp-a')], [['fp-a', 'declined by codex'], ['fp-b', 'pending'], ['fp-c', 'validation_budget_exhausted']]],
  ]) {
    const { runDir } = toValidate(DEFS)
    left(runDir, 2)   // one candidate, with a final check to come
    seen(runDir, ...names.map(STEPS.validate))
    assert.equal(stage(['plan', runDir]).status, 0)
    assert.deepEqual([gapsOf(runDir), decisions(runDir).entries.map(e => [e.fingerprint, e.unresolved ?? e.state])], [gaps, states])
  }
})

await test('final checks: the same for records', async () => {
  for (const [name, gaps, states] of [
    ['fp-c', [], ['pending', 'validation_budget_exhausted', 'validation_budget_exhausted']],
    ['fp-a', [STEPS.verify('fp-a')], ['declined by codex', 'pending', 'validation_budget_exhausted']],
  ]) {
    const { runDir } = await atVerify(DEFS)
    left(runDir, 1)
    seen(runDir, STEPS.verify(name))
    assert.equal(stage(['plan', runDir]).status, 0)
    assert.deepEqual([gapsOf(runDir), decisions(runDir).entries.map(e => e.phase5.reason ?? e.phase5.state)], [gaps, states])
  }
})

await test('quick has one wave: a hunter held back for one of its units leaves the others deferred, for that reason and not as what the critic left', () => {
  const { runDir } = seeded(['a', 'b'].map(name => unitInput(name, { canonical_refs: refsOf(name, { subsystem: 'shared' }), subsystem: 'shared' })))
  asProfile(runDir, 'quick')
  planWave(runDir)
  advanceState(runDir, 'hunt')
  const [hunter, ids] = Object.entries(assignments(runDir))[0]
  assert.equal(ids.length, 2, 'one hunter has both')
  const { a } = byName(readLedger(runDir))
  seen(runDir, STEPS.unit(a.coverage_id))
  assert.match(mergeWave(runDir, { [hunter]: null }).summary, /merged=0 failed=0 deferred=2/)
  advanceState(runDir, 'critic', { critic_kind: 'post-wave' })
  advanceState(runDir, 'mint')
  applyCritic(runDir, critic(), { units: [] })
  assert.deepEqual(byName(readLedger(runDir)).b.unresolved, ['no result from its hunter, which also had a unit declined by codex']   /* true of a hunter that was not sent and of one that failed */)
  assert.deepEqual([gapsOf(runDir), byName(readLedger(runDir)).b.status], [[STEPS.unit(a.coverage_id)], 'deferred'])
})
