// saved-fill-raised-claim.test.mjs - a saved fill tested a finding, and a later hunt at the same head then reports the same bug
// as more severe: the fill's copy is of another claim, so the hunt's line says that the finding has no test.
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
  files: [{ path: 'src/cart.js', status: 'M', added: 3, deleted: 1, isTest: false, isCode: true, hunks: [[10, 14]] }],
  lenses: { routed: ['logic'], reasons: { logic: 'signal' } } }
const BUG = { file_path: 'src/cart.js', line_range: [10, 12], bug_category: 'logic', severity: 'MEDIUM', confidence: 79, title: 'Discount applied twice', description: 'd',
  failure_scenario: { trigger: 'one item', path: 'src/cart.js:10', observable: 'negative total' }, expected_behavior: 'e', actual_behavior: 'a',
  evidence: [{ file: 'src/cart.js', line: 11, quote: 'total -= discount' }] }
const IMPACT = { summary: 's', changes: [], callers: [], contracts: [], tests: [], protections: [],
  lenses: Object.keys(TOKENS).map(lens => ({ lens, relevant: false, why: 'w', focus: [] })) }
const SKEPTIC = { verdict: 'confirmed', refute_confidence: 0, reason: 'r', execution_path: 'x', introduced_by_change: 'yes', duplicate_of: '' }

// One hunt on Codex that reports the bug as `severity` and leaves its test to Claude, as the ledger it saves.
async function hunt(severity, prior = []) {
  const hunter = (p, { label }) => {
    const lens = label.replace('hunt: ', '')
    return { lens_token: TOKENS[lens], coverage: [{ area: 'total()', status: 'clean', note: '' }], findings: lens === 'logic' ? [{ ...BUG, severity }] : [] }
  }
  const { result } = await run(fn, { 'impact-mapper': [IMPACT], hunter: Array(6).fill(hunter), skeptic: Array(4).fill(SKEPTIC) },
    { repo: '/r', tree: '/r/tree', configDir: '/c', mode: 'discover', intake: INTAKE, prior, stateDir: '/r/pr-7', provider: 'codex', elsewhere: { reproduce: 'claude' } }, { allowLeftover: true })
  assert.equal(result.status, 'done', result.reason)
  return saveRun(emptyLedger('pr-7'), INTAKE, result, AT)
}
const facts = ledger => ledger.findings.map(f => [f.finding_id, f.severity, f.verification_status, f.reproduction_artifact?.assignedTo])

console.log('== a saved fill, and a later hunt at the same head that raises the finding it tested')
await test('a finding raised since the saved fill tested it is named as without a test', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'saved-fill-raised-claim-')), dir = join(root, 'bughunt', 'pr-7')
  try {
    mkdirSync(dir, { recursive: true })
    const first = await hunt('MEDIUM')
    assert.deepEqual(facts(first), [['F1', 'MEDIUM', 'confirmed', 'claude']])

    // The fill tests F1 as MEDIUM, and its test passes at the head: not reproduced.
    const tested = { ...first.findings[0], verification_status: 'not_reproduced',
      reproduction_artifact: { written: true, test_file: 't.test.mjs', how_it_fails: 'h', reason: '', verdict: 'NOT_REPRODUCED' },
      test_results: [{ kind: 'repro', arm: 'head', sha: HEAD, exit: 0, timedOut: false, marker: false, error: null }] }
    const claim = { lenses: ['reproduce'], provider: 'claude', owed: ['F1'] }
    const saved = fillLedgerPath(dir, HEAD, 'claude')
    writeLedger(saved, saveRun(emptyLedger('pr-7'), INTAKE, { status: 'done', findings: [tested], coverage: [], fill: claim }, AT))
    const fill = readLedger(saved, 'pr-7')
    assert.deepEqual(fill.fill, claim)

    // For the claim it tested, the fill counts, and the line says so.
    assert.deepEqual([...settledByFill(first, fill, 'claude').keys()], ['F1'])
    assert.match(awaitingFill(first, dir)[0], /its fill is saved .*review-status reads it with this hunt/)

    // The second hunt, at the same head, reports the same bug as HIGH: the same id, now another claim, which the fill never tested.
    const second = await hunt('HIGH', first.findings)
    assert.deepEqual(facts(second), [['F1', 'HIGH', 'confirmed', 'claude']])
    assert.equal(settledByFill(second, fill, 'claude').size, 0, 'review-status settles nothing from this fill')

    const lines = awaitingFill(second, dir)
    assert.equal(lines.length, 1)
    assert.ok(/\bF1\b.*without a test/.test(lines[0]),
      `BUGHUNT-F4 the saved fill cannot settle the raised F1, but the hunt does not say that F1 has no test: ${lines[0]}`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
