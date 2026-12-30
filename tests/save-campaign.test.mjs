// Verify the fixed slow-save campaign, its inputs and its saved representation.
import assert from 'node:assert/strict'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { canonical, sha } from '../core/skills/native-runtime/boundary.mjs'
import { checkCampaign, makeCampaign } from '../graphs/qa/tool/save-campaign.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest

const settings = {
  baseline: 'a'.repeat(40),
  candidate: 'b'.repeat(64),
  testId: 'note.persist.v1',
  viewport: { width: 800, height: 600 },
  thresholdUs: 5_000,
  trialTimeoutUs: 2_000_000,
  warmupSaves: 2,
  resetId: 'notes-empty'
}
const saved = () => JSON.parse(JSON.stringify(makeCampaign(settings)))

await test('rejects the legacy millisecond campaign format', () => {
  const { thresholdUs, trialTimeoutUs, ...rest } = settings
  const legacy = { ...rest, thresholdMs: 5, trialTimeoutMs: 2000 }
  assert.equal(checkCampaign({ ...saved(), version: 1, settings: legacy }), 'Campaign version does not match')
  assert.equal(checkCampaign({ ...saved(), settings: legacy }), 'Invalid settings key "thresholdMs"')
  assert.throws(() => makeCampaign(legacy), { message: 'Invalid settings key "thresholdMs"' })
})

await test('schedules 40 consecutive trials in alternating AB then AA pairs', () => {
  const { version, trials } = makeCampaign(settings)
  assert.equal(version, 2)
  assert.equal(trials.length, 40)
  assert.deepEqual(trials.slice(0, 8).map(t => t.arm), ['A', 'B', 'A1', 'A2', 'B', 'A', 'A2', 'A1'])
  const starts = { A: 0, B: 0, A1: 0, A2: 0 }
  for (let round = 0; round < 10; round++) {
    const [a, b, a1, a2] = trials.slice(round * 4, round * 4 + 4)
    for (const [trial, offset, set, arms] of [
      [a, 1, 'AB', ['A', 'B']], [b, 2, 'AB', ['B', 'A']], [a1, 3, 'AA', ['A1', 'A2']], [a2, 4, 'AA', ['A2', 'A1']]
    ]) {
      const { build } = trial
      assert.deepEqual(trial, { index: round * 4 + offset, set, pair: round + 1, arm: arms[round % 2], build })
    }
    starts[a.arm]++
    starts[a1.arm]++
  }
  assert.deepEqual(starts, { A: 5, B: 5, A1: 5, A2: 5 })
})

await test('runs the candidate in only the ten B trials', () => {
  const { trials } = makeCampaign(settings)
  assert.equal(trials.filter(t => t.build === settings.candidate).length, 10)
  for (const { arm, build } of trials) assert.equal(build, arm === 'B' ? settings.candidate : settings.baseline)
})

await test('digests the full campaign independent of key order', () => {
  const { digest, ...plan } = makeCampaign(settings)
  assert.deepEqual(plan.settings, settings)
  assert.equal(digest, sha(canonical(plan)))
  const reordered = Object.fromEntries(Object.entries(settings).reverse())
  reordered.viewport = { height: 600, width: 800 }
  assert.equal(makeCampaign(reordered).digest, digest)
  for (const change of [
    { baseline: 'c'.repeat(64) }, { candidate: 'd'.repeat(40) }, { testId: 'other' },
    { viewport: { ...settings.viewport, width: 801 } }, { viewport: { ...settings.viewport, height: 601 } },
    { thresholdUs: 5_001 }, { trialTimeoutUs: 2_000_001 }, { warmupSaves: 3 }, { resetId: 'other' }
  ]) assert.notEqual(makeCampaign({ ...settings, ...change }).digest, digest)
})

await test('names every missing setting and viewport dimension', () => {
  for (const key of Object.keys(settings)) {
    const { [key]: omitted, ...remaining } = settings
    assert.throws(() => makeCampaign(remaining), new RegExp(key))
  }
  assert.throws(() => makeCampaign({ ...settings, viewport: { width: 800 } }), /viewport\.height/)
  assert.throws(() => makeCampaign({ ...settings, viewport: { height: 600 } }), /viewport\.width/)
})

const wrongNumber = [null, '5', '', 0, -1, NaN, Infinity, [], {}]
const wrongDuration = [...wrongNumber, Object(5), 2 ** 53 + 2]
const wrongString = [null, 5, '', 0, -1, NaN, Infinity, [], ['x'], {}]
const wrongCommit = [...wrongString, 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'a'.repeat(65),
  'A'.repeat(40), 'g'.repeat(40), 'a'.repeat(39) + '\n', 'a'.repeat(40) + '\n']

for (const [key, values] of Object.entries({
  baseline: wrongCommit,
  candidate: wrongCommit,
  testId: wrongString,
  viewport: [null, [], '', 5],
  thresholdUs: [...wrongDuration, -0, settings.thresholdUs - 2 ** -40, settings.thresholdUs + 2 ** -40,
    settings.trialTimeoutUs - 2 ** -32, settings.trialTimeoutUs, settings.trialTimeoutUs + 1],
  trialTimeoutUs: [...wrongDuration, 999, 600_000_001,
    settings.trialTimeoutUs - 2 ** -32, settings.trialTimeoutUs + 2 ** -32],
  warmupSaves: [...wrongNumber, 1.5, 21],
  resetId: wrongString
})) {
  await test(`names invalid ${key} values`, () => {
    for (const value of values) assert.throws(() => makeCampaign({ ...settings, [key]: value }), new RegExp(key))
  })
}

await test('validates each viewport dimension and accepts the inclusive bounds', () => {
  for (const key of ['width', 'height']) {
    for (const value of [...wrongNumber, 1.5, 10001]) {
      const viewport = { ...settings.viewport, [key]: value }
      assert.throws(() => makeCampaign({ ...settings, viewport }), new RegExp(`viewport\\.${key}`))
    }
  }
  for (const [dimension, trialTimeoutUs, warmupSaves] of [[1, 1000, 1], [10000, 600_000_000, 20]]) {
    const input = { ...settings, viewport: { width: dimension, height: dimension }, trialTimeoutUs, warmupSaves,
      thresholdUs: 1 }
    for (const thresholdUs of [1, trialTimeoutUs - 1]) {
      const measured = { ...input, thresholdUs }
      assert.deepEqual(makeCampaign(measured).settings, measured)
    }
  }
})

await test('rejects identical builds and names unknown keys at both levels', () => {
  assert.throws(() => makeCampaign({ ...settings, candidate: settings.baseline }), /candidate.*baseline/)
  assert.throws(() => makeCampaign({ ...settings, noiseBudget: 10 }), /noiseBudget/)
  assert.throws(() => makeCampaign({ ...settings, viewport: { ...settings.viewport, scale: 1 } }), /viewport.*scale/)
  assert.throws(() => makeCampaign({ ...settings, [Symbol('extra')]: 1 }), /extra/)
})

await test('requires settings to be data and refuses accessors without running them', () => {
  for (const value of [undefined, null, [], '', 'settings', 2, new Date(0)]) {
    assert.throws(() => makeCampaign(value), /settings/)
  }
  assert.throws(() => makeCampaign(Object.assign(Object.create({ inherited: true }), settings)), /settings/)
  let read = false
  const trap = () => { read = true }
  const input = { ...settings, get resetId() { return trap() } }
  assert.throws(() => makeCampaign(new Proxy(settings, { getPrototypeOf: trap })), /settings/)
  assert.throws(() => makeCampaign(input), /^Error: Invalid settings\.resetId$/)
  assert.equal(read, false)
  assert.throws(() => makeCampaign(Object.defineProperty({ ...settings }, 'resetId', { enumerable: false })), /resetId/)
})

await test('rejects a trial that serializes as a boolean', () => {
  const campaign = saved()
  assert.equal(checkCampaign(campaign), null)
  const boxedTrial = Object.setPrototypeOf(Object(true), Object.prototype)
  campaign.trials[0] = Object.assign(boxedTrial, campaign.trials[0])
  assert.equal(JSON.parse(JSON.stringify(campaign)).trials[0], true)

  const reason = checkCampaign(campaign)
  assert.ok(typeof reason === 'string' && /trial/i.test(reason),
    `Expected a trial validation reason before serialization, got ${JSON.stringify(reason)}`)
})

await test('rejects prototype-masked boxed primitives at each record boundary', () => {
  const campaign = saved()
  for (const value of [true, 1, 1n, Symbol('boxed'), '']) {
    const boxed = data => Object.assign(Object.setPrototypeOf(Object(value), Object.prototype), data)
    assert.equal(checkCampaign(boxed(campaign)), 'Invalid campaign')
    assert.throws(() => makeCampaign(boxed(settings)), { message: 'Invalid settings' })
    assert.throws(() => makeCampaign({ ...settings, viewport: boxed(settings.viewport) }), { message: 'Invalid viewport' })
    const [first, ...rest] = campaign.trials
    assert.equal(checkCampaign({ ...campaign, trials: [boxed(first), ...rest] }), 'Campaign trials do not match')
  }
})

await test('checks saved campaigns against regenerated settings, digest and trial order', () => {
  assert.equal(checkCampaign(saved()), null)
  for (const [edit, reason] of [
    [c => { c.settings.thresholdUs++ }, /digest/],
    [c => { [c.trials[0], c.trials[1]] = [c.trials[1], c.trials[0]] }, /trials/],
    [c => { c.trials.pop() }, /trials/],
    [c => { c.trials[0].extra = true }, /trials/],
    [c => { c.trials.extra = true }, /trials/],
    [c => {
      c.trials = Object.defineProperties(Object.create(Array.prototype), Object.getOwnPropertyDescriptors(c.trials))
    }, /trials/],
    [c => { Object.setPrototypeOf(c.trials[0], { extra: true }) }, /trials/],
    [c => { c.trials[0] = null }, /trials/],
    [c => { c.trials[0] = { ...c.trials[0], arm: 'B' } }, /trials/],
    [c => { Object.defineProperty(c.trials[0], 'build', { enumerable: false }) }, /trials/],
    [c => { c.settings.viewport = null }, /viewport/],
    [c => { c.settings['extra\nline\u2028\u2029'] = true }, /settings.*extra\\nline\\u2028\\u2029/],
    [c => { c.version = 3 }, /version/],
    [c => { c.extra = true }, /extra/]
  ]) {
    const campaign = saved()
    edit(campaign)
    const result = checkCampaign(campaign)
    assert.match(result, reason)
    assert.doesNotMatch(result, /[\r\n\u2028\u2029]/)
  }
})

await test('escapes NEXT LINE in unknown saved campaign settings', () => {
  const campaign = saved()
  assert.equal(checkCampaign(campaign), null)
  campaign.settings['extra\u0085line'] = true
  const result = checkCampaign(campaign)
  assert.match(result, /settings.*extra/)
  assert.doesNotMatch(result, /[\r\n\u0085\u2028\u2029]/, 'The validation reason must fit on one line')
  assert.match(result, /extra\\u0085line/)
})

await test('quotes line breaks in unknown keys at every validation level', () => {
  const key = 'extra\r\n\v\f\u001c\u001d\u001e\u0085\u2028\u2029line'
  const quoted = 'extra\\r\\n\\u000b\\f\\u001c\\u001d\\u001e\\u0085\\u2028\\u2029line'
  const viewport = { ...settings.viewport, [Symbol(key)]: true }
  for (const [input, message] of [
    [{ ...settings, [key]: true }, `Invalid settings key "${quoted}"`],
    [{ ...settings, viewport }, `Invalid viewport key "Symbol(${quoted})"`]
  ]) {
    assert.throws(() => makeCampaign(input), { message })
    assert.equal(checkCampaign({ ...saved(), settings: input }), message)
  }
  assert.equal(checkCampaign({ ...saved(), [key]: true }), `Invalid campaign key "${quoted}"`)
})

await test('returns a reason for malformed records without calling accessors or proxy traps', () => {
  for (const value of [undefined, null, 10, [], {}]) assert.match(checkCampaign(value), /campaign/)
  let read = false
  const trap = () => {
    read = true
    throw new Error('unexpected')
  }
  assert.match(checkCampaign({ ...saved(), get settings() { return trap() } }), /settings/)
  assert.match(checkCampaign({ ...saved(), trials: new Proxy([], { getPrototypeOf: trap }) }), /trials/)
  const trial = saved().trials[0]
  const trials = saved().trials.with(0, { ...trial, get build() { return trap() } })
  assert.match(checkCampaign({ ...saved(), trials }), /trials/)
  assert.equal(read, false)
})

await test('freezes the whole campaign and leaves the caller’s settings detached and writable', () => {
  const input = structuredClone(settings)
  const campaign = makeCampaign(input)
  assert.deepEqual(input, settings)
  assert.ok(Object.isFrozen(campaign.trials))
  assert.ok(campaign.trials.every(Object.isFrozen))
  assert.throws(() => { campaign.digest = 'changed' }, TypeError)
  assert.throws(() => { campaign.settings.testId = 'changed' }, TypeError)
  assert.throws(() => { campaign.trials[0].arm = 'B' }, TypeError)
  assert.throws(() => { campaign.settings.viewport.width = 1 }, TypeError)
  input.testId = 'changed'
  input.viewport.width = 1
  assert.deepEqual(campaign.settings, settings)
})
