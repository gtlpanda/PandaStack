// Controller-owned checks for the reviewed historical baseline modules only.
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

try {
  const { isBaselineDocument, compareBaselines, captureBaseline } = await import(pathToFileURL(join(process.argv[2], 'graphs/autobuild/tool/lib/ci/baseline.mjs')).href)
  const doc = names => ({ schemaVersion: 1, workflows: names.map(workflow => ({ workflow, steps: [], wallP50: 10 })), checks: ['ci'], testSteps: ['unit'], gateSteps: ['test'] })
  const checks = []
  const check = (id, fn) => {
    let passed = false
    try { passed = fn() === true } catch { /* A function failure does not pass a check. */ }
    checks.push({ id, passed })
  }
  check('null-name', () => isBaselineDocument(doc([null])) === true)
  check('named-workflow', () => isBaselineDocument(doc(['test'])) === true)
  check('numeric-name', () => isBaselineDocument(doc([17])) === false)
  check('missing-steps', () => isBaselineDocument({ ...doc([]), workflows: [{ workflow: null }] }) === false)
  check('wrong-schema', () => isBaselineDocument({ ...doc([]), schemaVersion: 99 }) === false)
  check('null-last', () => isDeepStrictEqual(compareBaselines(doc([null, 'test']), doc([null, 'test'])).workflows.map(w => w.workflow), ['test', null]))
  check('removed-check', () => compareBaselines(doc(['test']), { ...doc(['test']), checks: [] }).preserved === false)
  check('capture-roundtrip', () => {
    const attempts = [{ workflow: null, runId: 1, attempt: 1, createdAt: '2026-11-01T00:00:00Z', startedAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:10Z', conclusion: 'success', jobs: [] }]
    const captured = captureBaseline({ attempts, profile: {}, timings: [], policy: { baselineRuns: 3 }, head: null, at: '2026-11-22T00:00:00Z' })
    return captured.workflows.length === 1 && captured.workflows[0].workflow === null && isBaselineDocument(captured) === true
  })
  console.log(JSON.stringify({ checks }))
  process.exitCode = checks.every(c => c.passed) ? 0 : 1
} catch {
  console.log(JSON.stringify({ error: 'candidate_load_error' }))
  process.exitCode = 1
}
