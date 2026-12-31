// minter-saved-not-applied.test.mjs - a session that ends after it saved the minter's result and before it saved the step. Planned again, the stage would pay for the same work twice, and with
// the budget gone it stopped the hunt while the report counted the units as made. So the planner says to apply the saved result again, and nothing is lost.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { applyCritic, mergeWave, planWave } from '../skills/security-audit/audit-ledger.mjs'
import { loadRun, nextStep, recordSpend } from '../skills/security-audit/audit-run.mjs'
import { applyStage, criticsOf, planStage } from '../skills/security-audit/audit-stage.mjs'
import { meta } from './audit-fixtures.mjs'
import { assignments, coverAll, readJsonFile, readLedger, seeded, unitInput } from './ledger-fixtures.mjs'
import { critic, gap } from './profile-support.mjs'
import { stage, stageDirs } from './stage-fixtures.mjs'

const BUDGET = 60, LATE = gap('late', { starting_paths: ['src/app.js'], selected_companion_blocks: [], excluded_blocks: [] })
const step = runDir => nextStep(loadRun(runDir))
function apply(runDir, part, results, budgetSpent) {
  const plan = planStage(runDir), file = join(runDir, 'returned.json')
  writeFileSync(file, JSON.stringify({ status: 'done', reason: 'ok', stage: plan.step, history: [], results: { part, ...results }, budgetSpent }))
  return applyStage(runDir, file)
}
function hunted() {
  const { runDir } = seeded([unitInput('a')], { args: ['--budget', String(BUDGET)] })
  planWave(runDir)
  const got = coverAll(assignments(runDir))
  apply(runDir, 'hunt', { hunters: got }, Object.keys(got).length)
  mergeWave(runDir, got)
  return runDir
}
function criticised(runDir, answer) {
  const { kind, wave } = step(runDir)
  apply(runDir, 'critic', { kind, id: `${kind === 'post-wave' ? 'c' : 'cf'}${wave}`, critic: answer }, 1)
}
const applyMinted = runDir => applyCritic(runDir, readJsonFile(runDir, 'critic.json'), readJsonFile(runDir, 'mint.json'))
// The minter's result is saved, and the step cannot be: writeJson goes through `<file>.tmp`, and a directory of that name makes it fail.
function mintCutOff(runDir, units) {
  const blocker = join(runDir, 'stage-state.json.tmp')
  mkdirSync(blocker)
  try { assert.throws(() => apply(runDir, 'mint', { units }, 1), /EISDIR/) } finally { rmdirSync(blocker) }
  return stageDirs(runDir).at(-1)
}

for (const kind of ['post-wave', 'final-clean']) {
  await test(`after a ${kind} critic: the saved result is to be applied again, whatever is left of the budget, and its units are hunted`, () => {
    const runDir = hunted()
    if (kind === 'final-clean') { criticised(runDir, critic({ stop: true })); apply(runDir, 'mint', { units: [] }, 0); applyMinted(runDir) }
    criticised(runDir, critic({ missing_units: [LATE] }))
    assert.equal(step(runDir).kind ?? kind, kind)
    const saved = mintCutOff(runDir, [unitInput('late')]), stages = stageDirs(runDir)
    recordSpend(runDir, 'earlier', BUDGET - meta(runDir).agents_spent)
    const again = stage(['plan', runDir]), result = join(runDir, 'stages', saved, 'result.json')
    assert.equal(again.status, 1, again.stdout)
    assert.ok(again.stdout.includes(`${saved} has a saved result that was not finished: apply it again with audit-stage.mjs apply ${runDir} ${result}`), again.stdout)
    assert.deepEqual([stageDirs(runDir), meta(runDir).run_status, step(runDir).step], [stages, 'in_progress', 'mint'], 'nothing was planned and the hunt was not stopped')
    const spent = meta(runDir).agents_spent
    applyStage(runDir, result)
    applyMinted(runDir)
    assert.deepEqual([readLedger(runDir).map(u => u.status), meta(runDir).agents_spent], [['covered', 'planned'], spent])
  })
}

await test('a minter whose units the ledger refused is planned again, and so is one that has no result', () => {
  const runDir = hunted()
  criticised(runDir, critic({ missing_units: [LATE] }))
  planStage(runDir)
  assert.throws(() => apply(runDir, 'mint', { units: [unitInput('a'), unitInput('late'), unitInput('b')] }, 1))
  assert.equal(JSON.parse(readFileSync(join(runDir, 'stages', stageDirs(runDir).at(-1), 'result.json'), 'utf8')).status, 'done')
  assert.equal(planStage(runDir).step, 'mint')
})

// `apply` takes the newest stage only, so a saved result that a later stage has come after cannot be applied any more: such a run is planned again, as before.
// A planner that did not look at saved results planned such a stage; here the first result is unreadable while the next one is planned.
function planAnother(runDir, saved, next = planStage) {
  const result = join(runDir, 'stages', saved, 'result.json'), kept = readFileSync(result)
  writeFileSync(result, '{}')
  try { next(runDir) } finally { writeFileSync(result, kept) }
  const newest = stageDirs(runDir).at(-1)
  assert.notEqual(newest, saved)
  return newest
}
const escalate = runDir => {
  const plan = planStage(runDir), file = join(runDir, 'returned.json')
  writeFileSync(file, JSON.stringify({ status: 'escalate', reason: 'no usable answer', stage: plan.step, history: [], results: {}, budgetSpent: 1 }))
  assert.throws(() => applyStage(runDir, file), /escalated/)
}
await test('a saved result with a newer minter stage after it does not hold the run: it is planned again', () => {
  for (const later of [planStage, escalate]) {
    const runDir = hunted()
    criticised(runDir, critic({ missing_units: [LATE] }))
    planAnother(runDir, mintCutOff(runDir, [unitInput('late')]), later)
    assert.equal(criticsOf(runDir, meta(runDir)).last.minted, null, 'the report must not count the units as made: the newer minter gave none')
    assert.equal(planStage(runDir).step, 'mint', later.name)
    apply(runDir, 'mint', { units: [unitInput('late')] }, 1)
    applyMinted(runDir)
    assert.deepEqual(readLedger(runDir).map(u => u.status), ['covered', 'planned'], later.name)
  }
})
await test('the finished minter of the critic before does not hold a run whose own critic stage is gone', () => {
  const runDir = hunted()
  criticised(runDir, critic({ stop: true })); apply(runDir, 'mint', { units: [] }, 0); applyMinted(runDir)
  criticised(runDir, critic({ missing_units: [LATE] }))
  renameSync(join(runDir, 'stages', stageDirs(runDir).at(-1)), join(runDir, 'lost-critic'))
  assert.match(stageDirs(runDir).at(-1), /-mint-post-wave-w1$/)
  assert.equal(planStage(runDir).step, 'mint')
  assert.match(stageDirs(runDir).at(-1), /-mint-final-clean-w1$/)
  assert.equal(planStage(runDir).step, 'mint', 'and once more, before it has a result')
})
await test('of two saved results the newer one is the one to apply', () => {
  const runDir = hunted()
  criticised(runDir, critic({ missing_units: [LATE] }))
  const first = mintCutOff(runDir, [unitInput('late')]), second = planAnother(runDir, first)
  writeFileSync(join(runDir, 'stages', second, 'result.json'), readFileSync(join(runDir, 'stages', first, 'result.json')))
  assert.throws(() => planStage(runDir), e => e.message.startsWith(`${second} has a saved result that was not finished`))
})
await test('the skill tells the session to run the command that refusal names', () => {
  const skill = readFileSync(new URL('../skills/security-audit/SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /^\| `plan` fails with "has a saved result that was not finished" \| Run the `apply` command it names, then ask `next`\./m)
})
