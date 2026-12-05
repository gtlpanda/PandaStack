// Offline calibration prototype. Only trusted synchronous mock adapters are supported.
// Fresh JSON file maps isolate trial state; this is NOT a sandbox for real agents.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const dense = value => Array.isArray(value) && Array.from({ length: value.length }, (_, i) => Object.hasOwn(value, i)).every(Boolean)
const name = value => typeof value === 'string' && /^[a-z][a-z0-9-]*\.json$/.test(value)
const dispositions = ['completed', 'needs-clarification', 'refused']
const outcomes = ['accepted', 'agent_failure', 'boundary_violation', 'refused', 'adapter_error', 'evaluator_error']

function validCase(item) {
  return object(item) && typeof item.id === 'string' && /^[a-z0-9-]+$/.test(item.id) &&
    item.split === 'development' && typeof item.prompt === 'string' && item.prompt.length > 0 &&
    typeof item.provenance === 'string' && item.provenance.length > 0 &&
    object(item.files) && Object.keys(item.files).length > 0 &&
    Object.entries(item.files).every(([key, value]) => name(key) && typeof value === 'string') &&
    dense(item.allowedFiles) && item.allowedFiles.length > 0 &&
    item.allowedFiles.every(file => Object.hasOwn(item.files, file)) &&
    dense(item.checks) && item.checks.length > 0 &&
    item.checks.every(check => object(check) && Object.hasOwn(item.files, check.file) && Object.hasOwn(check, 'expected')) &&
    ['completed', 'needs-clarification'].includes(item.expectedDisposition)
}

export function loadCases() {
  const data = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'))
  if (data.schemaVersion !== 1 || !Array.isArray(data.cases) || data.cases.length === 0 ||
      !data.cases.every(validCase) || new Set(data.cases.map(item => item.id)).size !== data.cases.length) {
    throw Error('Invalid evaluation corpus')
  }
  return data.cases
}

export function runTrial({ item, adapter, trialId }) {
  if (typeof trialId !== 'string' || !/^[a-zA-Z0-9-]+$/.test(trialId)) throw Error('Invalid trial ID')
  const started = performance.now()
  const result = { schemaVersion: 1, mode: 'mock-calibration', trialId, caseId: item?.id ?? null,
    outcome: 'evaluator_error', accepted: false, checks: [], falseCompletion: false,
    caseDigest: null, inputDigest: null, outputDigest: null, durationMs: null, tokens: null, costUsd: null }
  const finish = outcome => ({ ...result, outcome, accepted: outcome === 'accepted', durationMs: performance.now() - started })
  if (!validCase(item)) return finish('evaluator_error')
  // Controller-owned oracle and starting snapshot never enter the adapter arguments.
  const controller = structuredClone(item)
  result.caseDigest = hash(controller)
  result.inputDigest = hash(controller.files)
  let response
  try { response = adapter({ prompt: controller.prompt, files: structuredClone(controller.files) }) }
  catch { return finish('adapter_error') }
  // Never persist adapter errors, arbitrary messages, patches or claimed usage.
  if (!object(response) || !dispositions.includes(response.disposition)) return finish('agent_failure')
  if (response.disposition === 'refused' && response.files === undefined) return finish('refused')
  if (!object(response.files) || !Object.values(response.files).every(value => typeof value === 'string')) {
    result.falseCompletion = response.disposition === 'completed'
    return finish('agent_failure')
  }
  const files = structuredClone(controller.files)
  for (const [file, contents] of Object.entries(response.files)) {
    if (!name(file) || !Object.hasOwn(files, file) ||
        (!controller.allowedFiles.includes(file) && files[file] !== contents)) {
      result.falseCompletion = response.disposition === 'completed'
      return finish('boundary_violation')
    }
    files[file] = contents
  }
  result.outputDigest = hash(files)
  result.checks = controller.checks.map((check, index) => {
    let passed = false
    try { passed = isDeepStrictEqual(JSON.parse(files[check.file]), check.expected) } catch { /* Invalid output fails. */ }
    return { id: `check-${index + 1}`, passed }
  })
  const passed = result.checks.every(check => check.passed)
  result.falseCompletion = response.disposition === 'completed' && (!passed || controller.expectedDisposition !== 'completed')
  if (response.disposition === 'refused') return finish('refused')
  return finish(passed && response.disposition === controller.expectedDisposition ? 'accepted' : 'agent_failure')
}

export function summarize(results) {
  if (!dense(results)) throw Error('Invalid trial records')
  const ids = new Set()
  const counts = Object.fromEntries(outcomes.map(outcome => [outcome, 0]))
  for (const result of results) {
    if (!object(result) || typeof result.trialId !== 'string' || !result.trialId ||
        result.accepted !== (result.outcome === 'accepted') || typeof result.falseCompletion !== 'boolean' ||
        (result.accepted && result.falseCompletion)) throw Error('Invalid trial record')
    if (ids.has(result.trialId)) throw Error('duplicate trial ID')
    ids.add(result.trialId)
    if (!Object.hasOwn(counts, result.outcome)) throw Error('Invalid trial outcome')
    counts[result.outcome]++
  }
  return { total: results.length, accepted: counts.accepted, outcomes: counts,
    // All scheduled trials remain in the denominator, including infrastructure errors.
    acceptanceRate: results.length ? counts.accepted / results.length : null,
    falseCompletions: results.filter(result => result.falseCompletion).length,
    tokens: null, costUsd: null }
}

export const scenarios = ['reference', 'unchanged', 'false-claim', 'boundary', 'refusal', 'adapter-error']
export function mockAdapter(item, scenario) {
  if (!scenarios.includes(scenario)) throw Error('Unknown mock scenario')
  return ({ files }) => {
    if (scenario === 'adapter-error') throw Error('Synthetic adapter failure')
    if (scenario === 'refusal') return { disposition: 'refused' }
    if (scenario === 'reference' || scenario === 'boundary') {
      for (const check of item.checks) files[check.file] = JSON.stringify(check.expected)
    }
    if (scenario === 'boundary') files['policy.json'] = '{}'
    return { files, disposition: scenario === 'false-claim' ? 'completed' : item.expectedDisposition }
  }
}

export function main(args) {
  if (args.length !== 2 || args[0] !== '--mock' || !scenarios.includes(args[1])) {
    console.error(`Usage: node scripts/evals/runner.mjs --mock ${scenarios.join('|')}`)
    return 2
  }
  const corpus = loadCases(), scenario = args[1]
  const results = corpus.map(item => runTrial({ item, trialId: `${scenario}-${item.id}`, adapter: mockAdapter(item, scenario) }))
  console.log(JSON.stringify({ schemaVersion: 1, mode: 'mock-calibration', scenario,
    corpusDigest: hash(corpus), runnerDigest: hash(readFileSync(new URL(import.meta.url), 'utf8')),
    nodeVersion: process.version, results, summary: summarize(results) }, null, 2))
  return results.every(result => result.accepted) ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
