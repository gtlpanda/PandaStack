// reproduce-fill-all-failed.test.mjs - a fill that only writes tests, where no reproducer could start: it did nothing, so it
// escalates with the agent error and the install hint, as a fill whose every hunter failed does.
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, load, run } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, saveRun } from '../../../core/skills/findings/findings.mjs'
import { openFindings } from '../skills/bughunt/lens-providers.mjs'

const { fn } = load(join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows', 'bughunt-flow.js'))
const HEAD = 'c'.repeat(40), MB = 'd'.repeat(40), AT = '2026-12-29T00:00:00.000Z'
const INTAKE = { key: 'pr-7', at: AT, target: { label: 'PR #7', title: 'cart', head: HEAD, mergeBase: MB, base: 'main' }, signals: {},
  files: [{ path: 'src/cart.js', status: 'M', added: 3, deleted: 1, isTest: false, isCode: true, hunks: [[10, 14]] }],
  lenses: { routed: ['logic'], reasons: { logic: 'signal' } } }
const BUG = { file_path: 'src/cart.js', line_range: [10, 12], bug_category: 'logic', severity: 'LOW', confidence: 85, title: 'Discount applied twice', description: 'd',
  failure_scenario: { trigger: 'one item', path: 'src/cart.js:10', observable: 'negative total' }, expected_behavior: 'e', actual_behavior: 'a',
  evidence: [{ file: 'src/cart.js', line: 11, quote: 'total -= discount' }] }
const IMPACT = { summary: 's', changes: [], callers: [], contracts: [], tests: [], protections: [], lenses: [] }
const HUNTED = { lens_token: 'logic-q4m7', coverage: [{ area: 'total()', status: 'finding', note: '' }], findings: [BUG] }
const SKEPTIC = { verdict: 'confirmed', refute_confidence: 0, reason: 'r', execution_path: 'x', introduced_by_change: 'yes', duplicate_of: '' }
const COMMON = { repo: '/r', tree: '/r/tree', configDir: '/c', mode: 'discover', intake: INTAKE, prior: [] }

// A tests-only fill on Claude of as many of the hunt's findings as `reproducers` answers for.
async function fillWith(reproducers, extra = {}) {
  const other = { ...BUG, line_range: [100, 102], bug_category: 'errors', title: 'Empty cart is never refused', evidence: [{ file: 'src/cart.js', line: 101, quote: 'return items' }] }
  const hunt = await run(fn, { 'impact-mapper': [IMPACT], hunter: [{ ...HUNTED, findings: [BUG, other].slice(0, reproducers.length) }], skeptic: reproducers.map(() => SKEPTIC) },
    { ...COMMON, stateDir: '/r/pr-7', provider: 'codex', elsewhere: { reproduce: 'claude' } })
  const owed = openFindings(saveRun(emptyLedger('pr-7'), INTAKE, hunt.result, AT), 'claude')
  assert.equal(owed.length, reproducers.length)
  const { result } = await run(fn, { reproducer: reproducers }, { ...COMMON, stateDir: '/r/f', provider: 'claude', only: ['reproduce'], owed, ...extra })
  return result
}
const NO_TEST = { written: false, test_file: '', how_it_fails: '', reason: 'needs a browser' }

await test('it escalates too when they return nothing and no error is known, and names each finding', async () => {
  const { status, reason } = await fillWith([null, null])
  assert.deepEqual([status, reason], ['escalate', 'reproducer returned no result for every finding (F1, F2)'])
})
await test('a fill in which one reproducer answered is finished, and so is one whose every reproducer was declined', async () => {
  assert.equal((await fillWith([{ throws: 'limit reached' }, NO_TEST])).status, 'done')
  assert.equal((await fillWith([null], { declined: ['reproduce: F1'] })).status, 'done')
})

await test('a tests-only fill whose every reproducer failed to start escalates with the agent error and the install hint', async () => {
  // Codex hunts, confirms F1 and leaves its test to Claude.
  const hunt = await run(fn, { 'impact-mapper': [IMPACT], hunter: [HUNTED], skeptic: [SKEPTIC] },
    { ...COMMON, stateDir: '/r/pr-7', provider: 'codex', elsewhere: { reproduce: 'claude' } })
  const owed = openFindings(saveRun(emptyLedger('pr-7'), INTAKE, hunt.result, AT), 'claude')
  assert.deepEqual(owed.map(f => f.finding_id), ['F1'])

  const { result, calls } = await run(fn, { reproducer: [{ throws: 'agent reproducer not found' }] },
    { ...COMMON, stateDir: '/r/f', provider: 'claude', only: ['reproduce'], owed })
  assert.deepEqual(calls.map(c => c.label), ['reproduce: F1'], 'the fill was accepted and asked for the test of F1')

  assert.equal(result.status, 'escalate', `BUGHUNT-F5 a tests-only fill where no reproducer ran ends as "${result.status}": ${result.reason}`)
  assert.match(result.reason, /agent reproducer not found/, `BUGHUNT-F5 the reason drops the agent error: ${result.reason}`)
  assert.match(result.reason, /install\.sh/, `BUGHUNT-F5 the reason drops the install hint: ${result.reason}`)
})
