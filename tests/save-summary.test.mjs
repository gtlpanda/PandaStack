// Check saved sample admission and the paired slow-save verdict.
import assert from 'node:assert/strict'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { makeCampaign } from '../graphs/qa/tool/save-campaign.mjs'
import { summarizeCampaign } from '../graphs/qa/tool/save-summary.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const campaign = makeCampaign({
  baseline: 'a'.repeat(40), candidate: 'b'.repeat(64), testId: 'note.persist.v1',
  viewport: { width: 800, height: 600 }, thresholdMs: 5, trialTimeoutMs: 400, warmupSaves: 2, resetId: 'empty'
})

function samplesFor(ab = 0, aa = 0) {
  return campaign.trials.map(trial => {
    const deltas = trial.arm === 'B' ? ab : trial.arm === 'A2' ? aa : 0
    return {
      ...trial, campaignDigest: campaign.digest, phase: 'measured', status: 'ok', readbackOk: true,
      durationMs: 100 + (Array.isArray(deltas) ? deltas[trial.pair - 1] : deltas)
    }
  })
}

function withPairDurations(sample, durations, sign) {
  const baseline = sample.arm === 'A' || sample.arm === 'A1'
  return { ...sample, durationMs: durations[baseline === (sign > 0) ? 0 : 1] }
}

const resultFor = samples => summarizeCampaign(campaign, samples)
const invalid = (samples, reason) => assert.deepEqual(resultFor(samples), {
  verdict: 'INCONCLUSIVE', reason, ab: null, aa: null
})

await test('a fixed delay slows the candidate in either run order', () => {
  const samples = samplesFor(8, [0, 1, -1, 0, 1, -1, 0, 1, -1, 0])
  const before = structuredClone(samples)
  const result = resultFor(samples)
  assert.equal(result.verdict, 'SLOWER')
  assert.match(result.reason, /slowdown.*threshold.*control/)
  assert.deepEqual(result.ab, { deltasMs: Array(10).fill(8), medianMs: 8, spreadMs: { min: 8, max: 8 } })
  assert.deepEqual(result.aa, { deltasMs: [0, 1, -1, 0, 1, -1, 0, 1, -1, 0], medianMs: 0,
    spreadMs: { min: -1, max: 1 } })
  assert.deepEqual(samples, before)
})

await test('uses the even median and includes both signed threshold boundaries', () => {
  for (const [sign, verdict] of [[1, 'SLOWER'], [-1, 'FASTER']]) {
    const deltas = [...Array(5).fill(6 * sign), ...Array(5).fill(4 * sign)]
    const result = resultFor(samplesFor(deltas))
    assert.equal(result.verdict, verdict)
    assert.equal(result.ab.medianMs, 5 * sign)
    assert.deepEqual(result.ab.deltasMs, deltas)
  }
})

await test('checks control overlap when a fractional median reaches either signed threshold', () => {
  for (const [end, median, verdict] of [
    [136, 5, 'INCONCLUSIVE'], [135.999, 4.9995, 'NO_MEANINGFUL_CHANGE'], [136.001, 5.0005, 'INCONCLUSIVE']
  ]) {
    for (const sign of [1, -1]) {
      const samples = samplesFor().map(sample => sample.set === 'AA' ? sample
        : withPairDurations(sample, sample.pair <= 5 ? [126, 0.8] : [0.8, end], sign))
      const result = resultFor(samples)
      assert.equal(result.verdict, verdict, 'A fractional median reaching the threshold must check control overlap')
      assert.equal(result.ab.medianMs, sign * median)
      assert.equal(result.aa.medianMs, 0)
      if (verdict === 'INCONCLUSIVE') assert.match(result.reason, /overlaps.*A\/A control/)
    }
  }
})

await test('compares the exact declared threshold with the quantized median', () => {
  for (const [thresholdMs, verdict] of [[8.0009, 'SLOWER'], [8.001, 'SLOWER'], [8.0011, 'NO_MEANINGFUL_CHANGE']]) {
    const plan = makeCampaign({ ...campaign.settings, thresholdMs })
    const samples = samplesFor().map(sample => ({ ...(sample.set === 'AA' ? sample
      : withPairDurations(sample, [126.2, 134.201], 1)), campaignDigest: plan.digest }))
    assert.equal(summarizeCampaign(plan, samples).verdict, verdict)
  }
})

await test('reports no meaningful change strictly inside the threshold', () => {
  for (const delta of [0, 4.5, -4.5]) {
    const result = resultFor(samplesFor(delta))
    assert.equal(result.verdict, 'NO_MEANINGFUL_CHANGE')
    assert.match(result.reason, /inside the threshold/)
    assert.equal(result.ab.medianMs, delta)
  }
  const zeros = samplesFor().map(sample => ({ ...sample, durationMs: sample.arm === 'B' ? -0 : 0 }))
  assert.deepEqual(resultFor(zeros).ab.deltasMs, Array(10).fill(0))
})

await test('distinguishes both touching spread bounds from separation by one microsecond', () => {
  const bounds = [[8.8, 8, false], [8.8008, 8.001, true], [8.801, 8.001, true], [8.802, 8.002, true]]
  for (const sign of [1, -1]) {
    for (const [end, noise, overlap] of bounds) {
      const samples = samplesFor().map(sample => sample.set === 'AB' ? withPairDurations(sample, [126, 134.001], sign)
        : sample.pair === 1 ? withPairDurations(sample, [0.8, end], sign) : sample)
      const result = resultFor(samples)
      assert.equal(result.verdict, overlap ? 'INCONCLUSIVE' : sign > 0 ? 'SLOWER' : 'FASTER')
      if (overlap) assert.match(result.reason, /overlaps.*A\/A control/)
      assert.deepEqual(result.ab.spreadMs, { min: sign * 8.001, max: sign * 8.001 })
      assert.deepEqual(result.aa.spreadMs, sign > 0 ? { min: 0, max: noise } : { min: -noise, max: 0 })
    }
  }
})

await test('keeps outliers in the spread without substituting the mean for the median', () => {
  const outlier = resultFor(samplesFor([150, ...Array(9).fill(8)]))
  assert.equal(outlier.verdict, 'SLOWER')
  assert.equal(outlier.ab.medianMs, 8)
  assert.deepEqual(outlier.ab.spreadMs, { min: 8, max: 150 })
  const overlap = resultFor(samplesFor([0, ...Array(9).fill(8)]))
  assert.equal(overlap.verdict, 'INCONCLUSIVE')
  assert.equal(overlap.ab.medianMs, 8)
  assert.equal(resultFor(samplesFor([150, ...Array(9).fill(0)])).verdict, 'NO_MEANINGFUL_CHANGE')
})

await test('requires the unaltered campaign and every scheduled sample in order', () => {
  const altered = { ...campaign, settings: { ...campaign.settings, thresholdMs: 6 } }
  assert.deepEqual(summarizeCampaign(altered, samplesFor()), {
    verdict: 'INCONCLUSIVE', reason: 'Campaign digest does not match', ab: null, aa: null
  })
  const samples = samplesFor(8)
  invalid(samples.slice(0, -1), 'Expected 40 measured samples')
  invalid([...samples, samples[0]], 'Expected 40 measured samples')
  invalid([samples[1], samples[0], ...samples.slice(2)], 'Sample 1 index does not match the scheduled trial')
  invalid([samples[0], samples[0], ...samples.slice(2)], 'Sample 2 index does not match the scheduled trial')
  const wrongTrial = { index: '1', set: 'AA', pair: 2, arm: 'B', build: campaign.settings.candidate }
  for (const [field, wrong] of Object.entries(wrongTrial)) {
    const sample = { ...samples[0], [field]: wrong }
    invalid(samples.with(0, sample), 'Sample 1 ' + field + ' does not match the scheduled trial')
  }
  const otherDigest = { ...samples[0], campaignDigest: '0'.repeat(64) }
  invalid(samples.with(0, otherDigest), 'Sample 1 digest does not match the campaign')
})

await test('rejects timeout, failed readback, failed saves and warm-up in either set', () => {
  for (const [patch, reason] of [
    [{ status: 'timeout' }, 'timed out'], [{ status: 'failed' }, 'failed'], [{ status: '' }, 'has invalid status'],
    [{ readbackOk: false }, 'failed readback'], [{ readbackOk: 'true' }, 'failed readback'],
    [{ phase: 'warmup' }, 'must be measured']
  ]) {
    const samples = samplesFor(8)
    for (const index of [0, 2]) {
      invalid(samples.with(index, { ...samples[index], ...patch }), 'Sample ' + (index + 1) + ' ' + reason)
    }
  }
})

await test('requires finite nonnegative primitive durations within the pinned deadline', () => {
  const samples = samplesFor(8)
  for (const durationMs of [NaN, Infinity, -Infinity, -1, '', '5', null, Object(5)]) {
    invalid(samples.with(0, { ...samples[0], durationMs }), 'Sample 1 duration must be a finite nonnegative number')
  }
  invalid(samples.with(0, { ...samples[0], durationMs: 400.0001 }), 'Sample 1 exceeds the trial timeout')
  assert.ok(resultFor(samples.with(0, { ...samples[0], durationMs: 400 })).ab)
  assert.ok(resultFor(samples.with(0, { ...samples[0], durationMs: 399.9999 })).ab)
})

await test('rejects malformed sample containers and records without invoking input hooks', () => {
  let read = false
  const trap = () => { read = true }
  const samples = samplesFor()
  const arrayLookalike = Object.assign(Object.create(Array.prototype), samples, { length: samples.length })
  for (const value of [null, 10, '', {}, arrayLookalike, Object.setPrototypeOf([...samples], null),
    new Proxy(samples, { getPrototypeOf: trap })]) invalid(value, 'Samples must be an ordinary array')
  const sparse = [...samples]
  delete sparse[1]
  invalid(sparse, 'Sample 2 is missing')
  const accessor = Object.defineProperty([...samples], '0', { get: trap })
  invalid(accessor, 'Sample 1 must be an own enumerable data entry')
  const hidden = Object.defineProperty([...samples], '0', { enumerable: false })
  invalid(hidden, 'Sample 1 must be an own enumerable data entry')
  invalid(Object.assign([...samples], { extra: true }), 'Samples contain extra properties')
  const boxed = Object.assign(Object.setPrototypeOf(Object(true), Object.prototype), samples[0])
  for (const value of [null, [], 3, '', boxed, Object.assign(Object.create({}), samples[0]),
    new Proxy(samples[0], { ownKeys: trap }), { ...samples[0], get durationMs() { return trap() } }]) {
    invalid(samples.with(0, value), 'Sample 1 must be a plain data record')
  }
  assert.equal(read, false)
})

await test('requires exact fields and keeps caller text quoted on one line', () => {
  const samples = samplesFor()
  const { durationMs: omitted, ...missing } = samples[0]
  invalid(samples.with(0, missing), 'Sample 1 is missing durationMs')
  const unknown = { ...samples[0], ['extra\n\u0085\u2028\u2029']: true }
  invalid(samples.with(0, unknown), 'Sample 1 has unknown key "extra\\n\\u0085\\u2028\\u2029"')
})
