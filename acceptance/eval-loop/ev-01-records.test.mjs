import test from 'node:test'
import assert from 'node:assert/strict'

const api = () => import('../../scripts/evals/records.mjs')
const fixture = () => ({ schemaVersion: 1, mode: 'historical-mock-replay', trialId: 'baseline-case-1', caseId: 'case-a', strategy: 'before', trialIndex: 1, outcome: 'accepted', accepted: true, falseCompletion: false, checks: [{ id: 'roundtrip', passed: true }], durationMs: 12, tokens: null, costUsd: null, provenance: { startingRevision: 'a'.repeat(40), referenceRevision: 'b'.repeat(40), beforeDigest: 'c'.repeat(64), afterDigest: 'd'.repeat(64), oracleDigest: 'e'.repeat(64), runnerDigest: 'f'.repeat(64) } })

test('valid trials preserve explicit unknown metrics and return detached nested data', async () => {
  const { validateTrial, createTrial } = await api()
  const input = fixture(), before = structuredClone(input)
  assert.deepEqual(validateTrial(input), [])
  const output = createTrial(input)
  assert.deepEqual(output, input)
  output.checks[0].passed = false
  output.provenance.beforeDigest = '0'.repeat(64)
  assert.deepEqual(input, before)
  assert.equal(output.tokens, null)
  assert.equal(output.costUsd, null)
})
test('malformed or inconsistent records are rejected without mutation', async () => {
  const { validateTrial, createTrial } = await api()
  for (const bad of [null, [], {}, { ...fixture(), extra: true }, { ...fixture(), accepted: false }, { ...fixture(), falseCompletion: true }, { ...fixture(), checks: [] }, { ...fixture(), checks: Array(1) }, { ...fixture(), checks: [{ id: 'x', passed: true }, { id: 'x', passed: true }] }, { ...fixture(), checks: [{ id: 'x', passed: false }] }, { ...fixture(), trialIndex: 0 }, { ...fixture(), trialIndex: 11 }, { ...fixture(), trialIndex: 1.2 }, { ...fixture(), trialId: '../escape' }, { ...fixture(), durationMs: Infinity }, { ...fixture(), costUsd: -1 }, { ...fixture(), tokens: 1.5 }, { ...fixture(), tokens: Number.MAX_SAFE_INTEGER + 1 }, { ...fixture(), mode: 'live' }, { ...fixture(), provenance: { ...fixture().provenance, oracleDigest: null } }]) {
    assert.ok(validateTrial(bad).length, JSON.stringify(bad))
    assert.throws(() => createTrial(bad), error => error.code === 'INVALID_TRIAL')
  }
})
test('all failure outcomes retain unknown evidence and nonacceptance', async () => {
  const { createTrial } = await api()
  for (const outcome of ['agent_failure', 'boundary_violation', 'refused', 'adapter_error', 'evaluator_error', 'environment_error']) {
    const input = { ...fixture(), outcome, accepted: false, checks: [], durationMs: null, provenance: Object.fromEntries(Object.keys(fixture().provenance).map(k => [k, null])) }
    assert.deepEqual(createTrial(input), input)
  }
})
