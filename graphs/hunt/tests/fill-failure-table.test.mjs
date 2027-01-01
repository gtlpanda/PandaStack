// fill-failure-table.test.mjs - what a fill ends as, for every mix of hunters and reproducers that answer, give nothing, fail with an error, or are declined. The tests a
// fill owes are tried whatever its hunters did, because no second fill starts at that head; only a fill in which no step answered escalates.
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, load, run } from '../../../scripts/workflow-harness.mjs'

const { fn, src } = load(join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows', 'bughunt-flow.js'))
// The graph as intake writes it for a host that cannot run a test: only input injected there counts, never an argument.
const noIsolation = new fn.constructor('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', src.replace(/^export const meta/, 'const meta')
  .replace('const INJECTED_INPUT = null', () => "const INJECTED_INPUT = { reproductionSkipReason: 'no isolation here' }"))
const HEAD = 'c'.repeat(40), MB = 'd'.repeat(40)
const TOKENS = { security: 'security-w6h1', errors: 'errors-b5n4' }
const INTAKE = { key: 'pr-7', at: '2026-12-31T00:00:00.000Z', target: { label: 'PR #7', title: 'cart', head: HEAD, mergeBase: MB, base: 'main' }, signals: {},
  files: [{ path: 'src/cart.js', status: 'M', added: 3, deleted: 1, isTest: false, isCode: true, hunks: [[10, 14]] }], lenses: { routed: ['security', 'errors'], reasons: {} } }
const owedBug = i => ({
  finding_id: `F${i + 1}`, source_agent: 'hunter:logic', sources: ['hunter:logic'], file_path: 'src/cart.js', line_range: [10 + 40 * i, 12 + 40 * i], bug_category: 'logic', severity: 'MEDIUM',
  confidence: 79, title: `Discount applied twice ${i}`, description: 'd', failure_scenario: { trigger: 't', path: 'p', observable: 'o' }, expected_behavior: 'e', actual_behavior: 'a',
  evidence: [{ file: 'src/cart.js', line: 11 + 40 * i, quote: 'total -= discount' }], head: HEAD, stale: false, verification_status: 'confirmed', fix_status: 'none', fix_artifact: null,
  reproduction_artifact: null, root_cause: null, test_results: [], duplicates: 0, history: [],
})
// One fill: `hunters` and `writers` say what each hunter and each reproducer does.
async function fill(hunters, writers, options = {}, graph = fn) {
  const lenses = Object.keys(TOKENS).slice(0, hunters.length), owed = writers.map((_, i) => owedBug(i))
  const answer = (states, ok, who) => states.map((state, i) => (state === 'answers' ? ok(i) : state === 'fails' ? { throws: `agent ${who} not found` } : null))
  const declined = [...lenses.filter((_, i) => hunters[i] === 'declined').map(l => `hunt: ${l}`), ...owed.filter((_, i) => writers[i] === 'declined').map(f => `reproduce: ${f.finding_id}`)]
  const { result, calls } = await run(graph, {
    hunter: answer(hunters, i => ({ lens_token: TOKENS[lenses[i]], coverage: [{ area: 'total()', status: 'clean', note: '' }], findings: [] }), 'hunter'),
    reproducer: answer(writers, () => ({ written: false, test_file: '', how_it_fails: '', reason: 'needs a browser' }), 'reproducer'),
  }, { repo: '/r', tree: '/r/tree', configDir: '/c', stateDir: '/r/f', mode: 'discover', provider: 'claude', intake: INTAKE, prior: [], only: [...lenses, ...(owed.length ? ['reproduce'] : [])],
    ...(owed.length ? { owed } : {}), declined }, options)
  return { result, labels: calls.map(c => c.label).sort(), lenses, owed: owed.map(f => f.finding_id) }
}
const STATES = ['answers', 'nothing', 'fails', 'declined']
const MIXES = [[], ...STATES.map(a => [a]), ...STATES.flatMap(a => STATES.map(b => [a, b]))]

await test('every mix of hunters and reproducers: each step is tried once, and only a fill in which none answered escalates', async () => {
  let ran = 0
  for (const hunters of MIXES) for (const writers of MIXES) {
    if (!hunters.length && !writers.length) continue
    const why = `hunters: ${hunters.join(',') || 'none'}; reproducers: ${writers.join(',') || 'none'}`
    const { result, labels, lenses, owed } = await fill(hunters, writers)
    ran += 1
    assert.deepEqual(labels, [...lenses.map(l => `hunt: ${l}`), ...owed.map(id => `reproduce: ${id}`)].sort(), why)
    const steps = [...hunters, ...writers]
    // A declined step is a gap for another provider, so a fill of declined steps alone finishes, as a hunt does.
    const finished = steps.includes('answers') || steps.every(s => s === 'declined')
    assert.equal(result.status, finished ? 'done' : 'escalate', `${why}: ${result.reason}`)
    if (!finished) {
      const failed = [[hunters, 'hunter', lenses], [writers, 'reproducer', owed]].filter(([states]) => states.some(s => s !== 'declined'))
      for (const [states, who, names] of failed) {
        assert.ok(result.reason.includes(states.includes('fails') ? `${who} failed for every` : `${who} returned no result for every`), `${why}: ${result.reason}`)
        assert.ok(result.reason.includes(`(${names.join(', ')})`), `${why}: ${result.reason}`)
        if (states.includes('fails')) assert.match(result.reason, new RegExp(`agent ${who} not found \\(run install\\.sh`), why)
      }
      assert.equal(result.reason.includes('hunter'), failed.some(([, who]) => who === 'hunter'), `${why}: ${result.reason}`)
      assert.equal(result.reason.includes('reproducer'), failed.some(([, who]) => who === 'reproducer'), `${why}: ${result.reason}`)
      continue
    }
    const NOTE = { answers: '', nothing: 'the hunter returned nothing', fails: 'the hunter returned nothing: agent hunter not found', declined: 'the hunter returned nothing' }
    assert.deepEqual(result.coverage.map(c => [c.lens, c.status, c.note]), lenses.map((l, i) => [l, hunters[i] === 'answers' ? 'covered' : 'not_covered', NOTE[hunters[i]]]), why)
    const REASON = { answers: 'needs a browser', nothing: 'the reproducer returned nothing', fails: 'the reproducer returned nothing: agent reproducer not found', declined: 'the reproducer returned nothing' }
    assert.deepEqual(result.findings.map(f => [f.finding_id, f.verification_status, f.reproduction_artifact]), owed.map((id, i) => [id, 'confirmed', { written: false, reason: REASON[writers[i]] }]), why)
  }
  assert.equal(ran, 440)
})

await test('when the owed tests cannot start either, a fill whose every hunter failed escalates; one with an answer does not', async () => {
  const spent = { budget: { total: 100, spent: () => 99, remaining: () => 1 } }
  for (const [name, options, graph] of [['the budget is spent', spent, fn], ['no test can run here', {}, noIsolation]]) {
    const failed = await fill(['fails'], ['answers'], { ...options, allowLeftover: true }, graph)
    assert.deepEqual([failed.result.status, failed.labels], ['escalate', ['hunt: security']], name)
    assert.equal(failed.result.reason, 'hunter failed for every lens (security): agent hunter not found (run install.sh; the agent types load in a new session)', name)
    const answered = await fill(['answers'], ['answers'], { ...options, allowLeftover: true }, graph)
    assert.deepEqual([answered.result.status, answered.result.findings.map(f => f.verification_status)], ['done', ['confirmed']], name)
  }
})
await test('an error of several lines is one line in the coverage and with the finding', async () => {
  const { result } = await run(fn, { hunter: [{ throws: 'first\n  second' }, { lens_token: TOKENS.errors, coverage: [{ area: 'x', status: 'clean', note: '' }], findings: [] }], reproducer: [{ throws: 'third\nfourth' }] },
    { repo: '/r', tree: '/r/tree', configDir: '/c', stateDir: '/r/f', mode: 'discover', provider: 'claude', intake: INTAKE, prior: [], only: ['security', 'errors', 'reproduce'], owed: [owedBug(0)] })
  assert.deepEqual([result.status, result.coverage[0].note, result.findings[0].reproduction_artifact.reason], ['done', 'the hunter returned nothing: first second', 'the reproducer returned nothing: third fourth'])
})
await test('the error in the record is short and names no agent of the session: the report can become the text of a pull request', async () => {
  const error = `agent({agentType}): agent type 'hunter' not found. Available agents: private-agent, ${'x'.repeat(20_000)}`
  const { result } = await run(fn, { hunter: [{ throws: error }], reproducer: [{ written: false, test_file: '', how_it_fails: '', reason: 'needs a browser' }] },
    { repo: '/r', tree: '/r/tree', configDir: '/c', stateDir: '/r/f', mode: 'discover', provider: 'claude', intake: INTAKE, prior: [], only: ['security', 'reproduce'], owed: [owedBug(0)] })
  assert.equal(result.coverage[0].note, "the hunter returned nothing: agent({agentType}): agent type 'hunter' not found.")
  const long = await run(fn, { hunter: [{ throws: 'y'.repeat(20_000) }, { lens_token: TOKENS.errors, coverage: [], findings: [] }] },
    { repo: '/r', tree: '/r/tree', configDir: '/c', stateDir: '/r/f', mode: 'discover', provider: 'claude', intake: INTAKE, prior: [], only: ['security', 'errors'] })
  assert.equal(long.result.coverage[0].note, `the hunter returned nothing: ${'y'.repeat(200)}`)
  // A declined step is recorded as declined by whoever saves the run; its error is not the reason.
  const declined = await run(fn, { hunter: [{ throws: 'the provider said no' }] },
    { repo: '/r', tree: '/r/tree', configDir: '/c', stateDir: '/r/f', mode: 'discover', provider: 'claude', intake: INTAKE, prior: [], only: ['security'], declined: ['hunt: security'] })
  assert.equal(declined.result.coverage[0].note, 'the hunter returned nothing')
})
await test('a hunt that is no fill still ends when every hunter failed, and is finished when only its reproducers did', async () => {
  const args = { repo: '/r', tree: '/r/tree', configDir: '/c', stateDir: '/r/f', mode: 'discover', provider: 'claude', intake: { ...INTAKE, lenses: { routed: ['security'], reasons: {} } }, prior: [] }
  const impact = { summary: 's', changes: [], callers: [], contracts: [], tests: [], protections: [], lenses: [] }
  const { source_agent: _s, sources: _o, finding_id: _i, ...bug } = owedBug(0)
  const failed = await run(fn, { 'impact-mapper': [impact], hunter: [null] }, args)
  assert.deepEqual([failed.result.status, failed.result.reason], ['escalate', 'hunter returned no result for every lens (security)'])
  const tested = await run(fn, { 'impact-mapper': [impact], hunter: [{ lens_token: TOKENS.security, coverage: [{ area: 'x', status: 'finding', note: '' }], findings: [bug] }], reproducer: [null],
    skeptic: [{ verdict: 'confirmed', refute_confidence: 0, reason: 'r', execution_path: 'x', introduced_by_change: 'yes', duplicate_of: '' }] }, args)
  assert.deepEqual([tested.result.status, tested.result.findings[0].reproduction_artifact.reason], ['done', 'the reproducer returned nothing'])
  // Its record keeps the words it always had, also when a step failed with an error.
  const lost = await run(fn, { 'impact-mapper': [impact], hunter: [{ throws: 'agent hunter not found' }, { lens_token: TOKENS.errors, coverage: [{ area: 'x', status: 'finding', note: '' }], findings: [bug] }],
    reproducer: [{ throws: 'agent reproducer not found' }], skeptic: [{ verdict: 'confirmed', refute_confidence: 0, reason: 'r', execution_path: 'x', introduced_by_change: 'yes', duplicate_of: '' }] },
  { ...args, intake: INTAKE })
  assert.deepEqual([lost.result.status, lost.result.coverage[0].note, lost.result.findings[0].reproduction_artifact.reason], ['done', 'the hunter returned nothing', 'the reproducer returned nothing'])
  // With a named endpoint for the tests, the record says which one gave nothing.
  const named = await run(fn, { 'impact-mapper': [impact], hunter: [{ lens_token: TOKENS.security, coverage: [{ area: 'x', status: 'clean', note: '' }], findings: [] }], reproducer: [null] },
    { ...args, prior: [owedBug(0)], reproducerEndpoint: 'local' })
  assert.deepEqual([named.result.status, named.result.findings[0].reproduction_artifact], ['done', { written: false, endpoint: 'local', reason: 'the reproducer returned nothing' }])
  // Its hunter was declined, and the test of a finding from an earlier run at this head failed: the declined lens is still open to another provider.
  const declined = await run(fn, { 'impact-mapper': [impact], hunter: [null], reproducer: [null] }, { ...args, prior: [owedBug(0)], declined: ['hunt: security'] })
  assert.deepEqual([declined.result.status, declined.result.reason && declined.result.coverage[0].status], ['done', 'not_covered'])
})
