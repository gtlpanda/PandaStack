import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { load, run } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, ledgerProblems, saveRun, disposition } from '../../../core/skills/findings/findings.mjs'

const { fn } = load(fileURLToPath(new URL('../workflows/bughunt-flow.js', import.meta.url)))
const target = { head: 'c'.repeat(40), mergeBase: 'd'.repeat(40), label: 'test', title: 'test' }
async function coverage(file, areas, token = 'logic-q4m7') {
  const intake = {
    target, files: [], signals: {}, untrusted: {}, acceptance: { file },
    lenses: { routed: ['logic'], reasons: { logic: 'always' } },
  }
  const impact = { summary: '', changes: [], callers: [], contracts: [], tests: [], protections: [], lenses: [] }
  const { result } = await run(fn, {
    'impact-mapper': [impact],
    hunter: [{ lens_token: token, findings: [], coverage: areas.map(area => ({ area, status: 'not_covered', note: '' })) }],
  }, { repo: '/tmp/repo', tree: '/tmp/tree', configDir: '/tmp/config', stateDir: '/tmp/state', mode: 'discover', intake, prior: [] })
  assert.equal(result.status, 'done')
  return result.coverage.find(c => c.lens === 'logic')
}

test('acceptance path matching is literal, counts entries once, and searches past a rejected occurrence', async () => {
  const file = 'config/features+[v1].json'
  const got = await coverage(file, [`old-${file}; (${file}) and ${file}.`, `${file}..`, `${file}.!`])
  assert.deepEqual(got, { lens: 'logic', status: 'covered', note: '3 area(s) settled by acceptance runs', areas: 3, settled: 3 })
})

test('path boundary characters cannot settle lookalikes or filename suffixes', async () => {
  const file = 'features.json'
  for (const char of ['a', 'Z', '0', '_', '/', '-']) {
    for (const area of [char + file, file + char, file + '.' + char]) {
      const got = await coverage(file, [area])
      assert.deepEqual(got, { lens: 'logic', status: 'partial', note: '1 area(s) not examined', areas: 1 }, area)
    }
  }
  assert.equal((await coverage(file, ['.' + file])).status, 'partial')
  assert.equal((await coverage('features+[v1].json', ['featuresv.json'])).status, 'partial')
})

test('no areas and wrong lens tokens retain their original coverage shape', async () => {
  assert.deepEqual(await coverage('features.json', []), {
    lens: 'logic', status: 'partial', note: 'the hunter listed no areas examined', areas: 0,
  })
  assert.deepEqual(await coverage('features.json', ['features.json'], 'wrong'), {
    lens: 'logic', status: 'not_covered', note: 'the hunter did not read its lens reference; its findings were discarded', areas: 0,
  })
})

const entry = { id: 'HF-A', test: 'a.test.mjs', verdict: null, reason: null }
test('acceptance validation rejects missing fields, primitive entries, and non-string paths', () => {
  const malformed = [[], false, 0, 'x', { ...entry, test: 0 }, { ...entry, id: null }, { ...entry, verdict: undefined }, { ...entry, reason: undefined }]
  for (const value of malformed) {
    const problems = ledgerProblems({ ...emptyLedger('test'), acceptance: [value] })
    assert.ok(problems.length, JSON.stringify(value))
    assert.ok(problems.every(p => p.startsWith('acceptance')))
  }
})

test('finished saves clear empty or missing flips and do not alias or mutate intake entries', () => {
  const ledger = { ...emptyLedger('test'), acceptance: [{ ...entry, verdict: 'PASS' }] }
  for (const acceptance of [undefined, null, {}, { flips: [] }]) {
    const saved = saveRun(ledger, { target, acceptance }, { status: 'done', findings: [] }, 't1')
    assert.equal(saved.acceptance, null)
  }
  const flips = [{ id: entry.id, test: entry.test }]
  const saved = saveRun(ledger, { target, acceptance: { flips } }, { status: 'done', findings: [] }, 't1')
  saved.acceptance[0].verdict = 'ERROR'
  assert.deepEqual(flips, [{ id: entry.id, test: entry.test }])
  assert.equal(ledger.acceptance[0].verdict, 'PASS')
})

test('missing verdicts and empty error reasons cannot produce pass', () => {
  for (const [acceptance, reason] of [
    [{ ...entry, verdict: undefined }, 'no run was recorded'],
    [{ ...entry, verdict: 'ERROR', reason: '' }, 'no reason was recorded'],
  ]) {
    assert.deepEqual(disposition({ ...emptyLedger('test'), acceptance: [acceptance] }), {
      disposition: 'manual_review', because: [`HF-A acceptance not run: ${reason}`],
    })
  }
})
