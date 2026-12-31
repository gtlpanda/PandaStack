// saved-fill-other-lens.test.mjs - a saved fill that took every test a later hunt at the same head leaves open, and a lens
// that later hunt no longer leaves: the hunt's line says the fill is saved, as review-status reads it.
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
  lenses: { routed: ['logic', 'security'], reasons: { logic: 'signal', security: 'signal' } } }
const BUG = { file_path: 'src/cart.js', line_range: [10, 12], bug_category: 'logic', severity: 'LOW', confidence: 85, title: 'Discount applied twice', description: 'd',
  failure_scenario: { trigger: 'one item', path: 'src/cart.js:10', observable: 'negative total' }, expected_behavior: 'e', actual_behavior: 'a',
  evidence: [{ file: 'src/cart.js', line: 11, quote: 'total -= discount' }] }
const IMPACT = { summary: 's', changes: [], callers: [], contracts: [], tests: [], protections: [],
  lenses: Object.keys(TOKENS).map(lens => ({ lens, relevant: false, why: 'w', focus: [] })) }
const SKEPTIC = { verdict: 'confirmed', refute_confidence: 0, reason: 'r', execution_path: 'x', introduced_by_change: 'yes', duplicate_of: '' }
const HUNT = (p, { label }) => {
  const lens = label.replace('hunt: ', '')
  return { lens_token: TOKENS[lens], coverage: [{ area: 'total()', status: 'clean', note: '' }], findings: lens === 'logic' ? [BUG] : [] }
}
// One hunt on Codex that leaves the steps in `elsewhere` to Claude, as the ledger it saves.
async function hunt(elsewhere, prior = []) {
  const { result } = await run(fn, { 'impact-mapper': [IMPACT], hunter: [HUNT, HUNT], skeptic: Array(4).fill(SKEPTIC) },
    { repo: '/r', tree: '/r/tree', configDir: '/c', mode: 'discover', intake: INTAKE, prior, stateDir: '/r/pr-7', provider: 'codex', elsewhere }, { allowLeftover: true })
  assert.equal(result.status, 'done', result.reason)
  return saveRun(emptyLedger('pr-7'), INTAKE, result, AT)
}

console.log('== a saved fill, and a later hunt at the same head that leaves fewer lenses')
await test('a saved fill that took every open test is named as saved, whatever lens it also hunted', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'saved-fill-other-lens-')), dir = join(root, 'bughunt', 'pr-7')
  try {
    mkdirSync(dir, { recursive: true })
    const first = await hunt({ security: 'claude', reproduce: 'claude' })
    assert.match(awaitingFill(first, dir)[0], /^HUNT: awaiting security,reproduce on claude /)

    // The fill takes both, and its test proves F1.
    const failed = { kind: 'repro', arm: 'head', sha: HEAD, exit: 1, timedOut: false, marker: true, error: null }
    const proved = { ...first.findings[0], verification_status: 'reproduced',
      reproduction_artifact: { written: true, test_file: 't.test.mjs', how_it_fails: 'h', reason: '', verdict: 'REPRODUCED' },
      test_results: [failed, { ...failed, arm: 'merge-base', sha: MB, exit: 0, marker: false }] }
    const claim = { lenses: ['security', 'reproduce'], provider: 'claude', owed: ['F1'] }
    const saved = fillLedgerPath(dir, HEAD, 'claude')
    writeLedger(saved, saveRun(emptyLedger('pr-7'), INTAKE, { status: 'done', findings: [proved],
      coverage: [{ lens: 'security', status: 'covered', provider: 'claude', areas: 1, note: '' }], fill: claim }, AT))
    const fill = readLedger(saved, 'pr-7')
    assert.deepEqual(fill.fill, claim)

    // The second hunt, at the same head, runs security itself and leaves only the test of F1.
    const second = await hunt({ reproduce: 'claude' }, first.findings)
    assert.match(awaitingFill(second, join(root, 'no-fill-here'))[0], /^HUNT: awaiting reproduce on claude .*tests: F1\)/)
    const settled = settledByFill(second, fill, 'claude')
    assert.deepEqual([...settled].map(([id, f]) => [id, f.verification_status]), [['F1', 'reproduced']], 'review-status settles F1 from this fill')

    const lines = awaitingFill(second, dir)
    assert.equal(lines.length, 1)
    assert.ok(/its fill is saved .*review-status reads it with this hunt/.test(lines[0]),
      `BUGHUNT-F3 the saved fill took every open test, but the hunt says it does not count: ${lines[0]}`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
