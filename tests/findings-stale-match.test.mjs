// findings-stale-match.test.mjs - a report that matches a finding that was refuted and later went stale (an earlier hunt did not find it again) is checked again, and is not
// hidden behind the old refutation. A milder report still never lowers a finding.
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, load, run } from '../scripts/workflow-harness.mjs'
import { OPEN, mergeFindings } from '../core/skills/findings/findings.mjs'

const [H1, H2, H3] = ['1', '2', '3'].map(c => c.repeat(40)), MB = 'd'.repeat(40)
const candidate = (severity, title, more = {}) => ({
  source_agent: 'hunter:logic', file_path: 'src/cart.js', line_range: [10, 12], bug_category: 'logic', severity, confidence: 60, title, description: `about: ${title}`,
  failure_scenario: { trigger: title, path: 'src/cart.js:10', observable: 'o' }, expected_behavior: `expected: ${title}`, actual_behavior: `actual: ${title}`,
  evidence: [{ file: 'src/cart.js', line: 11, quote: 'total -= discount * quantity' }], ...more,
})
const OLD = candidate('HIGH', 'Payment is charged twice')
const NEW = candidate('LOW', 'Rounding differs by one cent', { source_agent: 'hunter:errors', bug_category: 'errors', line_range: [11, 13] })
// The old finding as the hunt at H1 left it; with `gone`, a hunt at H2 did not find it again.
function known(status, { gone }) {
  const found = mergeFindings([], [OLD], H1).findings.map(f => ({ ...f, verification_status: status }))
  return gone ? mergeFindings(found, [], H2).findings : found
}

await test('a refuted finding that went stale is checked again when it is reported, and its history says so', () => {
  const [f] = mergeFindings(known('refuted', { gone: true }), [OLD], H3).findings
  assert.deepEqual([f.finding_id, f.stale, f.head, f.verification_status, OPEN(f)], ['F1', false, H3, 'candidate', true])
  assert.deepEqual(f.history.map(({ field, from, to }) => [field, from, to]), [['verification_status', 'refuted', 'candidate']])
})
await test('a refuted finding that did not go stale stays refuted, at a new head and at its own', () => {
  for (const head of [H1, H2]) {
    const [f] = mergeFindings(known('refuted', { gone: false }), [OLD], head).findings
    assert.deepEqual([f.verification_status, f.stale, f.history], ['refuted', false, []])
  }
  assert.equal(mergeFindings(known('refuted', { gone: true }), [], H3).findings[0].verification_status, 'refuted', 'nobody reported it')
})
await test('on purpose: a milder report never lowers a finding or takes its title, stale or not', () => {
  for (const status of ['confirmed', 'refuted']) for (const gone of [true, false]) {
    const [f] = mergeFindings(known(status, { gone }), [NEW], H3).findings
    assert.deepEqual([f.severity, f.title, f.also_reported_as], ['HIGH', OLD.title, ['Rounding differs by one cent (errors)']], `${status} ${gone}`)
  }
})
await test('through the graph: the skeptic is asked about a stale refuted finding that is reported again, and it counts', async () => {
  const { fn } = load(join(dirname(fileURLToPath(import.meta.url)), '..', 'graphs', 'hunt', 'workflows', 'bughunt-flow.js'))
  const { source_agent: _, ...bug } = OLD
  const intake = { key: 'pr-7', target: { label: 'PR #7', title: 'cart', head: H3, mergeBase: MB, base: 'main' }, signals: {}, lenses: { routed: ['logic'], reasons: { logic: 'signal' } },
    files: [{ path: 'src/cart.js', status: 'M', added: 3, deleted: 1, isTest: false, isCode: true, hunks: [[10, 14]] }] }
  const { result } = await run(fn, {
    'impact-mapper': [{ summary: 's', changes: [], callers: [], contracts: [], tests: [], protections: [], lenses: [] }],
    hunter: [{ lens_token: 'logic-q4m7', coverage: [{ area: 'total()', status: 'finding', note: '' }], findings: [bug] }],
    skeptic: [{ verdict: 'confirmed', refute_confidence: 0, reason: 'r', execution_path: 'x', introduced_by_change: 'yes', duplicate_of: '' }],
    reproducer: [{ written: false, test_file: '', how_it_fails: '', reason: 'needs a browser' }],
  }, { repo: '/r', tree: '/r/tree', configDir: '/c', stateDir: '/r/pr-7', mode: 'discover', provider: 'codex', intake, prior: known('refuted', { gone: true }) })
  assert.deepEqual(result.findings.map(f => [f.finding_id, f.severity, f.verification_status, f.stale]), [['F1', 'HIGH', 'confirmed', false]])
})
