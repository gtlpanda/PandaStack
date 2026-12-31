// A researcher whose area this run has an answer for, from a round that was refused because another researcher failed, and whose step is then seen declined in another audit of the same commit.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { buildReports, reportContext } from '../skills/security-audit/audit-report.mjs'
import { STEPS, readDeclined, recordKnown } from '../skills/security-audit/declined-steps.mjs'
import { listStages } from '../skills/security-audit/audit-stage.mjs'
import { readJsonFile } from './ledger-fixtures.mjs'
import { RESEARCH, newInit, runStage, stage } from './stage-fixtures.mjs'
import { meta } from './audit-fixtures.mjs'
import { next } from './verdict-fixtures.mjs'

const AREAS = ['1a', '1b', '1c', '1d']
const seen = (runDir, ...areas) => recordKnown(runDir, { provider: 'codex', own: [], known: areas.map(STEPS.recon), unreadable: [] })
// One round: what each researcher returns, by area.
const round = (runDir, answers) => runStage(runDir, { 'audit-researcher': AREAS.filter(id => id in answers).map(id => () => (typeof answers[id] === 'function' ? answers[id]() : answers[id])) })
const factsOf = runDir => Object.fromEntries(readJsonFile(runDir, 'recon-facts.json').facts.map(f => [f.agent, f.items.map(i => i.text)]))
const { agent: ignored, ...ANSWER } = RESEARCH('x')
const answered = text => ({ ...ANSWER, items: [{ text, refs: ['src/app.js:1'] }] })
const GHOST = { ...ANSWER, items: [{ text: 'from a file that is not there', refs: ['src/ghost.js:1'] }] }
const FIRST = { '1a': null, '1b': answered('first b'), '1c': answered('first c'), '1d': answered('first d') }

await test('declined while the next round runs, before its researcher was sent: the round is settled with the earlier answer, and nothing is missing', async () => {
  const { runDir } = newInit()
  assert.match((await round(runDir, FIRST)).apply.stdout, /recon facts escalated/)
  const second = await round(runDir, { '1a': () => { seen(runDir, '1b'); return answered('second a') }, '1b': null, '1c': answered('second c'), '1d': answered('second d') })
  assert.equal(second.apply.status, 0, second.apply.stdout)
  assert.deepEqual(factsOf(runDir), { '1a': ['second a'], '1b': ['first b'], '1c': ['second c'], '1d': ['second d'] })
  assert.deepEqual(readDeclined(runDir).gaps, [])
})

await test('declined before the next round is planned: its researcher is not asked, its answer is used, and nothing is missing', async () => {
  const { runDir } = newInit()
  await round(runDir, FIRST)
  seen(runDir, '1b')
  const second = await round(runDir, { '1a': answered('second a'), '1c': answered('second c'), '1d': answered('second d') })
  assert.equal(second.ran.calls.length, 3)
  assert.equal(second.apply.status, 0, second.apply.stdout)
  assert.deepEqual(factsOf(runDir), { '1a': ['second a'], '1b': ['first b'], '1c': ['second c'], '1d': ['second d'] })
  assert.deepEqual(readDeclined(runDir).gaps, [])
})

await test('the next round is refused too: the area that was skipped in it still has the answer of the first', async () => {
  const { runDir } = newInit()
  await round(runDir, FIRST)
  seen(runDir, '1b')
  await round(runDir, { '1a': null, '1c': answered('second c'), '1d': answered('second d') })
  const third = await round(runDir, { '1a': answered('third a'), '1c': answered('third c'), '1d': answered('third d') })
  assert.equal(third.apply.status, 0, third.apply.stdout)
  assert.deepEqual(factsOf(runDir)['1b'], ['first b'])
  assert.deepEqual(readDeclined(runDir).gaps, [])
})

await test('a later round that answers the area with no fact that holds does not replace the good answer of an earlier one', async () => {
  const { runDir } = newInit()
  await round(runDir, FIRST)
  await round(runDir, { ...FIRST, '1b': GHOST })
  seen(runDir, '1b')
  const third = await round(runDir, { '1a': answered('third a'), '1c': answered('third c'), '1d': answered('third d') })
  assert.equal(third.apply.status, 0, third.apply.stdout)
  assert.deepEqual([factsOf(runDir)['1b'], readDeclined(runDir).gaps], [['first b'], []])
})

await test('a saved round that is not what the workflow returns has no answers in it, and stops nothing', async () => {
  for (const facts of [[{ agent: '1b' }, null, 7], 'none', undefined]) {
    const { runDir } = newInit()
    await round(runDir, FIRST)
    const file = join(listStages(runDir)[0].dir, 'result.json')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), results: { part: 'facts', facts } }))
    const spent = meta(runDir).agents_spent
    assert.match((await round(runDir, FIRST)).apply.stdout, /recon facts escalated/)   // no decline known, as in a run on Claude
    assert.equal(meta(runDir).agents_spent, spent + 4)
    seen(runDir, '1b')
    assert.equal(stage(['plan', runDir]).status, 0)
  }
})

await test('an earlier answer of which no fact holds is no answer: the area is a gap, and with no other the run ends with its report', async () => {
  const { runDir } = newInit()
  await round(runDir, { '1a': null, '1b': GHOST, '1c': GHOST, '1d': GHOST })
  seen(runDir, ...AREAS)
  assert.match(stage(['plan', runDir]).stdout, /every reconnaissance researcher was declined by codex at this commit/)
  assert.deepEqual(readDeclined(runDir).gaps, AREAS.map(STEPS.recon))
  assert.deepEqual([meta(runDir).incomplete_reason, /^NEXT: report/.test(next(runDir))], ['provider_declined', true])
})

await test('the repeat of an area this run has an answer for is declined to this run itself: a gap, and the report says that the first answer is used', async () => {
  const { runDir } = newInit()
  await round(runDir, FIRST)
  const own = () => recordKnown(runDir, { provider: 'codex', own: [STEPS.recon('1b')], known: [], unreadable: [] })
  const second = await round(runDir, { '1a': () => { own(); return answered('second a') }, '1b': null, '1c': answered('second c'), '1d': answered('second d') })
  assert.equal(second.apply.status, 0, second.apply.stdout)
  assert.deepEqual([factsOf(runDir)['1b'], readDeclined(runDir).gaps], [['first b'], [STEPS.recon('1b')]])
  const text = () => buildReports(reportContext(runDir), { findings: null, ledger: null })['REPORT.md']
  assert.match(text(), /^- reconnaissance area `1b`, asked a second time: what it answered the first time is used$/m)
  writeFileSync(join(runDir, 'recon-facts.json'), JSON.stringify({ version: 1, facts: AREAS.map(agent => ({ agent, items: [], limits: [] })) }))
  assert.match(text(), /^- reconnaissance area `1b`$/m, 'an area without a fact is only named')
})
