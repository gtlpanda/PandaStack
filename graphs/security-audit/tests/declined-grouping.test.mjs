// The grouping of candidates by root cause, declined by the provider in another audit of the same commit: it is a gap only when this run would have asked for it.
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { recordSpend } from '../skills/security-audit/audit-run.mjs'
import { STEPS, readDeclined, recordKnown } from '../skills/security-audit/declined-steps.mjs'
import { stage } from './stage-fixtures.mjs'
import { atValidation, next } from './verdict-fixtures.mjs'

const DEFS = ['a', 'b', 'c'].map(n => ({ name: n, candidates: [`fp-${n}`] }))
// A run about to group its candidates, with `left` agents of its budget (null: no budget).
function toGroup(left) {
  const { runDir } = atValidation(DEFS, left === null ? {} : { args: ['--budget', '40'] })
  if (left !== null) recordSpend(runDir, 'earlier', 40 - left)
  assert.match(next(runDir), /^NEXT: consolidate/)
  recordKnown(runDir, { provider: 'codex', own: [], known: [STEPS.consolidate], unreadable: [] })
  return runDir
}

for (const [left, why] of [[1, /1 agent\(s\) left of the budget: the grouping would take the one a verifier needs/], [4, /4 agent\(s\) left of the budget: the grouping's agent would leave validation able to fund fewer/]]) {
  await test(`with ${left} agents left the grouping would not have been asked for: it is skipped for the budget, and the decline is no gap`, () => {
    const runDir = toGroup(left)
    assert.match(stage(['plan', runDir]).stdout, why)
    assert.deepEqual(readDeclined(runDir).gaps, [])
    assert.match(next(runDir), /^NEXT: validate/)
  })
}
await test('with nothing else in its way it is left out as declined, which is a gap', () => {
  const runDir = toGroup(null)
  assert.match(stage(['plan', runDir]).stdout, /the grouping was declined by codex at this commit and is not asked again/)
  assert.deepEqual(readDeclined(runDir).gaps, [STEPS.consolidate])
  assert.match(next(runDir), /^NEXT: validate/)
})
