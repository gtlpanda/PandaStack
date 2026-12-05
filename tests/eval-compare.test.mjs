import assert from 'node:assert/strict'
import { test } from '../scripts/workflow-harness.mjs'
import { compareTrials } from '../scripts/evals/compare.mjs'

const outcomes = ['accepted', 'agent_failure', 'boundary_violation', 'refused',
  'adapter_error', 'evaluator_error', 'environment_error']
function trial(index = 1, outcome = 'accepted', patch = {}) {
  return { schemaVersion: 1, mode: 'historical-mock-replay', trialId: `t-${index}`,
    caseId: 'case-a', strategy: 'fixed', trialIndex: index, outcome,
    accepted: outcome === 'accepted', falseCompletion: false,
    checks: [{ id: 'external', passed: outcome === 'accepted' }],
    durationMs: 10, tokens: 100, costUsd: 1,
    provenance: { startingRevision: 'a'.repeat(40), referenceRevision: 'b'.repeat(40),
      beforeDigest: 'c'.repeat(64), afterDigest: 'd'.repeat(64),
      oracleDigest: 'e'.repeat(64), runnerDigest: 'f'.repeat(64) }, ...patch }
}
const compare = (baseline = [trial()], candidate = [trial()], policy) => compareTrials({ baseline, candidate, policy })
const rejects = input => assert.throws(() => compareTrials(input), { code: 'INVALID_COMPARISON' })

await test('comparison rejects malformed arguments, sparse arms and invalid EV-01 records', () => {
  for (const input of [undefined, null, false, 0, '', [], {}, { baseline: [trial()] }]) rejects(input)
  for (const arm of [null, false, 'x', {}, [], Array(1), [trial(), , trial(3)],
    [null], [trial(1, 'accepted', { tokens: -1 })], [trial(1, 'accepted', { extra: true })]]) {
    rejects({ baseline: arm, candidate: [trial()] })
    rejects({ baseline: [trial()], candidate: arm })
  }
})

await test('identity and strategy validation applies independently to both arms', () => {
  const valid = [trial(), trial(2)]
  for (const invalid of [[trial(), trial(2, 'accepted', { trialId: 't-1' })],
    [trial(), trial(1, 'accepted', { trialId: 'different' })],
    [trial(), trial(2, 'accepted', { strategy: 'other' })]]) {
    rejects({ baseline: invalid, candidate: valid })
    rejects({ baseline: valid, candidate: invalid })
  }
  rejects({ baseline: [trial()], candidate: [trial(2)] })
  rejects({ baseline: [trial()], candidate: [trial(1, 'accepted', { caseId: 'case-b' })] })
  // Reusing trial IDs across arms and changing strategies across arms is allowed.
  assert.equal(compare([trial()], [trial(1, 'accepted', { strategy: 'new' })]).decision, 'eligibleForReview')
})

await test('policy is strict, normalized, detached and bounded without coercion', () => {
  for (const policy of [null, false, 0, '', [], { unknown: 0 }, { toString: 1 },
    ...[null, -1.1, 1.1, NaN, Infinity, '0', false, undefined].map(minAcceptanceDelta => ({ minAcceptanceDelta })),
    ...['maxDurationRatio', 'maxCostRatio'].flatMap(field =>
      [0, -1, Infinity, NaN, '1', false, undefined].map(value => ({ [field]: value })))]) {
    rejects({ baseline: [trial()], candidate: [trial()], policy })
  }
  assert.deepEqual(compare().policy, { minAcceptanceDelta: 0, maxDurationRatio: null, maxCostRatio: null })
  const policy = Object.freeze({ minAcceptanceDelta: -1, maxDurationRatio: 1, maxCostRatio: 1 })
  const result = compare([trial()], [trial()], policy)
  assert.equal(result.decision, 'eligibleForReview')
  result.policy.maxCostRatio = 2
  assert.equal(policy.maxCostRatio, 1)
  assert.equal(compare([trial(1, 'agent_failure')], [trial()], { minAcceptanceDelta: 1 }).decision, 'eligibleForReview')
  assert.equal(compare([trial()], [trial()], { minAcceptanceDelta: 0.01 }).decision, 'reject')
})

await test('pairing provenance mismatches reject while missing evidence stays inconclusive', () => {
  for (const field of ['startingRevision', 'beforeDigest', 'oracleDigest']) {
    const before = trial(1, 'agent_failure'), after = trial()
    after.provenance[field] = '0'.repeat(field.endsWith('Revision') ? 40 : 64)
    rejects({ baseline: [before], candidate: [after] })
    before.provenance[field] = null
    assert.equal(compare([before], [after]).decision, 'inconclusive')
    assert.equal(compare([trial(1, 'agent_failure')], [before]).decision, 'inconclusive')
  }
  const changed = trial()
  for (const field of ['referenceRevision', 'afterDigest', 'runnerDigest']) changed.provenance[field] = '0'.repeat(field.endsWith('Revision') ? 40 : 64)
  assert.equal(compare([trial()], [changed]).decision, 'eligibleForReview')
})

await test('every outcome stays in counts and denominators; acceptance alone determines pair wins', () => {
  const baseline = outcomes.map((outcome, i) => trial(i + 1, outcome))
  const candidate = outcomes.map((_, i) => trial(i + 1))
  const result = compare(baseline, candidate)
  assert.equal(result.total, 7)
  assert.equal(result.wins, 6)
  assert.equal(result.ties, 1)
  assert.equal(result.losses, 0)
  assert.equal(result.baseline.accepted, 1)
  assert.equal(result.baseline.acceptanceRate, 1 / 7)
  assert.deepEqual(result.baseline.outcomes, Object.fromEntries(outcomes.map(outcome => [outcome, 1])))
  assert.deepEqual(result.candidate.outcomes, Object.fromEntries(outcomes.map(outcome => [outcome, outcome === 'accepted' ? 7 : 0])))
  assert.equal(result.decision, 'inconclusive')
  assert.equal(compare([trial(1, 'refused')], [trial()]).decision, 'eligibleForReview')
  assert.equal(compare([trial(1, 'agent_failure')], [trial(1, 'refused')]).ties, 1)
})

await test('quality rejects precede incomplete evidence and cannot be offset by wins', () => {
  for (const failure of [trial(2, 'boundary_violation'), trial(2, 'agent_failure', { falseCompletion: true })]) {
    assert.equal(compare([trial(), trial(2, 'environment_error')], [trial(), failure]).decision, 'reject')
  }
  const baseline = [trial(), trial(2, 'agent_failure')]
  const candidate = [trial(1, 'refused'), trial(2)]
  assert.equal(compare(baseline, candidate, { minAcceptanceDelta: -1 }).decision, 'reject')
  assert.equal(compare([trial(1, 'environment_error')], [trial(1, 'refused')], { minAcceptanceDelta: 1 }).decision, 'reject')
})

await test('infrastructure and missing provenance precede efficiency; no accepted candidate is inconclusive', () => {
  for (const outcome of ['adapter_error', 'environment_error', 'evaluator_error']) {
    const failing = [trial(), trial(2, outcome)], good = [trial(), trial(2)]
    assert.equal(compare(failing, good, { maxDurationRatio: 0.1 }).decision, 'inconclusive')
    assert.equal(compare(failing, failing, { maxCostRatio: 0.1 }).decision, 'inconclusive')
  }
  const missing = trial(1, 'agent_failure')
  missing.provenance.beforeDigest = null
  assert.equal(compare([missing], [trial()], { maxCostRatio: 0.1 }).decision, 'inconclusive')
  assert.equal(compare([trial(1, 'refused')], [trial(1, 'agent_failure')]).decision, 'inconclusive')
})

await test('unknown metrics propagate per arm and required ratios cannot invent savings', () => {
  for (const field of ['durationMs', 'costUsd', 'tokens']) {
    const unknown = [trial(), trial(2, 'accepted', { [field]: null })]
    const known = [trial(), trial(2)]
    const result = compare(unknown, known)
    assert.equal(result.baseline[field], null)
    assert.equal(result.candidate[field], field === 'tokens' ? 200 : field === 'durationMs' ? 20 : 2)
    assert.equal(compare(known, unknown).candidate[field], null)
    assert.equal(result.decision, 'eligibleForReview')
  }
  for (const [field, metric, limit] of [['durationMs', 'durationRatio', 'maxDurationRatio'], ['costUsd', 'costRatio', 'maxCostRatio']]) {
    for (const value of [null, 0]) {
      const result = compare([trial(1, 'accepted', { [field]: value })], [trial()], { [limit]: 1 })
      assert.equal(result.metrics[metric], null)
      assert.equal(result.decision, 'inconclusive')
    }
    assert.equal(compare([trial()], [trial(1, 'accepted', { [field]: 0 })], { [limit]: 1 }).metrics[metric], 0)
  }
  // A known threshold violation wins over another required but unknown ratio.
  for (const patch of [{ durationMs: null, costUsd: 2 }, { durationMs: 20, costUsd: null }]) {
    assert.equal(compare([trial()], [trial(1, 'accepted', patch)], { maxDurationRatio: 1, maxCostRatio: 1 }).decision, 'reject')
  }
})

await test('canonical aggregation makes all output independent of arm order without mutating records', () => {
  const baseline = [trial(1, 'accepted', { durationMs: 1e16 }), trial(2, 'accepted', { durationMs: 1 }), trial(3, 'accepted', { durationMs: 1 })]
  const candidate = structuredClone(baseline)
  const snapshot = structuredClone({ baseline, candidate })
  for (const record of [...baseline, ...candidate]) {
    Object.freeze(record.provenance); Object.freeze(record.checks[0]); Object.freeze(record.checks); Object.freeze(record)
  }
  Object.freeze(baseline); Object.freeze(candidate)
  const result = compare(baseline, candidate)
  assert.deepEqual(result, compare([...baseline].reverse(), [candidate[1], candidate[2], candidate[0]]))
  assert.deepEqual({ baseline, candidate }, snapshot)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
  assert.equal(result.schemaVersion, 1)
  assert.equal(result.mode, 'historical-mock-replay')
  assert.ok(result.reasons.length && result.reasons.every(reason => typeof reason === 'string'))
})

await test('unrepresentable arithmetic fails closed instead of exporting nonfinite or unsafe totals', () => {
  for (const [field, value] of [['durationMs', Number.MAX_VALUE], ['costUsd', Number.MAX_VALUE], ['tokens', Number.MAX_SAFE_INTEGER]]) {
    const arm = [trial(1, 'accepted', { [field]: value }), trial(2, 'accepted', { [field]: value })]
    rejects({ baseline: arm, candidate: arm })
  }
  rejects({ baseline: [trial(1, 'accepted', { costUsd: Number.MIN_VALUE })], candidate: [trial()] })
})

await test('an acceptance delta that exactly meets minAcceptanceDelta is not rejected by float rounding', () => {
  // Rates 3/10 - 1/10 is 0.19999999999999998 in doubles; the exact delta is 0.2 (BUGHUNT F1).
  const arm = accepted => Array.from({ length: 10 }, (_, i) => trial(i + 1, i < accepted ? 'accepted' : 'agent_failure'))
  const met = compare(arm(1), arm(3), { minAcceptanceDelta: 0.2 })
  assert.equal(met.decision, 'eligibleForReview', met.reasons.join(' '))
  const below = compare(arm(1), arm(3), { minAcceptanceDelta: 0.21 })
  assert.equal(below.decision, 'reject')
  assert.deepEqual(below.reasons, ['Acceptance delta is below minAcceptanceDelta.'])
  // A negative threshold admits an unchanged rate.
  assert.equal(compare(arm(3), arm(3), { minAcceptanceDelta: -0.1 }).decision, 'eligibleForReview')
})
