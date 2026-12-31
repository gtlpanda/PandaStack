// A stage the budget paused halfway, resumed after another audit of the same commit saw one of its unsent steps declined, in whole native audits on the fake `codex`: the step is not sent and
// is a named gap, and the stage's other agents are. One case per kind of stage that sends more than one agent. No model is called.
import assert from 'node:assert/strict'
import { test, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { meta } from './audit-fixtures.mjs'
import { assignments, readJsonFile, readLedger, refsOf, seeded, unitInput } from './ledger-fixtures.mjs'
import { fakeAudit, reportOf } from './native-fake-audit.mjs'
import { listStages } from '../skills/security-audit/audit-stage.mjs'
import { mergeWave, planWave } from '../skills/security-audit/audit-ledger.mjs'
import { advanceState } from '../skills/security-audit/audit-run.mjs'
import { STEPS, recordKnown } from '../skills/security-audit/declined-steps.mjs'
import { readAuditJournal } from '../skills/security-audit/dispatch-journal.mjs'

const linux = { skip: NO_LINUX_STORES }
const gapsOf = dir => readJsonFile(dir, 'declined.json').gaps

// How many agents a run sends before it is inside the stage, and the agents that stage has. The critic's partition and its reconciliation have the same agent ID.
const STAGES = {
  'recon-facts': [3, () => ['recon-1a', 'recon-1b', 'recon-1c', 'recon-1d']],
  'hunt-w1': [7, input => input.hunters.map(h => h.agent_id)],
  'critic-post-wave-w1': [9, () => ['c1', 'c1']],
  'validate-r1': [20, input => input.candidates.map(c => c.agent_id)],
  'verify-r1': [24, input => input.items.map(i => i.agent_id)],
}
for (const [label, [grant, agents]] of Object.entries(STAGES)) {
  await test(`${label}: a paused stage does not send, once resumed, what another audit saw declined meanwhile, and sends the rest`, linux, async () => {
    const f = fakeAudit(`dps-${label}`)
    const paused = await f.pausedAfter(grant)
    assert.deepEqual([paused.code, paused.sent.length], [3, grant], paused.lines.join('\n'))
    assert.match(paused.lines.at(-1), /blockers=paused_budget/)
    const stage = listStages(paused.dir).at(-1)
    assert.deepEqual([stage.label, stage.done], [label, false])
    const left = [...paused.sent].reduce((ids, id) => (ids.includes(id) ? ids.toSpliced(ids.indexOf(id), 1) : ids), agents(readJsonFile(stage.dir, 'input.json')))
    assert.ok(left.length > 0, 'an agent of the stage was not sent before the pause')
    const declined = left[0]

    f.answer({ decline: `^${declined}$` })
    const other = await f.run()
    assert.ok(gapsOf(other.dir).length > 0, other.lines.join('\n'))
    f.answer({})
    const resumed = await f.resume(paused.dir, ['--grant', '60'])
    assert.ok(!resumed.sent.includes(declined), `sent again: ${resumed.sent.join(' ')}`)
    for (const id of left.slice(1)) assert.ok(resumed.sent.includes(id), `${id} was not sent: ${resumed.sent.join(' ')}`)
    assert.equal(resumed.code, 5, resumed.lines.join('\n'))
    assert.deepEqual([meta(paused.dir).run_status, meta(paused.dir).incomplete_reason], ['incomplete', 'provider_declined'])
    assert.deepEqual(gapsOf(paused.dir).sort(), gapsOf(other.dir).sort())
    assert.match(reportOf(paused.dir), /### Declined by codex: [1-9]/)
    // What was not sent costs nothing, and the journal does not say it was declined here.
    const rows = readAuditJournal(paused.dir).rows
    assert.deepEqual([rows.length, meta(paused.dir).agents_spent], [paused.sent.length + resumed.sent.length, rows.length])
    assert.ok(rows.every(r => r.result.outcome === 'returned'), JSON.stringify(rows.map(r => r.result.code)))
  })
}

await test('a hunter left out for one of its units: that unit is deferred as declined, and the others go back to the plan without a failed attempt', () => {
  const units = ['one', 'two'].map(name => unitInput(name, { canonical_refs: refsOf(name, { subsystem: 'shared' }), subsystem: 'shared', priority_class: 1 }))
  const { runDir } = seeded(units)
  planWave(runDir)
  advanceState(runDir, 'hunt')
  const [hunter] = Object.keys(assignments(runDir)), [gone, stays] = readLedger(runDir)
  assert.deepEqual([gone.agent_id, stays.agent_id], [hunter, hunter], 'one hunter has both')
  recordKnown(runDir, { provider: 'codex', own: [], known: [STEPS.unit(gone.coverage_id)], unreadable: [] })
  const { notes } = mergeWave(runDir, { [hunter]: null })
  const [first, second] = [gone, stays].map(g => readLedger(runDir).find(u => u.coverage_id === g.coverage_id))
  assert.deepEqual([first.status, first.unresolved], ['deferred', ['declined by codex']])
  assert.deepEqual([second.status, second.agent_id, second.failed_attempts, second.last_failure], ['planned', null, undefined, undefined])
  assert.ok(notes.some(n => n.includes(stays.coverage_id) && /another unit of the same hunter was declined/.test(n)), notes.join('\n'))
})
