// A decline that this audit learns from another one only midway, in whole native audits on the fake `codex`: it holds back work that is not done and nothing else, and where a gate settles it,
// the run goes on to its report. No model is called.
import assert from 'node:assert/strict'
import { test, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { meta } from './audit-fixtures.mjs'
import { readJsonFile, readLedger } from './ledger-fixtures.mjs'
import { fakeAudit, reportOf, seenElsewhere } from './native-fake-audit.mjs'
import { STEPS } from '../skills/security-audit/declined-steps.mjs'

const linux = { skip: NO_LINUX_STORES }
const AREAS = ['1a', '1b', '1c', '1d'].map(STEPS.recon)
const units = dir => readLedger(dir).map(u => STEPS.unit(u.coverage_id))
const candidates = (dir, step) => readJsonFile(dir, 'candidates.json').map(c => step(c.fingerprint))
const gapsOf = dir => readJsonFile(dir, 'declined.json').gaps

// The line that says a stage is behind the run, and what of it is then seen declined.
const BEHIND = [
  [/-recon-facts: done/, () => AREAS],
  [/-recon-synthesize: done/, () => [STEPS.synthesis]],
  [/-hunt-w\d+: done/, units],                                                 // answered, and not merged yet
  [/-mint-final-clean-w\d+: done/, () => [STEPS.critic, STEPS.mint]],
  [/-consolidate: done/, () => [STEPS.consolidate]],
  [/-validate-r\d+: done/, dir => candidates(dir, STEPS.validate)],
  [/-verify-r\d+: done/, dir => [...candidates(dir, STEPS.verify), ...candidates(dir, STEPS.replacement)]],
]
await test('every step is seen declined elsewhere right after this run has done it: nothing is missing, the run is complete and the report names no decline', linux, async () => {
  const at = new Set()
  const run = await fakeAudit('dl-behind').run([], (line, dir) => BEHIND.forEach(([pattern, steps], i) => { if (pattern.test(line)) { at.add(i); seenElsewhere(dir, steps(dir)) } }))
  assert.equal(run.code, 0, run.lines.join('\n'))
  assert.equal(at.size, BEHIND.length, 'each of them happened')
  assert.deepEqual([gapsOf(run.dir), meta(run.dir).run_status], [[], 'complete'])
  assert.doesNotMatch(reportOf(run.dir), /Declined by codex/)
})

// What fails here for an ordinary reason, at which step, what is seen declined elsewhere after the second failure, and what the run then goes without.
const FAILED_TWICE = {
  'every researcher': ['^recon-', 'recon', () => AREAS],
  'a researcher, and the synthesizer is the one declined': ['^recon-1a$', 'recon', () => [STEPS.synthesis]],
  'the synthesizer': ['^synth-recon$', 'recon', () => [STEPS.synthesis]],
  'the critic': ['^c1$', 'critic', () => [STEPS.critic]],
  'the minter': ['^synth-mint1$', 'mint', () => [STEPS.mint]],
  'the consolidator': ['^synth-cons$', 'consolidate', () => [STEPS.consolidate]],
  'every validator': ['^v\\d', 'validate', dir => candidates(dir, STEPS.validate)],
  'every final check': ['^r\\d', 'verify', dir => readJsonFile(dir, 'findings.json').filter(f => f.verdict !== 'rejected').map(f => STEPS.verify(f.fingerprint))],
}
for (const [name, [fail, step, steps]] of Object.entries(FAILED_TWICE)) {
  await test(`${name}: failed twice, and then seen declined elsewhere: the gate that settles it moves the run on, which is no third refusal in a row`, linux, async () => {
    let refused = 0, declined = null
    const run = await fakeAudit('dl-twice', { fail }).run([], (line, dir) => { if (line.startsWith(`${step}: refused: `) && ++refused === 2) seenElsewhere(dir, declined = steps(dir)) })
    assert.equal(run.code, 5, run.lines.join('\n'))
    assert.match(run.lines.at(-1), /^AUDIT: DONE status=incomplete .* declined=[1-9]/)
    assert.deepEqual([...gapsOf(run.dir)].sort(), [...declined].sort())
    const asked = run.sent.filter(l => new RegExp(fail).test(l))
    assert.equal(asked.length, 2 * new Set(asked).size, 'each was asked twice, and not again')
    assert.match(reportOf(run.dir), /### Declined by codex: [1-9]/)
  })
}

// Three researchers answered in a round that was refused because the fourth failed. Then one of the three is seen declined, or all four are.
for (const [name, rules, late, gaps, code] of [
  ['one of them, while the fourth answers the second time', { failFirst: '^recon-1a$' }, ['1b'], [], 0],
  ['all four, so that nobody is asked again', { fail: '^recon-1a$' }, ['1a', '1b', '1c', '1d'], [STEPS.recon('1a')], 5],
]) {
  await test(`researchers who answered in a refused round and are then seen declined, ${name}: what they answered is used, and only the one that never answered is a gap`, linux, async () => {
    const run = await fakeAudit('dl-answered', rules).run([], (line, dir) => { if (/^recon: refused: /.test(line)) seenElsewhere(dir, late.map(STEPS.recon)) })
    assert.equal(run.code, code, run.lines.join('\n'))
    assert.deepEqual(gapsOf(run.dir), gaps)
    assert.equal(run.sent.filter(l => l === 'recon-1b').length, 1)
    const facts = readJsonFile(run.dir, 'recon-facts.json').facts
    for (const id of ['1b', '1c', '1d']) assert.ok(facts.find(f => f.agent === id).items.length > 0, `the facts of ${id}`)
    assert.ok(run.sent.some(l => /^h1-/.test(l)), 'the run hunts')
  })
}
