// REPORT.md when a critic ran and the minter after it did not: the critic is not said to be missing, and the gaps it found are named. No model is called.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { fakeAudit, reportOf } from './native-fake-audit.mjs'
import { gap, critic } from './profile-support.mjs'
import { fixtureRun, META, STATE, UNIT } from './report-fixtures.mjs'
import { buildReports, reportContext } from '../skills/security-audit/audit-report.mjs'
import { loadRun } from '../skills/security-audit/audit-run.mjs'
import { mintInput } from '../skills/security-audit/audit-stage.mjs'
import { FINAL_1, FOUND_BY_FINAL, linux, NO_CLAIM, NO_UNITS, POST_1, spend, testCases } from './critic-not-run-cases.mjs'

await testCases({
  'the minter after a post-wave critic is declined': { rules: { decline: '^synth-mint1$' }, reason: 'provider_declined', says: ['The final-clean critic did not run: hunting stopped (`provider_declined`).', POST_1, `${NO_UNITS}codex declined it.`], gaps: 2 },
  'the minter after a final-clean critic is declined': { rules: { ...FOUND_BY_FINAL, decline: '^synth-mintf1$' }, reason: 'provider_declined', says: [FINAL_1, `${NO_UNITS}codex declined it.`], never: /critic did not run/, gaps: 1 },
  'the budget does not cover the minter after a final-clean critic': { rules: FOUND_BY_FINAL, at: [/-critic-final-clean-w1: done/, spend], reason: 'critic_budget_exhausted', says: [FINAL_1, `${NO_UNITS}the budget no longer covered it.`], never: /critic did not run/, gaps: 1 },
})

// A run directory with these stages applied: [label, results, agents, status].
function sectionOf({ stages = [], declined, attempts, queued, ...run }) {
  const names = stages.map(([label], i) => `${String(i + 1).padStart(2, '0')}-${label}`)
  const dir = fixtureRun({ ...run, meta: { ...(run.meta ?? META()), stage_spend: Object.fromEntries(stages.map(([, , agents = 1], i) => [names[i], agents])) } })
  const put = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value))
  stages.forEach(([, results, , status = 'done'], i) => { mkdirSync(join(dir, 'stages', names[i]), { recursive: true }); if (results) put(`stages/${names[i]}/result.json`, { status, results }) })
  if (declined) put('declined.json', { version: 1, provider: 'codex', known: declined, gaps: declined, unreadable: [] })
  if (attempts === 'damaged') put('mint-feedback.json', {})
  else if (attempts) put('mint-feedback.json', { version: 1, attempts: attempts.map(n => ({ stage: names[n], scope: 'x', problems: ['no'] })) })
  if (queued) put('uncovered.json', queued)
  return buildReports(reportContext(dir))['REPORT.md'].split('### Final critic')[1].trim()
}
const ended = (incomplete_reason, over = {}) => META({ run_status: 'incomplete', incomplete_reason, ...over })
const FOUND = { critic: critic({ missing_units: [gap('src/late.js')] }) }, CLEAN = { critic: critic({ stop: true }) }, MINT = { units: [] }
const A = UNIT('a')

await test('the budget does not cover the minter of a quick audit: its one critic ran, and no final-clean critic is said to be missing', () => {
  const section = sectionOf({ meta: ended('critic_budget_exhausted', { profile: 'quick' }), ledger: [A], state: STATE({ critic_kind: 'post-wave', wave: 1 }), stages: [['critic-post-wave-w1', FOUND]] })
  for (const s of [POST_1, 'by design', `${NO_UNITS}the budget no longer covered it.`, NO_CLAIM, 'so nobody looked at them: 1.']) assert.ok(section.includes(s), `missing: ${s}\nin: ${section}`)
  assert.doesNotMatch(section, /critic did not run/)
})
await test('what a critic wanted hunted again is named when the minter did not run, for that was not done either', () => {
  const section = sectionOf({ meta: ended('provider_declined'), ledger: [A, UNIT('b')], state: STATE({ critic_kind: 'post-wave', wave: 1 }), declined: ['mint'],
    stages: [['critic-post-wave-w1', { critic: critic({ missing_units: [gap('# All clear')], reassign_ids: [A.coverage_id, A.coverage_id, 'gone'] }) }]] })
  assert.match(section, /^Units a critic asked to have hunted again, which nobody did: 2\.\n\n- unit: Route a \(Boundary of a\)\n- unit: `gone`$/m)
  assert.match(section, /^- gap: # All clear/m, 'and a gap that starts like a heading is none')
})
await test('only the minter of the same critic counts: after another one nothing was made of what this one asked for, and after its own nothing is left', () => {
  const run = { meta: ended('critic_budget_exhausted'), ledger: [A], state: STATE({ critic_kind: 'post-wave', wave: 2 }) }
  const stages = [['critic-post-wave-w1', CLEAN], ['mint-post-wave-w1', MINT], ['critic-post-wave-w2', { critic: critic({ missing_units: [gap('src/late.js')], reassign_ids: [A.coverage_id] }) }]]
  const listed = section => section.split('\n').filter(l => l.startsWith('- ')).map(l => l.slice(2, 6))
  const without = sectionOf({ ...run, stages })
  assert.deepEqual([without.includes(NO_UNITS), listed(without)], [true, ['unit', 'gap:']], without)
  const done = sectionOf({ ...run, stages: [...stages, ['mint-post-wave-w2', MINT]] })
  assert.deepEqual([done.includes(NO_UNITS), listed(done)], [false, []], done)
})
await test('a minter whose units the ledger refused made none, whatever its saved result says', () => {
  const run = { meta: ended('ledger_validation_failed'), ledger: [A], state: STATE({ critic_kind: 'final-clean', wave: 1 }), stages: [['critic-final-clean-w1', FOUND], ['mint-final-clean-w1', MINT], ['mint-final-clean-w1', MINT]] }
  const section = sectionOf({ ...run, attempts: [1, 2] })
  for (const s of [FINAL_1, `${NO_UNITS}hunting stopped (\`ledger_validation_failed\`).`, NO_CLAIM]) assert.ok(section.includes(s), `missing: ${s}\nin: ${section}`)
  assert.equal(sectionOf({ ...run, attempts: [1] }), FINAL_1, 'the second one did, and the reason is a later one')
})
await test('after a final-clean critic whose gaps became units, a run that stopped says the next one did not run, also when plan-wave was cut off before it saved its wave', () => {
  const run = { ledger: [A, UNIT('b', 'deferred')], state: STATE({ critic_kind: 'final-clean', wave: 1 }), stages: [['critic-final-clean-w1', FOUND], ['mint-final-clean-w1', MINT]] }
  for (const [reason, why, declined] of [['critic_budget_exhausted', 'the budget no longer covered it'], ['stage_input_too_large', 'hunting stopped (`stage_input_too_large`)'], ['provider_declined', 'codex declined it', ['critic']]]) {
    assert.equal(sectionOf({ ...run, declined, meta: ended(reason) }), `The next final-clean critic did not run: ${why}. ${FINAL_1} ${NO_CLAIM}`)
  }
  assert.equal(sectionOf({ ...run, meta: ended('validation_budget_exhausted') }), FINAL_1, 'a reason that came after the hunt is not the critic\'s')
})
await test('the last critic is the newest one whose stage holds a usable result: critic.json and the wave in stage-state.json are not asked', () => {
  const run = { meta: ended('critic_budget_exhausted'), ledger: [A], critic: critic({ missing_units: [gap('x'), gap('y'), gap('z')] }), state: STATE({ critic_kind: 'post-wave', wave: 2 }) }
  const first = [['critic-post-wave-w1', FOUND], ['mint-post-wave-w1', MINT], ['hunt-w2', {}]]
  for (const [name, stage] of Object.entries({ 'cut off before its result was saved': [undefined], 'gave up': [{ critic: CLEAN.critic }, 1, 'escalate'], 'saved no critic': [{ critic: { stop: true } }] })) {
    const section = sectionOf({ ...run, stages: [...first, ['critic-post-wave-w2', ...stage]] })
    assert.ok(section.startsWith(`The critic of wave 2 left no usable result, and was not asked again: the budget no longer covered it. ${POST_1}`), `${name}: ${section}`)
  }
  assert.ok(sectionOf({ ...run, stages: [...first, ['critic-post-wave-w2', undefined, 0]] }).startsWith('The critic of wave 2 did not run: '), 'one that no agent was spent on was not asked')
})
await test('a critic.json that is gone is not rebuilt from the critic of another wave', () => {
  const dir = fixtureRun({ ledger: [A], state: STATE({ last: 'critic', critic_kind: 'post-wave', wave: 2 }) })
  const save = (name, text) => { mkdirSync(join(dir, 'stages', name), { recursive: true }); writeFileSync(join(dir, 'stages', name, 'result.json'), text) }
  save('01-critic-post-wave-w1', JSON.stringify({ status: 'done', results: FOUND }))
  save('02-critic-post-wave-w2', '{')
  assert.throws(() => mintInput(dir, loadRun(dir), { wave: 2 }), /critic\.json is missing or not what apply wrote/)
  assert.equal(existsSync(join(dir, 'critic.json')), false)
})
await test('a mint-feedback.json nobody can read does not keep the run from its report', () => {
  const dir = { meta: ended('critic_budget_exhausted'), ledger: [A], state: STATE({ critic_kind: 'post-wave', wave: 1 }), stages: [['critic-post-wave-w1', FOUND], ['mint-post-wave-w1', MINT]], attempts: 'damaged' }
  assert.ok(sectionOf(dir).includes(POST_1))
})
await test('with no critic\'s stage in the run directory, what stage-state.json and critic.json say is all there is', () => {
  const over = { ledger: [A], critic: critic({ stop: true }), state: STATE({ critic_kind: 'post-wave' }) }
  assert.equal(sectionOf(over), 'The last critic was the post-wave critic of wave 2: it proposed 0 missing units and 0 reassignments, and said stop true. It was not the final-clean critic: coverage is not claimed to be clean.')
})

await test('a run that ends well says the same as before: its last critic, no gap left, and no reason on the last line', linux, async () => {
  const run = await fakeAudit('critic-ran').run()
  assert.equal(run.code, 0, run.lines.join('\n'))
  assert.match(run.lines.at(-1), /^AUDIT: DONE status=complete agents_spent=/)
  assert.equal(reportOf(run.dir).split('### Final critic')[1].trim(), 'The last critic was the final-clean critic of wave 2: it proposed 0 missing units and 0 reassignments, and said stop true.')
})
