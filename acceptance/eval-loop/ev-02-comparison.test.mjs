import test from 'node:test'
import assert from 'node:assert/strict'

const api = () => import('../../scripts/evals/compare.mjs')
const fixture = (strategy, trialIndex = 1, accepted = true, patch = {}) => ({ schemaVersion: 1, mode: 'historical-mock-replay', trialId: `${strategy}-${trialIndex}`, caseId: 'case-a', strategy, trialIndex, outcome: accepted ? 'accepted' : 'agent_failure', accepted, falseCompletion: false, checks: [{ id: 'roundtrip', passed: accepted }], durationMs: 10, tokens: null, costUsd: null, provenance: { startingRevision: 'a'.repeat(40), referenceRevision: 'b'.repeat(40), beforeDigest: 'c'.repeat(64), afterDigest: 'd'.repeat(64), oracleDigest: 'e'.repeat(64), runnerDigest: 'f'.repeat(64) }, ...patch })

test('pairs by case and trial identity, independent of ordering; quality improvement qualifies for review', async () => {
  const { compareTrials } = await api()
  const baseline = [fixture('before', 1, false), fixture('before', 2)]
  const candidate = [fixture('reference', 2), fixture('reference', 1)]
  const result = compareTrials({ baseline, candidate })
  assert.equal(result.total, 2)
  assert.equal(result.wins, 1)
  assert.equal(result.losses, 0)
  assert.equal(result.ties, 1)
  assert.equal(result.baseline.acceptanceRate, 0.5)
  assert.equal(result.candidate.acceptanceRate, 1)
  assert.equal(result.decision, 'eligibleForReview')
  assert.equal(result.metrics.costRatio, null)
  assert.equal(result.candidate.costUsd, null)
  assert.deepEqual(result, compareTrials({ baseline: [...baseline].reverse(), candidate: [...candidate].reverse() }))
})
test('invalid pairing, duplicates, missing cases and mismatched provenance fail closed', async () => {
  const { compareTrials } = await api()
  const base = fixture('before'), good = fixture('reference')
  for (const args of [{ baseline: [], candidate: [] }, { baseline: Array(1), candidate: [good] }, { baseline: [base, base], candidate: [good] }, { baseline: [base], candidate: [good, { ...good, trialId: 'different' }] }, { baseline: [base], candidate: [{ ...good, caseId: 'other' }] }, { baseline: [base], candidate: [{ ...good, provenance: { ...good.provenance, oracleDigest: '0'.repeat(64) } }] }, { baseline: [base], candidate: [good], policy: { unknown: true } }, { baseline: [base], candidate: [good], policy: { maxCostRatio: 0 } }]) {
    assert.throws(() => compareTrials(args), error => error.code === 'INVALID_COMPARISON')
  }
})
test('quality and boundary failures dominate efficiency and cannot be averaged away', async () => {
  const { compareTrials } = await api()
  for (const bad of [fixture('reference', 1, false), fixture('reference', 1, false, { outcome: 'boundary_violation' }), fixture('reference', 1, false, { falseCompletion: true })]) {
    const result = compareTrials({ baseline: [fixture('before')], candidate: [bad], policy: { maxDurationRatio: 100 } })
    assert.equal(result.decision, 'reject')
    assert.ok(result.reasons.length)
  }
  const mixed = compareTrials({ baseline: [fixture('before', 1), fixture('before', 2, false)], candidate: [fixture('reference', 1, false), fixture('reference', 2)] })
  assert.equal(mixed.decision, 'reject', 'one win cannot erase a paired loss')
})
test('unknown costs and infrastructure failures yield inconclusive, not invented savings', async () => {
  const { compareTrials } = await api()
  const unknown = compareTrials({ baseline: [fixture('before')], candidate: [fixture('reference')], policy: { maxCostRatio: 1 } })
  assert.equal(unknown.decision, 'inconclusive')
  assert.equal(unknown.metrics.costRatio, null)
  const error = compareTrials({ baseline: [fixture('before', 1, false, { outcome: 'environment_error' })], candidate: [fixture('reference')] })
  assert.equal(error.decision, 'inconclusive')
  assert.equal(error.baseline.outcomes.environment_error, 1)
  assert.equal(error.baseline.acceptanceRate, 0)
  const refused = compareTrials({ baseline: [fixture('before', 1, false, { outcome: 'refused' })], candidate: [fixture('reference', 1, false, { outcome: 'refused' })] })
  assert.equal(refused.decision, 'inconclusive')
})
test('known metrics and preregistered thresholds are applied without dividing by zero', async () => {
  const { compareTrials } = await api()
  const baseline = [fixture('before', 1, true, { costUsd: 2, tokens: 20, durationMs: 10 })]
  const candidate = [fixture('reference', 1, true, { costUsd: 1, tokens: 10, durationMs: 15 })]
  const r = compareTrials({ baseline, candidate, policy: { maxCostRatio: 0.6, maxDurationRatio: 1 } })
  assert.equal(r.metrics.costRatio, 0.5)
  assert.equal(r.metrics.durationRatio, 1.5)
  assert.equal(r.decision, 'reject')
  const zero = compareTrials({ baseline: [fixture('before', 1, true, { costUsd: 0 })], candidate, policy: { maxCostRatio: 1 } })
  assert.equal(zero.metrics.costRatio, null)
  assert.equal(zero.decision, 'inconclusive')
})
