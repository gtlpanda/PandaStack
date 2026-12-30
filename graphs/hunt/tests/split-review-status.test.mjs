// review-status reads a split hunt's two legs together: the first leg's ledger and, beside it, the ledger each
// assigned provider's fill saved for the same head and merge-base. Nothing is merged on disk; the worst wins.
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
const repo = mkdtempSync(join(realpathSync(tmpdir()), 'split-review-'))
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
  { encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()
git('init', '-q', '-b', 'main')
const commit = (name, parent) => {
  writeFileSync(join(repo, 'change.js'), name)
  git('add', 'change.js')
  return git('commit-tree', git('write-tree'), '-m', name, ...(parent ? ['-p', parent] : []))
}
const base = commit('base'), head = commit('head', base), other = commit('other', base)
const state = join(repo, '.git', 'bughunt', 'pr-7')
const FINDING = (id, extra = {}) => ({
  finding_id: id, file_path: 'src/auth.js', line_range: [3, 4], bug_category: 'security', severity: 'HIGH', confidence: 85,
  title: 'Token compared with ==', description: 'd', failure_scenario: { trigger: 't', path: 'src/auth.js:3', observable: 'o' },
  expected_behavior: 'e', actual_behavior: 'a', evidence: [{ file: 'src/auth.js', line: 3, quote: 'token == expected' }],
  verification_status: 'candidate', fix_status: 'none', head, history: [], test_results: [], ...extra,
})
const row = (lens, extra = {}) => ({ lens, status: 'covered', note: '', areas: 1, ...extra })
const leg = (extra = {}) => ({
  ...emptyLedger('pr-7'), target: { head, mergeBase: base, pr: 7 }, status: 'done', runs: [{ status: 'done', head }],
  routing: { lenses: ['logic'], skipped: [], reasons: {}, assigned: { security: 'claude' } },
  coverage: [row('security', { status: 'not_covered', assignedTo: 'claude', areas: 0 }), row('logic', { provider: 'codex' })], ...extra,
})
const fill = (extra = {}) => ({
  ...emptyLedger('pr-7'), target: { head, mergeBase: base, pr: 7 }, status: 'done', runs: [{ status: 'done', head, fill: { lenses: ['security'], provider: 'claude' } }],
  fill: { lenses: ['security'], provider: 'claude' }, coverage: [row('security', { provider: 'claude' })], ...extra,
})
const FILL = fillLedgerPath(state, head, 'claude')
function hunt(first, second) {
  rmSync(join(repo, '.git', 'bughunt'), { recursive: true, force: true })
  if (first) writeLedger(join(state, 'ledger.json'), first)
  if (second) {
    if (typeof second === 'string') { writeLedger(join(state, 'ledger.json'), first); execFileSync('mkdir', ['-p', join(FILL, '..')]); writeFileSync(FILL, second) }
    else writeLedger(FILL, second)
  }
  return reviewStatus(repo, head, { base })
}

try {
  await test('split: the first leg alone, with a lens assigned to claude, is never a pass', () => {
    const r = hunt(leg())
    assert.equal(r.disposition, 'manual_review')
    assert.deepEqual(r.because, ['security not covered (assigned to claude)', 'security assigned to claude: no fill at this head'])
    assert.equal(r.fills, undefined)
  })
  // A fill that cannot be read may hold findings: never a pass, and the open findings are unknown.
  const unreadableFill = r => {
    assert.deepEqual([r.hunted, r.disposition, r.open], [true, 'manual_review', null])
    assert.match(r.because.at(-1), /the fill cannot be read/)
  }
  await test('split: a fill alone covers nothing: review-status never discovers it as a hunt', () => {
    const r = hunt(null, fill())
    assert.equal(r.hunted, false)
  })
  await test('split: both legs finished at the same head and merge-base, each lens covered by its leg: pass, naming the fill', () => {
    const r = hunt(leg(), fill())
    assert.deepEqual([r.disposition, r.because, r.key], ['pass', [], 'pr-7'])
    assert.deepEqual(r.fills, [`pr-7/fills/${head}-claude/ledger.json`])
  })
  await test('split C1-3 (r2 hunt): a fill saved as a hunt\'s own ledger is never a hunt, whichever record marks it', () => {
    assert.equal(hunt(fill()).hunted, false)
    assert.equal(hunt(fill({ fill: undefined })).hunted, false, 'the run marks it')
    assert.equal(hunt(fill({ runs: [{ status: 'done', head }] })).hunted, false, 'the ledger marks it')
  })
  await test('split C1-3 (r2 hunt): a hunt with a routed lens that has no coverage row is never a pass', () => {
    const r = hunt(leg({ routing: { lenses: ['logic', 'regression'], skipped: [], reasons: {} }, coverage: [row('logic')] }))
    assert.deepEqual([r.hunted, r.disposition, r.because], [true, 'manual_review', ['regression not covered (no coverage row)']])
    const lost = hunt(leg({ coverage: [row('logic', { provider: 'codex' })] }), fill())
    assert.deepEqual([lost.disposition, lost.because], ['manual_review', ['security not covered (no coverage row)']])
  })
  await test('split F1: a confirmed bug in either leg decides; the other leg never erases it', () => {
    assert.equal(hunt(leg({ findings: [FINDING('F1', { bug_category: 'logic', verification_status: 'confirmed' })] }), fill()).disposition, 'changes_requested')
    const r = hunt(leg(), fill({ findings: [FINDING('F1', { verification_status: 'confirmed' })] }))
    assert.deepEqual([r.disposition, r.because], ['changes_requested', ['claude:F1']])
  })
  await test('split: a re-hunt at the same head that no longer assigns the lens never drops the fill\'s findings', () => {
    const rehunt = leg({ routing: { lenses: ['logic', 'security'], skipped: [], reasons: {} }, coverage: [row('logic', { provider: 'codex' }), row('security')] })
    const r = hunt(rehunt, fill({ findings: [FINDING('F1', { verification_status: 'confirmed' })] }))
    assert.deepEqual([r.disposition, r.because, r.fills], ['changes_requested', ['claude:F1'], [`pr-7/fills/${head}-claude/ledger.json`]])
    unreadableFill(hunt(rehunt, '{'))
    rmSync(join(repo, '.git', 'bughunt'), { recursive: true, force: true })
    writeLedger(join(state, 'ledger.json'), rehunt)
    writeLedger(join(state, 'fills', `${head}-gemini`, 'ledger.json'), fill())
    assert.match(reviewStatus(repo, head, { base }).because.at(-1), /the fill on gemini at this head: a fill provider must be one of/)
  })
  await test('split F2: a refutation in one leg never settles a report in the other', () => {
    const r = hunt(leg({ findings: [FINDING('F1', { verification_status: 'refuted' })] }), fill({ findings: [FINDING('F1')] }))
    assert.deepEqual([r.disposition, r.because], ['manual_review', ['claude:F1 found but never checked']])
  })
  await test('a finding above LOW that no agent checked is manual review in either leg; one that a test could not reproduce, or a LOW one, is not', () => {
    const found = (verification_status, severity) => ({ findings: [FINDING('F1', { verification_status, severity })] })
    for (const status of ['candidate', 'contested']) {
      const because = id => [`${id} found but never checked`]
      const first = hunt(leg(found(status, 'MEDIUM')), fill()), second = hunt(leg(), fill(found(status, 'MEDIUM')))
      assert.deepEqual([first.disposition, first.because, second.disposition, second.because], ['manual_review', because('F1'), 'manual_review', because('claude:F1')], status)
      assert.equal(hunt(leg(found(status, 'LOW')), fill()).disposition, 'pass', status)
    }
    assert.equal(hunt(leg(found('not_reproduced', 'MEDIUM')), fill()).disposition, 'pass')
    assert.deepEqual(hunt(leg(found('not_reproduced', 'HIGH')), fill()).because, ['F1'])
  })
  await test('split F3: a fill row that is not covered, or a fill ledger that is not sound, is never a pass', () => {
    assert.deepEqual(hunt(leg(), fill({ coverage: [row('security', { provider: 'claude', status: 'partial' })] })).because, ['security partly covered'])
    const unsound = JSON.stringify(fill({ coverage: [{ lens: 'security', provider: 'claude', areas: 1 }] }))
    const r = hunt(leg(), unsound)
    assert.equal(r.disposition, 'manual_review')
    assert.match(r.because.at(-1), /security assigned to claude: the fill cannot be read .*status must be one of/)
  })
  await test('split F5: a fill from another merge-base or another head does not count', () => {
    assert.match(hunt(leg(), fill({ target: { head, mergeBase: other, pr: 7 } })).because.at(-1), /the fill is from another merge-base/)
    assert.match(hunt(leg(), fill({ target: { head: other, mergeBase: base, pr: 7 } })).because.at(-1), /the fill is at another head/)
    assert.match(hunt(leg(), fill({ runs: [{ status: 'done', head: other }] })).because.at(-1), /the fill is at another head/)
  })
  await test('split: a fill that stopped, hunted other lenses, ran elsewhere, or reports rows it does not own does not count', () => {
    for (const [second, why] of [
      [fill({ status: 'escalate', reason: 'hunter failed', coverage: [] }), /the fill did not finish \(hunter failed\)/],
      [fill({ runs: [] }), /the fill did not finish/],
      [fill({ fill: undefined }), /not a fill by that provider/],
      [fill({ fill: { lenses: ['security'], provider: 'codex' } }), /not a fill by that provider/],
      [fill({ fill: { lenses: ['security', 'errors'], provider: 'claude' }, coverage: [row('security', { provider: 'claude' }), row('errors', { provider: 'claude' })] }), /the fill hunted security, errors, not the lenses assigned/],
      [fill({ coverage: [row('security', { provider: 'codex' })] }), /not one row by claude for each lens/],
      [fill({ coverage: [row('security')] }), /not one row by claude for each lens/],
      [fill({ coverage: [row('security', { provider: 'claude' }), row('logic', { provider: 'claude' })] }), /not one row by claude for each lens/],
      [fill({ coverage: [row('security', { provider: 'claude' }), row('security', { provider: 'claude' })] }), /not one row by claude for each lens/],
    ]) {
      const r = hunt(leg(), second)
      assert.equal(r.disposition, 'manual_review', String(why))
      assert.match(r.because.at(-1), why)
      assert.equal(r.fills, undefined)
    }
  })
  await test("split: a decline a fill's run lists blocks nothing; a row the fill left uncovered does", () => {
    const second = fill({ runs: [{ ...fill().runs[0], declined: ['hunt: security'] }] })
    for (const first of [leg(), leg({ coverage: leg().coverage.map(c => row(c.lens)) })]) {
      const r = hunt(first, second)
      assert.deepEqual([r.hunted, r.disposition], [true, 'pass'])
    }
    const gap = hunt(leg(), fill({ runs: second.runs, coverage: [row('security', { provider: 'claude', status: 'not_covered' })] }))
    assert.deepEqual([gap.hunted, gap.disposition], [true, 'manual_review'])
  })
  await test('split: a fill path needs a full SHA-1 or SHA-256 head and a known provider', () => {
    assert.equal(fillLedgerPath('/s', 'a'.repeat(64), 'codex'), join('/s', 'fills', `${'a'.repeat(64)}-codex`, 'ledger.json'))
    for (const [h, p] of [['a'.repeat(41), 'claude'], ['A'.repeat(40), 'claude'], ['a'.repeat(39), 'claude'], [null, 'claude'], [head, 'gemini'], [head, undefined]]) {
      assert.throws(() => fillLedgerPath('/s', h, p), /full commit id|provider must be/, `${h} ${p}`)
    }
  })
  await test('split: a lens assigned to each provider needs a fill from each', () => {
    const first = leg({ coverage: [row('security', { status: 'not_covered', assignedTo: 'claude', areas: 0 }), row('logic', { status: 'not_covered', assignedTo: 'codex', areas: 0 })] })
    assert.match(hunt(first, fill()).because.at(-1), /logic assigned to codex: no fill at this head/)
  })
  await test('the open findings of both legs are listed by id, fills prefixed by provider; refuted and preexisting ones are not (automerge-switch S1)', () => {
    const r = hunt(leg({ findings: [FINDING('F1'), FINDING('F2', { verification_status: 'refuted' }), FINDING('F3', { severity: 'LOW', verification_status: 'confirmed' })] }),
      fill({ findings: [FINDING('F1', { severity: 'LOW' }), FINDING('F2', { verification_status: 'preexisting' })] }))
    assert.deepEqual(r.open, ['F1', 'F3', 'claude:F1'])
    assert.deepEqual(hunt(leg(), fill()).open, [])
  })
  // Every way the combined findings can be incomplete gives open: null; only a complete hunt lists them (am-s1 F1, r2 F1).
  await test('split: open is null whenever a routed lens is not covered or a fill cannot stand in, never the first leg alone', () => {
    const otherHead = { ...fill(), target: { head: other, mergeBase: base, pr: 7 }, runs: [{ status: 'done', head: other, fill: { lenses: ['security'], provider: 'claude' } }] }
    const unknown = [
      ['no fill at this head', leg(), undefined],
      ['the assignment kept, its coverage row lost, no fill', leg({ coverage: [row('logic', { provider: 'codex' })] }), undefined],
      ['a routed lens with no row and no assignment', leg({ routing: { lenses: ['logic', 'errors'], skipped: [], reasons: {}, assigned: {} }, coverage: [row('logic', { provider: 'codex' })] }), undefined],
      ['a lens only partly covered', leg({ routing: { lenses: ['logic'], skipped: [], reasons: {}, assigned: {} }, coverage: [row('logic', { status: 'partial', provider: 'codex' })] }), undefined],
      ['the fill did not finish', leg(), fill({ status: 'escalate', runs: [{ status: 'escalate', head, fill: { lenses: ['security'], provider: 'claude' } }] })],
      ['the fill is at another head', leg(), otherHead],
      ['the fill is by another provider', leg(), fill({ fill: { lenses: ['security'], provider: 'codex' } })],
      ['the fill covered its lens only partly', leg(), fill({ coverage: [row('security', { provider: 'claude', status: 'partial' })] })],
      // am-s1 r3 F1, am-carry F2/F3: the last finished run at the hunted head dropped findings over its cap (saveRun's capped).
      ['the first leg\'s last finished run dropped findings over its cap', leg({ runs: [{ status: 'done', head }, { status: 'done', head, capped: true }] }), fill()],
      ['the fill dropped findings over its cap', leg(), fill({ runs: [{ status: 'done', head, capped: true, fill: { lenses: ['security'], provider: 'claude' } }] })],
      ['a capped marker that is not a boolean still counts', leg({ runs: [{ status: 'done', head, capped: 1 }] }), fill()],
      ['a capped run, then a clean finished retry (r2 F3)', leg({ runs: [{ status: 'done', head, capped: true }, { status: 'done', head }] }), fill()],
    ]
    for (const [why, first, second] of unknown) assert.equal(hunt(first, second).open, null, why)
    unreadableFill(hunt(leg(), '{'))
    assert.deepEqual(hunt(leg(), fill()).open, [], 'a complete split hunt: the combined list')
    // am-carry F2/F3: only the cap truncates the saved list. A node that returned nothing (incomplete), a failed attempt
    // that never finished, or a cap at another head leave the list known.
    for (const [why, runs] of [['a null node response', [{ status: 'done', head, incomplete: true }]],
      ['a failed attempt, then a clean retry', [{ status: 'escalate', head, incomplete: true }, { status: 'done', head }]],
      ['a capped attempt that never finished', [{ status: 'escalate', head, capped: true }, { status: 'done', head }]],
      ['a capped run at another head', [{ status: 'done', head: 'e'.repeat(40), capped: true }, { status: 'done', head }]]]) {
      assert.deepEqual(hunt(leg({ runs }), fill()).open, [], why)
    }
    assert.deepEqual(hunt(leg({ routing: { lenses: ['logic'], skipped: [], reasons: {}, assigned: {} }, coverage: [row('logic', { provider: 'codex' })] })).open, [], 'a complete hunt on one provider')
  })
} finally {
  rmSync(repo, { recursive: true, force: true })
}
