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
  viewport: { width: 800, height: 600 }, thresholdUs: 5_000, trialTimeoutUs: 400_000, warmupSaves: 2, resetId: 'empty'
})

function samplesFor(ab = 0, aa = 0) {
  return campaign.trials.map(trial => {
    const deltas = trial.arm === 'B' ? ab : trial.arm === 'A2' ? aa : 0
    return {
      ...trial, campaignDigest: campaign.digest, phase: 'measured', status: 'ok', readbackOk: true,
      durationUs: 100_000 + (Array.isArray(deltas) ? deltas[trial.pair - 1] : deltas)
    }
  })
}

function withPairDurations(sample, durations, sign) {
  const baseline = sample.arm === 'A' || sample.arm === 'A1'
  return { ...sample, durationUs: durations[baseline === (sign > 0) ? 0 : 1] }
}

const resultFor = samples => summarizeCampaign(campaign, samples)
const invalid = (samples, reason) => assert.deepEqual(resultFor(samples), {
  verdict: 'INCONCLUSIVE', reason, ab: null, aa: null
})

await test('refuses the legacy fractional sample that rounded across the threshold', () => {
  const plan = makeCampaign({ ...campaign.settings, thresholdUs: 1061, trialTimeoutUs: 4000 })
  const legacy = samplesFor().map(({ durationUs, ...sample }) => ({
    ...sample, campaignDigest: plan.digest, durationMs: sample.arm === 'B' ? 2.0604999999999998 : 1
  }))
  assert.equal(summarizeCampaign(plan, legacy).reason, 'Sample 1 has unknown key "durationMs"',
    'A legacy duration must be refused before the threshold comparison')
  for (const [candidate, verdict] of [[2060, 'NO_MEANINGFUL_CHANGE'], [2061, 'SLOWER'], [2062, 'SLOWER']]) {
    const samples = samplesFor().map(sample => ({
      ...sample, campaignDigest: plan.digest, durationUs: sample.arm === 'B' ? candidate : 1000
    }))
    const result = summarizeCampaign(plan, samples)
    assert.equal(result.verdict, verdict)
    assert.equal(result.ab.medianUs, candidate - 1000)
  }
})

await test('a fixed delay slows the candidate in either run order', () => {
  const samples = samplesFor(8_000, [0, 1, -1, 0, 1, -1, 0, 1, -1, 0])
  const before = structuredClone(samples)
  const result = resultFor(samples)
  assert.equal(result.verdict, 'SLOWER')
  assert.match(result.reason, /slowdown.*threshold.*control/)
  assert.deepEqual(result.ab, { deltasUs: Array(10).fill(8000), medianUs: 8000, spreadUs: { min: 8000, max: 8000 } })
  assert.deepEqual(result.aa, { deltasUs: [0, 1, -1, 0, 1, -1, 0, 1, -1, 0], medianUs: 0,
    spreadUs: { min: -1, max: 1 } })
  assert.deepEqual(samples, before)
})

await test('uses the even median and includes both signed threshold boundaries', () => {
  for (const [sign, verdict] of [[1, 'SLOWER'], [-1, 'FASTER']]) {
    const deltas = [...Array(5).fill(6_000 * sign), ...Array(5).fill(4_000 * sign)]
    const result = resultFor(samplesFor(deltas))
    assert.equal(result.verdict, verdict)
    assert.equal(result.ab.medianUs, 5_000 * sign)
    assert.deepEqual(result.ab.deltasUs, deltas)
  }
})

await test('checks control overlap when a fractional median reaches either signed threshold', () => {
  for (const [end, median, verdict] of [
    [136_000, 5_000, 'INCONCLUSIVE'], [135_999, 4_999.5, 'NO_MEANINGFUL_CHANGE'], [136_001, 5_000.5, 'INCONCLUSIVE']
  ]) {
    for (const sign of [1, -1]) {
      const samples = samplesFor().map(sample => sample.set === 'AA' ? sample
        : withPairDurations(sample, sample.pair <= 5 ? [126_000, 800] : [800, end], sign))
      const result = resultFor(samples)
      assert.equal(result.verdict, verdict, 'A fractional median reaching the threshold must check control overlap')
      assert.equal(result.ab.medianUs, sign * median)
      assert.equal(result.aa.medianUs, 0)
      if (verdict === 'INCONCLUSIVE') assert.match(result.reason, /overlaps.*A\/A control/)
    }
  }
})

await test('reports no meaningful change strictly inside the threshold', () => {
  for (const delta of [0, 4_500, -4_500]) {
    const result = resultFor(samplesFor(delta))
    assert.equal(result.verdict, 'NO_MEANINGFUL_CHANGE')
    assert.match(result.reason, /inside the threshold/)
    assert.equal(result.ab.medianUs, delta)
  }
  const zeros = samplesFor().map(sample => ({ ...sample, durationUs: sample.arm === 'B' ? -0 : 0 }))
  assert.deepEqual(resultFor(zeros).ab.deltasUs, Array(10).fill(0))
})

await test('distinguishes both touching spread bounds from separation by one microsecond', () => {
  const bounds = [[8800, 8000, false], [8801, 8001, true], [8802, 8002, true]]
  for (const sign of [1, -1]) {
    for (const [end, noise, overlap] of bounds) {
      const samples = samplesFor().map(sample => sample.set === 'AB'
        ? withPairDurations(sample, [126_000, 134_001], sign)
        : sample.pair === 1 ? withPairDurations(sample, [800, end], sign) : sample)
      const result = resultFor(samples)
      assert.equal(result.verdict, overlap ? 'INCONCLUSIVE' : sign > 0 ? 'SLOWER' : 'FASTER')
      if (overlap) assert.match(result.reason, /overlaps.*A\/A control/)
      assert.deepEqual(result.ab.spreadUs, { min: sign * 8001, max: sign * 8001 })
      assert.deepEqual(result.aa.spreadUs, sign > 0 ? { min: 0, max: noise } : { min: -noise, max: 0 })
    }
  }
})

await test('keeps outliers in the spread without substituting the mean for the median', () => {
  const outlier = resultFor(samplesFor([150_000, ...Array(9).fill(8000)]))
  assert.equal(outlier.verdict, 'SLOWER')
  assert.equal(outlier.ab.medianUs, 8000)
  assert.deepEqual(outlier.ab.spreadUs, { min: 8000, max: 150_000 })
  const overlap = resultFor(samplesFor([0, ...Array(9).fill(8000)]))
  assert.equal(overlap.verdict, 'INCONCLUSIVE')
  assert.equal(overlap.ab.medianUs, 8000)
  assert.equal(resultFor(samplesFor([150_000, ...Array(9).fill(0)])).verdict, 'NO_MEANINGFUL_CHANGE')
})

await test('requires the unaltered campaign and every scheduled sample in order', () => {
  const altered = { ...campaign, settings: { ...campaign.settings, thresholdUs: 5001 } }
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

await test('requires safe nonnegative whole microseconds within the pinned deadline', () => {
  const samples = samplesFor(8)
  for (const durationUs of [NaN, Infinity, -Infinity, -1, -Number.MIN_VALUE, Number.MIN_VALUE,
    '', '5', null, Object(5), 2 ** 53 + 2,
    2060.5 - 2 ** -41, 2060.5, 2060.5 + 2 ** -41, 5000 - 2 ** -40, 5000 + 2 ** -40,
    400_000 - 2 ** -34, 400_000 + 2 ** -34]) {
    invalid(samples.with(0, { ...samples[0], durationUs }), 'Sample 1 durationUs must be a nonnegative safe integer')
  }
  invalid(samples.with(0, { ...samples[0], durationUs: 400_001 }), 'Sample 1 exceeds the trial timeout')
  for (const durationUs of [0, 399999, 400000]) assert.ok(resultFor(samples.with(0, { ...samples[0], durationUs })).ab)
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
    new Proxy(samples[0], { ownKeys: trap }), { ...samples[0], get durationUs() { return trap() } }]) {
    invalid(samples.with(0, value), 'Sample 1 must be a plain data record')
  }
  assert.equal(read, false)
})

await test('requires exact fields and keeps caller text quoted on one line', () => {
  const samples = samplesFor()
  const { durationUs: omitted, ...missing } = samples[0]
  invalid(samples.with(0, missing), 'Sample 1 is missing durationUs')
  const unknown = { ...samples[0], ['extra\n\u0085\u2028\u2029']: true }
  invalid(samples.with(0, unknown), 'Sample 1 has unknown key "extra\\n\\u0085\\u2028\\u2029"')
})
