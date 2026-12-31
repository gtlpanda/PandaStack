// A fill took the test of the hunt's finding and could not write one. The branch's merge-base then moved, and a full
// hunt at the same head settled that finding itself. The old fill's copy of it is not a second finding.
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
const repo = mkdtempSync(join(realpathSync(tmpdir()), 'fill-merge-base-'))
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
  { encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()

try {
  git('init', '-q', '-b', 'main')
  const commit = (name, parent) => {
    writeFileSync(join(repo, 'change.js'), name)
    git('add', 'change.js')
    return git('commit-tree', git('write-tree'), '-m', name, ...(parent ? ['-p', parent] : []))
  }
  // A stacked branch: its parent branch is merged into the base after the first hunt, so the merge-base moves to it.
  const oldBase = commit('base'), newBase = commit('parent branch', oldBase), head = commit('head', newBase)
  const state = join(repo, '.git', 'bughunt', 'pr-7')

  // The hunt's finding, its test left to claude.
  const LEFT = {
    finding_id: 'F1', file_path: 'change.js', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM', confidence: 79,
    title: 'Discount applied twice', description: 'd', failure_scenario: { trigger: 't', path: 'change.js:1', observable: 'o' },
    expected_behavior: 'e', actual_behavior: 'a', evidence: [{ file: 'change.js', line: 1, quote: 'head' }],
    verification_status: 'confirmed', fix_status: 'none', head, history: [], test_results: [],
    reproduction_artifact: { written: false, assignedTo: 'claude', reason: 'assigned to claude before the hunt' },
  }
  const UNTESTED = { ...LEFT, reproduction_artifact: { written: false, reason: 'no test could be written' } }
  const NOT_REPRODUCED = {
    ...LEFT, verification_status: 'not_reproduced', reproduction_artifact: { written: true, test_file: 't.test.mjs', verdict: 'NOT_REPRODUCED' },
    test_results: [{ kind: 'repro', arm: 'head', sha: head, exit: 0, timedOut: false, marker: false, error: null }],
  }
  const hunt = (mergeBase, finding) => ({
    ...emptyLedger('pr-7'), target: { head, mergeBase, pr: 7 }, status: 'done', runs: [{ status: 'done', head }], findings: [finding],
    routing: { lenses: ['logic'], skipped: [], reasons: {} }, coverage: [{ lens: 'logic', status: 'covered', note: '', areas: 1 }],
  })
  const claim = { lenses: ['reproduce'], provider: 'claude', owed: ['F1'] }
  const fill = mergeBase => ({
    ...emptyLedger('pr-7'), target: { head, mergeBase, pr: 7 }, status: 'done', runs: [{ status: 'done', head, fill: claim }], fill: claim, findings: [UNTESTED],
  })
  const status = (base, first, second) => {
    rmSync(join(repo, '.git', 'bughunt'), { recursive: true, force: true })
    writeLedger(join(state, 'ledger.json'), first)
    writeLedger(fillLedgerPath(state, head, 'claude'), second)
    const { disposition, because } = reviewStatus(repo, head, { base })
    return [disposition, because]
  }

  await test('a finding the hunt settled is not counted again from the copy an earlier fill was given, whatever merge-base that fill had', () => {
    assert.deepEqual(status(oldBase, hunt(oldBase, LEFT), fill(oldBase)), ['changes_requested', ['F1']], 'nobody tested it yet: it blocks, once')
    assert.deepEqual(status(newBase, hunt(newBase, NOT_REPRODUCED), fill(newBase)), ['pass', []], 'the fill is from the merge-base of the later hunt')
    const [disposition, because] = status(newBase, hunt(newBase, NOT_REPRODUCED), fill(oldBase))
    assert.deepEqual([disposition, because], ['pass', []],
      `BUGHUNT-F2 the untested copy of F1 in a fill from another merge-base is counted as a finding of its own: ${disposition} because of ${because.join(', ')}`)
  })
} finally {
  rmSync(repo, { recursive: true, force: true })
}
