import assert from 'node:assert/strict'
import { test } from '../scripts/workflow-harness.mjs'
import { createTrial, validateTrial } from '../scripts/evals/records.mjs'

const fixture = () => ({ schemaVersion: 1, mode: 'historical-mock-replay',
  trialId: 'trial-1', caseId: 'case_1', strategy: 'before', trialIndex: 1,
  outcome: 'agent_failure', accepted: false, falseCompletion: true,
  checks: [{ id: 'check-1', passed: false }], durationMs: null, tokens: null, costUsd: null,
  provenance: { startingRevision: null, referenceRevision: null, beforeDigest: null,
    afterDigest: null, oracleDigest: null, runnerDigest: null } })
function rejects(record) {
  const before = structuredClone(record)
  const errors = validateTrial(record)
  assert.ok(errors.length > 0)
  assert.ok(errors.every(error => typeof error === 'string'))
  assert.throws(() => createTrial(record), { code: 'INVALID_TRIAL' })
  assert.deepEqual(record, before)
}

await test('every required field is required, including nullable provenance', () => {
  for (const field of Object.keys(fixture())) {
    const record = fixture()
    delete record[field]
    rejects(record)
  }
  for (const field of Object.keys(fixture().provenance)) {
    const record = fixture()
    delete record.provenance[field]
    rejects(record)
  }
})
await test('ordinary malformed JSON shapes return errors without throwing or mutation', () => {
  for (const record of [null, false, 0, '', [], {}, ...[null, [], 0, 'x', {}].map(provenance =>
    ({ ...fixture(), provenance })), ...[null, {}, 'x', [null], [[]], [{}],
    [{ id: 'check-1', passed: 1 }], [{ id: 'check-1', passed: false, extra: true }],
    [{ id: 'check-1', passed: false }, { id: 'check-1', passed: true }], Array(2)].map(checks =>
    ({ ...fixture(), checks }))]) rejects(record)
  rejects({ ...fixture(), provenance: { ...fixture().provenance, extra: null } })
  rejects({ ...fixture(), outcome: 'unknown' })
  rejects({ ...fixture(), accepted: 0 })
  rejects({ ...fixture(), falseCompletion: 'false' })
})
await test('identifier grammar is exact at length and newline boundaries', () => {
  for (const field of ['trialId', 'caseId', 'strategy']) {
    for (const value of ['', '-first', '_first', 'two words', 'a/b', 'a\n', 'é', 'a'.repeat(129), null, 1]) {
      rejects({ ...fixture(), [field]: value })
    }
    for (const value of ['0', 'Z_9-a', 'a'.repeat(128)]) {
      assert.deepEqual(validateTrial({ ...fixture(), [field]: value }), [])
    }
  }
  rejects({ ...fixture(), checks: [{ id: 'a\n', passed: false }] })
})
await test('revision and digest formats reject malformed evidence on failures too', () => {
  for (const field of Object.keys(fixture().provenance)) {
    const length = field.endsWith('Revision') ? 40 : 64
    for (const value of ['', 'A'.repeat(length), 'a'.repeat(length - 1), 'a'.repeat(length + 1),
      'a'.repeat(length - 1) + '\n', 0, false, {}]) {
      rejects({ ...fixture(), provenance: { ...fixture().provenance, [field]: value } })
    }
    assert.deepEqual(validateTrial({ ...fixture(), provenance: {
      ...fixture().provenance, [field]: 'a'.repeat(length) } }), [])
  }
})
await test('metrics preserve explicit unknowns and reject nonfinite or coerced values', () => {
  for (const field of ['durationMs', 'costUsd', 'tokens']) {
    for (const value of [NaN, Infinity, -Infinity, -1, '0', false, {}]) rejects({ ...fixture(), [field]: value })
    for (const value of [null, 0, Number.MAX_SAFE_INTEGER]) {
      assert.equal(createTrial({ ...fixture(), [field]: value })[field], value)
    }
  }
  assert.equal(createTrial({ ...fixture(), costUsd: 0.25 }).costUsd, 0.25)
  rejects({ ...fixture(), tokens: 0.25 })
  rejects({ ...fixture(), tokens: Number.MAX_SAFE_INTEGER + 1 })
  for (const trialIndex of [null, '1', NaN, Infinity, -1, 0, 1.5, 11]) rejects({ ...fixture(), trialIndex })
  assert.deepEqual(validateTrial({ ...fixture(), trialIndex: 10 }), [])
})
await test('creation accepts frozen records and detaches both nested directions', () => {
  const record = fixture(), copy = createTrial(record)
  record.checks[0].id = 'changed'
  record.provenance.beforeDigest = 'a'.repeat(64)
  assert.deepEqual(copy, fixture())
  Object.freeze(record.checks[0]); Object.freeze(record.checks)
  Object.freeze(record.provenance); Object.freeze(record)
  const detached = createTrial(record)
  detached.checks.push({ id: 'another', passed: true })
  detached.provenance.beforeDigest = null
  assert.equal(record.checks.length, 1)
  assert.equal(record.provenance.beforeDigest, 'a'.repeat(64))
})
