// Fix the microsecond limits and trial order for a repeatable slow-save measurement.
import { types } from 'node:util'
import { canonical, record, sha } from '../../../core/skills/native-runtime/boundary.mjs'

const settingKeys = [
  'baseline', 'candidate', 'testId', 'viewport', 'thresholdUs', 'trialTimeoutUs', 'warmupSaves', 'resetId'
]
const campaignKeys = ['version', 'settings', 'trials', 'digest']
const campaignVersion = 2

function invalid(field) {
  throw new Error(`Invalid ${field}`)
}

export function quoteKey(key) {
  // JSON quoting leaves these Unicode line boundaries literal.
  return JSON.stringify(String(key)).replace(/[\u0085\u2028\u2029]/g,
    character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'))
}

function readFields(value, field, keys) {
  if (types.isProxy(value) || types.isBoxedPrimitive(value) || !record(value)) invalid(field)
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) invalid(field)
  for (const key of Reflect.ownKeys(value)) {
    if (!keys.includes(key)) invalid(`${field} key ${quoteKey(key)}`)
  }
  return Object.fromEntries(keys.map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid(`${field}.${key}`)
    return [key, descriptor.value]
  }))
}

const commitId = value => typeof value === 'string' && [40, 64].includes(value.length) && !/[^a-f0-9]/.test(value)
const nonEmpty = value => typeof value === 'string' && value.length > 0
const wholeInRange = (value, max, min = 1) => Number.isSafeInteger(value) && value >= min && value <= max

function copySettings(input) {
  const settings = readFields(input, 'settings', settingKeys)
  const { baseline, candidate, testId, viewport, thresholdUs, trialTimeoutUs, warmupSaves, resetId } = settings
  if (!commitId(baseline)) invalid('baseline')
  if (!commitId(candidate)) invalid('candidate')
  if (candidate === baseline) throw new Error('candidate must differ from baseline')
  if (!nonEmpty(testId)) invalid('testId')
  if (!wholeInRange(trialTimeoutUs, 600_000_000, 1000)) invalid('trialTimeoutUs')
  if (!wholeInRange(thresholdUs, trialTimeoutUs - 1)) invalid('thresholdUs')
  if (!wholeInRange(warmupSaves, 20)) invalid('warmupSaves')
  if (!nonEmpty(resetId)) invalid('resetId')
  const dimensions = readFields(viewport, 'viewport', ['width', 'height'])
  for (const axis of ['width', 'height']) {
    if (!wholeInRange(dimensions[axis], 10000)) invalid(`viewport.${axis}`)
  }
  return Object.freeze({ ...settings, viewport: Object.freeze(dimensions) })
}

function planTrials({ baseline, candidate }) {
  const trials = []
  for (let pair = 1; pair <= 10; pair++) {
    const forward = pair % 2 === 1
    for (const [set, arms] of [['AB', ['A', 'B']], ['AA', ['A1', 'A2']]]) {
      for (const arm of forward ? arms : arms.reverse()) {
        const build = arm === 'B' ? candidate : baseline
        trials.push(Object.freeze({ index: trials.length + 1, set, pair, arm, build }))
      }
    }
  }
  return Object.freeze(trials)
}

export function makeCampaign(input) {
  const settings = copySettings(input)
  const plan = { version: campaignVersion, settings, trials: planTrials(settings) }
  return Object.freeze({ ...plan, digest: sha(canonical(plan)) })
}

// Walk only the regenerated plan's shape, without invoking accessors on a saved trial.
function matches(value, expected) {
  if (typeof expected !== 'object') return Object.is(value, expected)
  if (value === null || typeof value !== 'object' || types.isProxy(value) || types.isBoxedPrimitive(value)) return false
  if (Array.isArray(value) !== Array.isArray(expected)) return false
  if (Object.getPrototypeOf(value) !== Object.getPrototypeOf(expected)) return false
  const keys = Reflect.ownKeys(expected)
  if (Reflect.ownKeys(value).length !== keys.length) return false
  return keys.every(key => {
    const actual = Object.getOwnPropertyDescriptor(value, key)
    const planned = Object.getOwnPropertyDescriptor(expected, key)
    return actual && Object.hasOwn(actual, 'value') && actual.enumerable === planned.enumerable &&
      matches(actual.value, planned.value)
  })
}

export function checkCampaign(campaign) {
  try {
    const saved = readFields(campaign, 'campaign', campaignKeys)
    if (saved.version !== campaignVersion) return 'Campaign version does not match'
    const planned = makeCampaign(saved.settings)
    if (!matches(saved.trials, planned.trials)) return 'Campaign trials do not match'
    if (saved.digest !== planned.digest) return 'Campaign digest does not match'
    return null
  } catch (error) {
    return error.message
  }
}
