// A bug that a fill reproduced keeps its weight when a later hunt at the same commit finds the bug again and rates it lower.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { reviewStatus } from '../skills/bughunt/review-status.mjs'
import { fillLedgerPath } from '../skills/bughunt/lens-providers.mjs'

const test = import.meta.main ? nodeTest : workflowTest
const repo = mkdtempSync(join(realpathSync(tmpdir()), 'reproduced-fill-'))
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
  { encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()

try {
  git('init', '-q', '-b', 'main')
  const commit = (name, parent) => {
    writeFileSync(join(repo, 'cart.js'), name)
    git('add', 'cart.js')
    return git('commit-tree', git('write-tree'), '-m', name, ...(parent ? ['-p', parent] : []))
  }
  const base = commit('base'), head = commit('head', base)
  const state = join(repo, '.git', 'bughunt', 'pr-7')

  const bug = (extra = {}) => ({
    finding_id: 'F1', file_path: 'cart.js', line_range: [10, 12], bug_category: 'logic', severity: 'MEDIUM', confidence: 85,
    title: 'Discount applied twice', description: 'd', failure_scenario: { trigger: 'one item', path: 'cart.js:10', observable: 'negative total' },
    expected_behavior: 'e', actual_behavior: 'a', evidence: [{ file: 'cart.js', line: 11, quote: 'total -= discount' }],
    verification_status: 'confirmed', fix_status: 'none', head, history: [], test_results: [], ...extra,
  })
  // A finished Codex hunt that covered its lens itself.
  const hunt = findings => ({
    ...emptyLedger('pr-7'), target: { head, mergeBase: base, pr: 7 }, status: 'done', runs: [{ status: 'done', head }],
    routing: { lenses: ['logic'], skipped: [], reasons: {} },
    coverage: [{ lens: 'logic', status: 'covered', note: '', areas: 1, provider: 'codex' }], findings,
  })
  const leftToClaude = bug({ reproduction_artifact: { written: false, assignedTo: 'claude', reason: 'assigned to claude before the hunt' } })
  // The Claude fill's copy of that finding: its test fails at the head with its marker and passes at the merge-base.
  const failed = { kind: 'repro', arm: 'head', sha: head, exit: 1, timedOut: false, marker: true, error: null }
  const reproduced = bug({
    verification_status: 'reproduced',
    reproduction_artifact: { written: true, test_file: 't.test.mjs', how_it_fails: 'h', reason: '', verdict: 'REPRODUCED' },
    test_results: [failed, { ...failed, arm: 'merge-base', sha: base, exit: 0, marker: false }],
  })
  const claim = { lenses: ['reproduce'], provider: 'claude', owed: ['F1'] }
  const fill = {
    ...emptyLedger('pr-7'), target: { head, mergeBase: base, pr: 7 }, status: 'done', runs: [{ status: 'done', head, fill: claim }],
    fill: claim, coverage: [], findings: [reproduced],
  }
  // The review after `ledger` is saved as the hunt's own; the fill stays saved beside it.
  const review = ledger => {
    writeLedger(join(state, 'ledger.json'), ledger)
    writeLedger(fillLedgerPath(state, head, 'claude'), fill)
    return reviewStatus(repo, head, { base })
  }

  await test('a reproduced MEDIUM bug blocks the review of the hunt that left its test to the fill', () => {
    assert.equal(review(hunt([leftToClaude])).disposition, 'changes_requested')
  })
  await test('it still blocks when a later hunt at the same commit does not find the bug', () => {
    assert.notEqual(review(hunt([])).disposition, 'pass')
  })
  await test('it still blocks when a later hunt at the same commit confirms the bug but rates it LOW', () => {
    const again = bug({ severity: 'LOW', reproduction_artifact: { written: false, reason: 'needs a browser' } })
    const { disposition } = review(hunt([again]))
    assert.notEqual(disposition, 'pass', 'BUGHUNT-F1 the review passes although the saved fill reproduced this bug as MEDIUM: the later LOW copy removed it')
  })
} finally { rmSync(repo, { recursive: true, force: true }) }
