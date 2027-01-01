// native-mint-feedback-deleted.test.mjs - a damaged mint-feedback.json is refused with the advice to delete it, which forgets the refused attempts. A native run that follows the advice goes on:
// the minter's result the ledger refused is settled (its native receipt says so), so the next plan sends a new minter.
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { mergeWave, planWave } from '../skills/security-audit/audit-ledger.mjs'
import { loadRun, nextStep } from '../skills/security-audit/audit-run.mjs'
import { applyStage, completedStageRejection, criticsOf, planNativeStage, planStage, recordNativeApplication } from '../skills/security-audit/audit-stage.mjs'
import { assignments, coverAll, seeded, unitInput } from './ledger-fixtures.mjs'
import { critic, gap } from './profile-support.mjs'
import { stageDirs } from './stage-fixtures.mjs'

const LATE = gap('late', { starting_paths: ['src/app.js'], selected_companion_blocks: [], excluded_blocks: [] })
const thrownBy = fn => { try { fn() } catch (e) { return e } return null }
function applyResult(runDir, plan, results, budgetSpent) {
  writeFileSync(plan.returned, JSON.stringify({ status: 'done', reason: 'ok', stage: plan.step, history: [], results: { part: plan.part, ...results }, budgetSpent }))
  return applyStage(runDir, plan.returned)
}
// A run whose first wave is hunted and whose critic found one missing unit: the minter is next.
function atMint() {
  const { runDir } = seeded([unitInput('a')], { args: ['--budget', '60'] })
  planWave(runDir)
  const got = coverAll(assignments(runDir))
  applyResult(runDir, planStage(runDir), { hunters: got }, Object.keys(got).length)
  mergeWave(runDir, got)
  const { kind, wave } = nextStep(loadRun(runDir))
  applyResult(runDir, planStage(runDir), { kind, id: `c${wave}`, critic: critic({ missing_units: [LATE] }) }, 1)
  assert.equal(nextStep(loadRun(runDir)).step, 'mint')
  return runDir
}

await test('a native run whose damaged mint-feedback.json is deleted, as its refusal advises, plans a new minter', () => {
  const runDir = atMint(), feedback = join(runDir, 'mint-feedback.json')
  // The first minter returns more units than it was asked for; what follows its refusal is what runNativeAuditStage does with one.
  const first = planNativeStage(runDir)
  const rejected = thrownBy(() => applyResult(runDir, first, { units: [unitInput('a'), unitInput('late'), unitInput('b')] }, 1))
  assert.equal(completedStageRejection(rejected), 'semantic', String(rejected))
  assert.match(rejected.message, /attempt 1 of 2/)
  recordNativeApplication(first, 'rejected')
  assert.equal(JSON.parse(readFileSync(feedback, 'utf8')).attempts.length, 1)

  writeFileSync(feedback, '{}')
  assert.match(String(thrownBy(() => planNativeStage(runDir))?.message), /mint-feedback\.json is not what apply wrote .*delete it to forget the refused attempts/)
  rmSync(feedback)
  const minted = () => criticsOf(runDir, loadRun(runDir).meta).last.minted, receipt = join(first.stage.dir, 'native-application.json'), saved = readFileSync(receipt, 'utf8')
  assert.equal(minted(), null, 'the report does not count the units of a refused result as made')
  // Only a receipt that says so for this very result settles it: any other one leaves the saved result unfinished, and is never read as an error here.
  for (const other of ['{', '[]', saved.replace('"rejected"', '"applied"'), saved.replace(/("result_sha256": ")[0-9a-f]{64}/, `$1${'0'.repeat(64)}`)]) {
    assert.notEqual(other, saved)
    writeFileSync(receipt, other)
    assert.equal(minted(), first.stage.name, other)
  }
  writeFileSync(receipt, saved)

  const before = stageDirs(runDir)
  let second = null
  const refused = thrownBy(() => { second = planNativeStage(runDir) })
  assert.equal(refused, null, `a native run cannot plan a new minter after mint-feedback.json was deleted as advised: ${refused?.message}`)
  assert.deepEqual([second.step, second.captured], ['mint', false])
  assert.deepEqual(stageDirs(runDir), [...before, second.stage.name])
})
