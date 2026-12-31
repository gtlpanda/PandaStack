// A candidate or record that ends without a verdict because its own two answers were unusable, while another audit saw the same step declined: it is lost for its own reason, the run says so,
// and every other record is still written. The decline is not this run's gap.
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { meta } from './audit-fixtures.mjs'
import { readJsonFile } from './ledger-fixtures.mjs'
import { atVerify, decisions, good, next, passed, round, toValidate, verified, verifyRound } from './verdict-fixtures.mjs'
import { CONFIRMED_WITHOUT_EVIDENCE, writeFindings } from '../skills/security-audit/audit-findings.mjs'
import { REASONS } from '../skills/security-audit/audit-run.mjs'
import { STEPS, readDeclined, recordKnown } from '../skills/security-audit/declined-steps.mjs'

const DEFS = [{ name: 'a', candidates: ['fp-a'] }, { name: 'b', candidates: ['fp-b'] }]
const seenElsewhere = (runDir, step) => recordKnown(runDir, { provider: 'codex', own: [], known: [step], unreadable: [] })
const UNUSABLE = verified('fp-a', { evidence: [{ file: 'src/ghost.js', line: 1, description: 'A file that is not in the snapshot.' }] })
const CONFIRMED = { decision: 'confirmed', record: {} }

for (const [name, answer, reason] of [['malformed', UNUSABLE, REASONS.validation], ['confirmed without evidence', CONFIRMED, CONFIRMED_WITHOUT_EVIDENCE]]) {
  await test(`a candidate lost to two unusable answers (${name}), its step declined elsewhere during the second: its own reason stands and the others are written`, async () => {
    const { runDir } = toValidate(DEFS)
    assert.match((await round(runDir, (label, c) => (c.fingerprint === 'fp-a' ? answer : good(c)))).apply.last, /retried=1 .*pending=1/)
    const second = await round(runDir, () => { seenElsewhere(runDir, STEPS.validate('fp-a')); return answer })
    assert.deepEqual([second.apply.status, second.input.candidates.map(c => c.agent_id)], [0, ['v01-t2']], second.apply.stdout)
    const lost = decisions(runDir).entries.find(e => e.fingerprint === 'fp-a')
    assert.deepEqual([lost.state, lost.unresolved], ['unvalidated', reason])
    assert.deepEqual([meta(runDir).run_status, meta(runDir).incomplete_reason], ['incomplete', reason])
    assert.deepEqual(readDeclined(runDir).gaps, [])
    assert.match(next(runDir), /^NEXT: write-findings/)
    writeFindings(runDir)
    assert.deepEqual(readJsonFile(runDir, 'findings.json').map(f => f.fingerprint), ['fp-b'])
  })
}

await test('the same for a record whose two final checks were unusable: it is removed for that reason and the other record stays', async () => {
  const { runDir } = await atVerify(DEFS)
  const answer = item => (item.fingerprint === 'fp-a' ? { decision: 'maybe' } : passed(item))
  await verifyRound(runDir, (label, item) => answer(item))
  const second = await verifyRound(runDir, (label, item) => { seenElsewhere(runDir, STEPS.verify('fp-a')); return answer(item) })
  assert.deepEqual([second.apply.status, second.input.items.map(i => i.agent_id)], [0, ['r01-t2']], second.apply.stdout)
  const lost = decisions(runDir).entries.find(e => e.fingerprint === 'fp-a')
  assert.equal(lost.phase5.state, 'removed')
  assert.deepEqual([meta(runDir).run_status, meta(runDir).incomplete_reason], ['incomplete', lost.phase5.reason])
  assert.notEqual(lost.phase5.reason, 'provider_declined')
  assert.deepEqual(readDeclined(runDir).gaps, [])
  assert.deepEqual(readJsonFile(runDir, 'findings.json').map(f => f.fingerprint), ['fp-b'])
})
