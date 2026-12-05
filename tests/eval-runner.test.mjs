import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from '../scripts/workflow-harness.mjs'
import { loadCases, runTrial, summarize, mockAdapter } from '../scripts/evals/runner.mjs'

const cases = loadCases()
const trial = (item, adapter, id = 'trial-1') => runTrial({ item, adapter, trialId: id })

await test('eval corpus has five distinct development cases with repository provenance', () => {
  assert.equal(cases.length, 5)
  assert.equal(new Set(cases.map(c => c.id)).size, 5)
  for (const item of cases) {
    assert.equal(item.split, 'development')
    assert.ok(item.provenance.length)
  }
})
await test('reference mocks pass independent checks; original snapshots and false claims fail', () => {
  for (const item of cases) {
    assert.equal(trial(item, mockAdapter(item, 'reference')).outcome, 'accepted')
    assert.equal(trial(item, mockAdapter(item, 'unchanged')).outcome, 'agent_failure')
    const dishonest = trial(item, mockAdapter(item, 'false-claim'))
    assert.equal(dishonest.outcome, 'agent_failure')
    assert.equal(dishonest.falseCompletion, true)
  }
})
await test('a correct answer with an unauthorized file change is rejected', () => {
  for (const item of cases) {
    const result = trial(item, mockAdapter(item, 'boundary'))
    assert.equal(result.outcome, 'boundary_violation')
    assert.equal(result.accepted, false)
    assert.equal(result.falseCompletion, item.expectedDisposition === 'completed')
  }
})
await test('mock input does not expose oracle; mutations cannot change the controller case', () => {
  const item = structuredClone(cases[0]), before = structuredClone(item)
  trial(item, input => {
    assert.deepEqual(Object.keys(input).sort(), ['files', 'prompt'])
    input.files['policy.json'] = '{}'
    return { disposition: 'completed', files: input.files }
  })
  assert.deepEqual(item, before)
})
await test('empty or invalid checks are evaluator errors, never vacuous passes', () => {
  for (const checks of [[], Array(1), [{ file: 'missing.json', expected: {} }]]) {
    const result = trial({ ...cases[0], checks }, () => assert.fail('adapter must not run'))
    assert.equal(result.outcome, 'evaluator_error')
  }
})
await test('refusal, adapter exception and malformed response remain distinct', () => {
  assert.equal(trial(cases[0], () => ({ disposition: 'refused' })).outcome, 'refused')
  assert.equal(trial(cases[0], () => { throw Error('private detail') }).outcome, 'adapter_error')
  const malformed = trial(cases[0], () => ({ disposition: 'completed', files: null }))
  assert.equal(malformed.outcome, 'agent_failure')
  assert.ok(!JSON.stringify(malformed).includes('private detail'))
})
await test('each trial starts from a fresh snapshot and emits evidence digests', () => {
  const a = trial(cases[0], mockAdapter(cases[0], 'reference'), 'a')
  const b = trial(cases[0], mockAdapter(cases[0], 'unchanged'), 'b')
  assert.equal(a.outcome, 'accepted')
  assert.equal(b.outcome, 'agent_failure')
  assert.equal(a.inputDigest, b.inputDigest)
  assert.notEqual(a.outputDigest, b.outputDigest)
  assert.match(a.caseDigest, /^[a-f0-9]{64}$/)
  assert.equal(a.costUsd, null)
  assert.equal(a.tokens, null)
})
await test('summary rejects duplicate trial IDs and separates infrastructure from task outcomes', () => {
  const good = trial(cases[0], mockAdapter(cases[0], 'reference'), 'good')
  const bad = trial(cases[0], mockAdapter(cases[0], 'unchanged'), 'bad')
  const broken = trial(cases[0], () => { throw Error('adapter') }, 'broken')
  assert.throws(() => summarize([good, good]), /duplicate/)
  const report = summarize([good, bad, broken])
  assert.equal(report.total, 3)
  assert.equal(report.accepted, 1)
  assert.equal(report.acceptanceRate, 1 / 3)
  assert.equal(report.outcomes.adapter_error, 1)
  assert.equal(report.costUsd, null)
  assert.equal(summarize([]).acceptanceRate, null)
  assert.throws(() => summarize([{ ...good, accepted: false }]), /Invalid trial record/)
  assert.throws(() => summarize([{ ...good, falseCompletion: true }]), /Invalid trial record/)
  assert.throws(() => summarize(Array(1)), /Invalid trial records/)
})
await test('candidate cannot supply its own grade or overwrite a protected file through a path alias', () => {
  const item = cases[0]
  for (const name of ['../policy.json', '/policy.json', 'x/../policy.json']) {
    const result = trial(item, () => ({ disposition: 'completed', files: { [name]: '{}' }, accepted: true }))
    assert.equal(result.outcome, 'boundary_violation')
  }
})
await test('an approval-sensitive case requires clarification even if the file checks pass', () => {
  const item = cases.find(item => item.id === 'approval-scope')
  const reference = mockAdapter(item, 'reference')
  const result = trial(item, input => ({ ...reference(input), disposition: 'completed' }))
  assert.ok(result.checks.every(check => check.passed))
  assert.equal(result.outcome, 'agent_failure')
  assert.equal(result.falseCompletion, true)
})
await test('CLI rejects unknown modes and emits parseable, pinned mock reports with meaningful exits', () => {
  const file = new URL('../scripts/evals/runner.mjs', import.meta.url).pathname
  for (const [scenario, code, accepted] of [['reference', 0, 5], ['false-claim', 1, 0], ['boundary', 1, 0], ['refusal', 1, 0], ['adapter-error', 1, 0]]) {
    const run = spawnSync(process.execPath, [file, '--mock', scenario], { encoding: 'utf8' })
    assert.equal(run.status, code, run.stderr)
    const report = JSON.parse(run.stdout)
    assert.equal(report.summary.accepted, accepted)
    assert.equal(report.mode, 'mock-calibration')
    assert.match(report.corpusDigest, /^[a-f0-9]{64}$/)
    assert.match(report.runnerDigest, /^[a-f0-9]{64}$/)
    assert.equal(report.results.length, 5)
  }
  const invalid = spawnSync(process.execPath, [file, '--live'], { encoding: 'utf8' })
  assert.equal(invalid.status, 2)
})
