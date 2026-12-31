// A step the provider declined, in whole native audits on the fake `codex`: it is a named gap, the other work goes on, the run ends incomplete with its reports, and the step is not sent
// again at that commit, neither on resume nor by a new audit. One case per kind of step before validation; native-declined-verdicts.test.mjs has the verifiers. No model is called.
import assert from 'node:assert/strict'
import { test, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { declinedAudit, reportOf } from './native-fake-audit.mjs'
import { meta } from './audit-fixtures.mjs'
import { readJsonFile, readLedger } from './ledger-fixtures.mjs'

const BY = 'declined by codex'
const gapsOf = dir => readJsonFile(dir, 'declined.json').gaps
const linux = { skip: NO_LINUX_STORES }

await test('a declined researcher: the other three areas are used, the area is a gap, and no later audit asks for it', linux, async () => {
  const { first, second } = await declinedAudit('d-area', '^recon-1b$')
  assert.deepEqual(gapsOf(first.dir), ['recon:1b'])
  assert.deepEqual(first.sent.filter(l => l.startsWith('recon-')).sort(), ['recon-1a', 'recon-1b', 'recon-1c', 'recon-1d'], 'the other three are not asked twice')
  const facts = readJsonFile(first.dir, 'recon-facts.json').facts
  assert.deepEqual(facts.map(f => [f.agent, f.items.length > 0]), [['1a', true], ['1b', false], ['1c', true], ['1d', true]])
  assert.deepEqual(facts[1].limits, [`This area was not researched: ${BY}.`])
  assert.match(reportOf(first.dir), /reconnaissance area `1b`/)
  assert.deepEqual(second.sent.filter(l => l.startsWith('recon-')).sort(), ['recon-1a', 'recon-1c', 'recon-1d'])
  assert.deepEqual(gapsOf(second.dir), ['recon:1b'])
})

await test('every researcher declined: nothing can be hunted; the run ends with its report, and a new audit says so before any call', linux, async () => {
  const { first, second } = await declinedAudit('d-areas', '^recon-')
  assert.equal(first.sent.length, 4)
  assert.equal(second.sent.length, 0)
  assert.match(second.lines.join('\n'), /every reconnaissance researcher was declined by codex at this commit and is not asked again/)
})

await test('a declined synthesizer: the same, and a new audit does not spend the researchers either', linux, async () => {
  const { first, second } = await declinedAudit('d-synth', '^synth-recon$')
  assert.deepEqual(gapsOf(first.dir), ['synthesis'])
  assert.equal(second.sent.length, 0)
  assert.match(reportOf(second.dir), /the synthesis of the coverage units: nothing could be hunted without it/)
})

await test('a declined hunter: every unit it was given is deferred at once as declined, the other units are hunted, and no later audit hunts it', linux, async () => {
  const { first, second } = await declinedAudit('d-hunter', '^h1-01$')
  const declined = readLedger(first.dir).filter(u => u.unresolved.includes(BY))
  assert.ok(declined.length > 0 && declined.every(u => u.status === 'deferred' && !u.failed_attempts), 'a gap, not a failed hunter')
  assert.deepEqual(gapsOf(first.dir).sort(), declined.map(u => `unit:${u.coverage_id}`).sort())
  assert.ok(!JSON.stringify(readLedger(first.dir)).includes('hunter_result_invalid_twice'))
  assert.ok(first.sent.includes('h1-02') && first.sent.some(l => /^v\d/.test(l)), 'the other work went on')
  assert.match(reportOf(first.dir), /- the hunt of /)
  assert.doesNotMatch(reportOf(first.dir), /a second time/, 'nobody hunted it')
  const again = readLedger(second.dir).filter(u => declined.some(d => d.coverage_id === u.coverage_id))
  assert.equal(again.length, declined.length)
  for (const u of again) assert.deepEqual([u.status, u.unresolved, u.agent_id, u.last_assignment], ['deferred', [BY], null, undefined], 'left out before a hunter is planned')
})

await test('every hunter declined, in the first wave or in all: no unit is hunted again, and a new audit goes on without a hunter to hunt with', linux, async () => {
  for (const [name, decline] of [['first', '^h1-'], ['all', '^h\\d']]) {
    const { first, second } = await declinedAudit(`d-hunters-${name}`, decline)
    const wave1 = first.sent.filter(l => l.startsWith('h1-'))
    assert.equal(wave1.length, 3)
    assert.ok(gapsOf(first.dir).length >= 4, 'every unit of the first wave')
    assert.ok(!JSON.stringify(readLedger(first.dir)).includes('hunter_result_invalid_twice'))
    const known = gapsOf(first.dir)
    for (const u of readLedger(second.dir)) if (known.includes(`unit:${u.coverage_id}`)) assert.deepEqual([u.status, u.last_assignment], ['deferred', undefined])
    assert.ok(second.sent.some(l => /^cf?\d/.test(l)), 'the critic still looks at what is there')
  }
})

await test('a declined critic: hunting stops, what was found is still validated and verified', linux, async () => {
  const { first, second } = await declinedAudit('d-critic', '^c1$')
  assert.deepEqual(gapsOf(first.dir), ['critic'])
  for (const run of [first, second]) {
    assert.equal(run.sent.filter(l => /^cf?\d/.test(l)).length, run === first ? 1 : 0)
    assert.ok(run.sent.some(l => /^v\d/.test(l)) && run.sent.some(l => /^r\d/.test(l)))
    assert.ok(!run.sent.some(l => l.startsWith('h2-')))
  }
  assert.match(reportOf(first.dir), /the coverage critic: hunting stopped there/)
})

await test('a declined minter: the same', linux, async () => {
  const { first, second } = await declinedAudit('d-mint', '^synth-mint1$')
  assert.deepEqual(gapsOf(first.dir), ['mint'])
  assert.ok(first.sent.some(l => /^r\d/.test(l)))
  assert.ok(second.sent.includes('c1') && !second.sent.some(l => l.startsWith('synth-mint')) && second.sent.some(l => /^r\d/.test(l)))
})

await test('the run that declined nothing has no gap and is complete', linux, async () => {
  const { fakeAudit } = await import('./native-fake-audit.mjs')
  const run = await fakeAudit('d-none').run()
  assert.equal(run.code, 0, run.lines.join('\n'))
  assert.equal(meta(run.dir).run_status, 'complete')
  assert.deepEqual(readJsonFile(run.dir, 'declined.json'), { version: 1, provider: 'codex', known: [], gaps: [], unreadable: [] })
  assert.doesNotMatch(reportOf(run.dir), /[Dd]eclined/)
})
