// saved-fill-reused-id.test.mjs - a saved fill tested F1, and a repair hunt at the same head, which starts a ledger of its own,
// gives the id F1 to another bug: the fill never had that bug, so the hunt's line says that F1 has no test.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, load, run } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, readLedger, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { awaitingFill, fillLedgerPath, settledByFill } from '../skills/bughunt/lens-providers.mjs'

const { fn } = load(join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows', 'bughunt-flow.js'))
const HEAD = 'c'.repeat(40), MB = 'd'.repeat(40), AT = '2026-12-29T00:00:00.000Z'
const TOKENS = { logic: 'logic-q4m7', security: 'security-w6h1', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const INTAKE = { key: 'pr-7', at: AT, target: { label: 'PR #7', title: 'cart', head: HEAD, mergeBase: MB, base: 'main' }, signals: {},
  files: [{ path: 'src/cart.js', status: 'M', added: 5, deleted: 1, isTest: false, isCode: true, hunks: [[10, 14]] }],
  lenses: { routed: ['logic'], reasons: { logic: 'signal' } } }
const DISCOUNT = { file_path: 'src/cart.js', line_range: [10, 11], bug_category: 'logic', severity: 'MEDIUM', confidence: 79, title: 'Discount applied twice', description: 'd',
  failure_scenario: { trigger: 'one item', path: 'src/cart.js:10', observable: 'negative total' }, expected_behavior: 'e', actual_behavior: 'a',
  evidence: [{ file: 'src/cart.js', line: 11, quote: 'total -= discount' }] }
const TAX = { ...DISCOUNT, line_range: [13, 14], severity: 'HIGH', title: 'Tax is never rounded',
  failure_scenario: { trigger: 'a price of 0.99', path: 'src/cart.js:13', observable: 'a total with four decimals' },
  evidence: [{ file: 'src/cart.js', line: 13, quote: 'total += price * taxRate' }] }
const IMPACT = { summary: 's', changes: [], callers: [], contracts: [], tests: [], protections: [],
  lenses: Object.keys(TOKENS).map(lens => ({ lens, relevant: false, why: 'w', focus: [] })) }
const SKEPTIC = { verdict: 'confirmed', refute_confidence: 0, reason: 'r', execution_path: 'x', introduced_by_change: 'yes', duplicate_of: '' }

// One hunt on Codex that confirms `bug` and writes no test for it, as the ledger it saves. It knows no earlier finding.
async function hunt(bug, args) {
  const hunter = (p, { label }) => {
    const lens = label.replace('hunt: ', '')
    return { lens_token: TOKENS[lens], coverage: [{ area: 'total()', status: 'clean', note: '' }], findings: lens === 'logic' ? [bug] : [] }
  }
  const { result } = await run(fn, { 'impact-mapper': [IMPACT], hunter: Array(6).fill(hunter), skeptic: Array(4).fill(SKEPTIC) },
    { repo: '/r', tree: '/r/tree', configDir: '/c', intake: INTAKE, prior: [], stateDir: '/r/pr-7', provider: 'codex', ...args }, { allowLeftover: true })
  assert.equal(result.status, 'done', result.reason)
  return saveRun(emptyLedger('pr-7'), INTAKE, result, AT)
}
const facts = ledger => ledger.findings.map(f => [f.finding_id, f.title, f.verification_status, f.reproduction_artifact])

console.log('== a saved fill, and a later hunt at the same head that gives its id to another bug')
await test('a bug that only has the id of the one a saved fill tested is named as without a test', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'saved-fill-reused-id-')), dir = join(root, 'bughunt', 'pr-7')
  const lineAfter = ledger => {
    const lines = awaitingFill(ledger, dir, [], () => true)
    assert.equal(lines.length, 1)
    return lines[0]
  }
  try {
    mkdirSync(dir, { recursive: true })
    const first = await hunt(DISCOUNT, { mode: 'discover', elsewhere: { reproduce: 'claude' } })
    assert.deepEqual(facts(first), [['F1', DISCOUNT.title, 'confirmed', { written: false, assignedTo: 'claude', reason: 'assigned to claude before the hunt' }]])

    // The fill's test proves the discount bug.
    const failed = { kind: 'repro', arm: 'head', sha: HEAD, exit: 1, timedOut: false, marker: true, error: null }
    const proved = { ...first.findings[0], verification_status: 'reproduced',
      reproduction_artifact: { written: true, test_file: 't.test.mjs', how_it_fails: 'h', reason: '', verdict: 'REPRODUCED' },
      test_results: [failed, { ...failed, arm: 'merge-base', sha: MB, exit: 0, marker: false }] }
    const claim = { lenses: ['reproduce'], provider: 'claude', owed: ['F1'] }
    const saved = fillLedgerPath(dir, HEAD, 'claude')
    writeLedger(saved, saveRun(emptyLedger('pr-7'), INTAKE, { status: 'done', findings: [proved], coverage: [], fill: claim }, AT))
    const fill = readLedger(saved, 'pr-7')
    assert.deepEqual(fill.fill, claim)

    // For the bug it tested, the fill counts, and the line says so.
    assert.deepEqual([...settledByFill(first, fill, 'claude').keys()], ['F1'])
    assert.match(lineAfter(first), /its fill is saved .*review-status reads it with this hunt/)

    // The repair hunt confirms the tax bug as its own F1, and Codex declines to write the test.
    const second = await hunt(TAX, { mode: 'fix', fixBranch: 'bughunt/pr-7', declinedReproductions: 'all' })
    assert.deepEqual(facts(second), [['F1', TAX.title, 'confirmed', { written: false, declinedBy: 'codex', reason: 'provider declined' }]])
    assert.equal(settledByFill(second, fill, 'claude').size, 0, 'review-status settles nothing from this fill')

    const line = lineAfter(second)
    assert.ok(/\bF1\b.*without a test/.test(line),
      `BUGHUNT-F4 the saved fill tested another bug under the id F1, but the hunt does not say that its own F1 has no test: ${line}`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
