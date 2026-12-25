import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as followups from '../skills/bughunt/followups.mjs'
import { reviewStatus } from '../skills/bughunt/review-status.mjs'
import { buildPolicy } from '../skills/bughunt/repo-policy.mjs'
import { gitEnv } from '../skills/bughunt/git-env.mjs'
import { emptyLedger, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'

test('repository cap defaults to eight, supports zero and refuses invalid limits', () => {
  const policy = cap => buildPolicy({ defaultBranch: 'main', baseAutobuildText: null, headAutobuildText: null,
    manifestTexts: {}, policyText: cap === undefined ? null : JSON.stringify({ version: 1, followupCap: cap }) })
  for (const [input, expected] of [[undefined, 8], [0, 0], [1, 1], [12, 12]]) {
    assert.equal(policy(input).policy?.followupCap ?? followups.DEFAULT_FOLLOWUP_CAP, expected)
  }
  for (const invalid of [-1, 13, '4', null, 1.5]) assert.equal(policy(invalid).ok, false)
})

test('acceptance requires a second sighting and is scoped to the exact finding, PR and head', t => {
  const repo = mkdtempSync(join(tmpdir(), 'followup-policy-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { env: gitEnv(), encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  git('init', '-q', '-b', 'main')
  const commit = (msg, ...args) => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', msg, ...args)
  mkdirSync(join(repo, '.pandastack'))
  writeFileSync(join(repo, '.pandastack/merge-policy.json'), JSON.stringify({ version: 1, followupCap: 1, protected: ['private.js'], guarded: ['guarded.js'] }))
  git('add', '.pandastack')
  commit('base')
  const base = git('rev-parse', 'HEAD')
  writeFileSync(join(repo, 'example.js'), 'export const value = 0\n')
  writeFileSync(join(repo, '.pandastack/merge-policy.json'), JSON.stringify({ version: 1, followupCap: 0 }))
  git('add', 'example.js', '.pandastack')
  commit('change')
  const head = git('rev-parse', 'HEAD')
  const target = { pr: 3, head, mergeBase: base }
  const finding = {
    finding_id: 'F1', file_path: 'example.js', line_range: [1, 1], head,
    bug_category: 'logic', severity: 'MEDIUM', verification_status: 'confirmed',
    fix_status: 'none', history: [], test_results: [], confidence: 79, sources: ['hunter:logic'],
    title: 'Drops zero', description: 'The value is ignored', actual_behavior: 'discard', expected_behavior: 'retain',
    failure_scenario: { trigger: 'zero', path: 'parser', observable: 'discarded' },
    evidence: [{ file: 'example.js', line: 1, quote: 'export const value = 0' }],
  }
  const low = { ...finding, finding_id: 'F2', severity: 'LOW' }
  const coverage = [{ lens: 'logic', status: 'covered' }]
  const toSave = (prior, n, edits = {}) => saveRun(prior, { target }, {
    findings: [finding, low], coverage, status: 'done', added: n === 1 ? ['F1', 'F2'] : [],
    merged: n === 2 ? ['F1', 'F2'].map(finding_id => ({ finding_id, source_agent: 'hunter:logic' })) : [], ...edits,
  }, `2026-12-24T12:0${n}:00Z`)
  const ledgerPath = join(repo, '.git/bughunt/pr-3/ledger.json')
  const first = toSave(emptyLedger('pr-3'), 1)
  const second = toSave(first, 2)
  const args = { repo, number: '3', id: 'F1', why: 'Tracked for maintenance', tracked: 'https://example.com/issues/42',
    readPr: () => ({ number: 3, state: 'OPEN', headRefOid: head, baseRefOid: base, baseRefName: 'main' }) }
  const status = (edits = {}, targetHead = head) => reviewStatus(repo, targetHead,
    { base, pr: 3, includeFollowups: true, ...edits })

  for (const prior of [first, toSave(first, 2, { merged: [] }), toSave(first, 2, { budgetStop: 'Verify' }),
    { ...second, coverage: [{ lens: 'logic', status: 'partial' }] },
    { ...second, acceptance: [{ id: 'A1', test: 'given', verdict: 'FAIL', reason: 'failed' }] }]) {
    writeLedger(ledgerPath, prior)
    assert.throws(() => followups.acceptFollowup(args), /eligible/)
  }
  for (const path of ['private.js', 'guarded.js', 'graphs/hunt/skills/bughunt/gate.mjs']) {
    const edits = { findings: [{ ...finding, file_path: path }] }
    writeLedger(ledgerPath, toSave(toSave(emptyLedger('pr-3'), 1, edits), 2, edits))
    assert.throws(() => followups.acceptFollowup(args), /eligible/)
  }
  writeLedger(ledgerPath, second)
  followups.acceptFollowup(args)
  assert.throws(() => followups.acceptFollowup({ ...args, id: 'F2' }), /cap has been reached/)
  assert.equal(reviewStatus(repo, head, { pr: 3, base }).disposition, 'changes_requested')
  assert.deepEqual(status().acceptedFollowups.map(r => r.id), ['F1'])
  assert.equal(status().disposition, 'pass')
  assert.equal(status().requiresHumanMerge, true)
  assert.equal(status({ pr: 4 }).disposition, 'changes_requested')
  writeFileSync(join(repo, 'README.md'), 'docs')
  git('add', 'README.md')
  commit('docs after hunt')
  assert.equal(status({}, git('rev-parse', 'HEAD')).disposition, 'changes_requested')
  writeLedger(ledgerPath, { ...second, findings: [{ ...finding, description: 'Changed wording' }] })
  assert.equal(status().disposition, 'changes_requested')
})
