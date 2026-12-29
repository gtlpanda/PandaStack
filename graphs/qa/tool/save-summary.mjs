// Validate a campaign's measured samples and summarize paired save deltas.
import { types } from 'node:util'
import { fields } from '../../../core/skills/native-runtime/boundary.mjs'
import { checkCampaign, quoteKey } from './save-campaign.mjs'

const trialKeys = ['index', 'set', 'pair', 'arm', 'build']
const sampleKeys = new Set([...trialKeys, 'campaignDigest', 'phase', 'status', 'durationMs', 'readbackOk'])
const microsecondsPerMs = 1000
const milliseconds = microseconds => microseconds / microsecondsPerMs
const inconclusive = reason => ({ verdict: 'INCONCLUSIVE', reason, ab: null, aa: null })

function sampleFields(value, label) {
  const invalid = `${label} must be a plain data record`
  if (types.isBoxedPrimitive(value)) throw new Error(invalid)
  let sample
  try {
    sample = fields(value)
  } catch {
    throw new Error(invalid)
  }
  for (const key of Object.keys(sample)) {
    if (!sampleKeys.has(key)) throw new Error(`${label} has unknown key ${quoteKey(key)}`)
  }
  for (const key of sampleKeys) {
    if (!Object.hasOwn(sample, key)) throw new Error(`${label} is missing ${key}`)
  }
  return sample
}

function measuredDuration(value, trial, { digest, settings }) {
  const label = `Sample ${trial.index}`
  const sample = sampleFields(value, label)
  if (sample.campaignDigest !== digest) throw new Error(`${label} digest does not match the campaign`)
  for (const key of trialKeys) {
    if (sample[key] !== trial[key]) throw new Error(`${label} ${key} does not match the scheduled trial`)
  }
  if (sample.phase !== 'measured') throw new Error(`${label} must be measured`)
  if (sample.status === 'timeout') throw new Error(`${label} timed out`)
  if (sample.status === 'failed') throw new Error(`${label} failed`)
  if (sample.status !== 'ok') throw new Error(`${label} has invalid status`)
  if (sample.readbackOk !== true) throw new Error(`${label} failed readback`)
  if (!Number.isFinite(sample.durationMs) || sample.durationMs < 0) {
    throw new Error(`${label} duration must be a finite nonnegative number`)
  }
  if (sample.durationMs > settings.trialTimeoutMs) throw new Error(`${label} exceeds the trial timeout`)
  // Round each admitted duration to whole microseconds before pairing.
  return Math.round(sample.durationMs * microsecondsPerMs) + 0
}

function statistics(deltasUs) {
  const sorted = deltasUs.toSorted((a, b) => a - b)
  const middle = sorted.length / 2
  const minUs = sorted[0]
  const maxUs = sorted.at(-1)
  return {
    minUs,
    maxUs,
    summary: {
      deltasMs: deltasUs.map(milliseconds),
      medianMs: milliseconds((sorted[middle - 1] + sorted[middle]) / 2),
      spreadMs: { min: milliseconds(minUs), max: milliseconds(maxUs) }
    }
  }
}

export function summarizeCampaign(campaign, samples) {
  const campaignProblem = checkCampaign(campaign)
  if (campaignProblem !== null) return inconclusive(campaignProblem)
  if (types.isProxy(samples) || !Array.isArray(samples) || Object.getPrototypeOf(samples) !== Array.prototype) {
    return inconclusive('Samples must be an ordinary array')
  }
  const { trials, settings } = campaign
  if (samples.length !== trials.length) return inconclusive(`Expected ${trials.length} measured samples`)
  const pairs = []
  try {
    for (const trial of trials) {
      const entry = Object.getOwnPropertyDescriptor(samples, String(trial.index - 1))
      if (!entry) return inconclusive(`Sample ${trial.index} is missing`)
      if (!entry.enumerable || !Object.hasOwn(entry, 'value')) {
        return inconclusive(`Sample ${trial.index} must be an own enumerable data entry`)
      }
      const pair = pairs[trial.pair - 1] ??= {}
      pair[trial.arm] = measuredDuration(entry.value, trial, campaign)
    }
  } catch (error) {
    return inconclusive(error.message)
  }
  if (Reflect.ownKeys(samples).length !== trials.length + 1) return inconclusive('Samples contain extra properties')

  const { summary: ab, minUs: abMin, maxUs: abMax } = statistics(pairs.map(({ A, B }) => B - A))
  const { summary: aa, minUs: aaMin, maxUs: aaMax } = statistics(pairs.map(({ A1, A2 }) => A2 - A1))
  // The median converts once from exact half-microseconds. Keep the threshold as declared.
  if (Math.abs(ab.medianMs) < settings.thresholdMs) {
    return { verdict: 'NO_MEANINGFUL_CHANGE', reason: 'Median change is inside the threshold', ab, aa }
  }
  if (abMin <= aaMax && aaMin <= abMax) {
    return { verdict: 'INCONCLUSIVE', reason: 'A/B spread overlaps the A/A control', ab, aa }
  }
  const slower = ab.medianMs > 0
  return {
    verdict: slower ? 'SLOWER' : 'FASTER',
    reason: `Median ${slower ? 'slowdown' : 'speedup'} reaches the threshold and clears the A/A control`,
    ab,
    aa
  }
}
