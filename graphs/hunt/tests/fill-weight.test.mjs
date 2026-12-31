// fill-weight.test.mjs - what a saved fill does to the review of a later hunt at the same head, case by case: what it PROVED
// never loses weight, and what it only carried (a copy of a finding it was given and did not reproduce) never adds any.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { reviewStatus } from '../skills/bughunt/review-status.mjs'
import { awaitingFill, fillLedgerPath } from '../skills/bughunt/lens-providers.mjs'

const repo = mkdtempSync(join(realpathSync(tmpdir()), 'fill-weight-'))
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
  { encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()

try {
  git('init', '-q', '-b', 'main')
  const commit = (name, parent) => {
    writeFileSync(join(repo, 'cart.js'), name)
    git('add', 'cart.js')
    return git('commit-tree', git('write-tree'), '-m', name, ...(parent ? ['-p', parent] : []))
  }
  const oldBase = commit('base'), base = commit('parent branch', oldBase), head = commit('head', base), repaired = commit('repair', head)
  const state = join(repo, '.git', 'bughunt', 'pr-7')

  const bug = (extra = {}) => ({
    finding_id: 'F1', file_path: 'cart.js', line_range: [10, 12], bug_category: 'logic', severity: 'MEDIUM', confidence: 79,
    title: 'Discount applied twice', description: 'd', failure_scenario: { trigger: 't', path: 'cart.js:10', observable: 'o' },
    expected_behavior: 'e', actual_behavior: 'a', evidence: [{ file: 'cart.js', line: 11, quote: 'total -= discount' }],
    verification_status: 'confirmed', fix_status: 'none', head, history: [], test_results: [], ...extra,
  })
  const run = (arm, sha, fails) => ({ kind: 'repro', arm, sha, exit: fails ? 1 : 0, timedOut: false, marker: fails, error: null })
  const tested = verdict => ({ reproduction_artifact: { written: true, test_file: 't.test.mjs', how_it_fails: 'h', reason: '', verdict } })
  const LEFT = { reproduction_artifact: { written: false, assignedTo: 'claude', reason: 'assigned to claude before the hunt' } }

  const FIXED = { ...tested('REPRODUCED'), verification_status: 'reproduced', test_results: [run('head', head, true)], fix_status: 'verified', fix_artifact: { commit: repaired } }

  // The finding of the hunt that is reviewed; `at` is the commit that is reviewed when it is not the hunted head.
  const HUNT = {
    none: { findings: [] },
    LOW: { findings: [bug({ severity: 'LOW' })] },
    same: { findings: [bug(LEFT)] },
    'same, in other words': { findings: [bug({ title: 'The discount is taken off two times' })] },
    higher: { findings: [bug({ severity: 'HIGH' })] },
    stale: { findings: [bug({ stale: true, head: oldBase })] },
    not_reproduced: { findings: [bug({ ...tested('NOT_REPRODUCED'), verification_status: 'not_reproduced', test_results: [run('head', head, false)] })] },
    repaired: { at: repaired, findings: [bug({ ...FIXED, title: 'The discount is taken off two times' })] },
    'repaired, the very same claim': { at: repaired, findings: [bug(FIXED)] },
    // The repair hunt heard of it again at the same head: findings.mjs mergeFindings raises and adds, under the same id.
    'repaired after another report': { at: repaired, findings: [bug({ ...FIXED, severity: 'HIGH', also_reported_as: ['Negative total is never rejected (errors)'],
      evidence: [...bug().evidence, { file: 'cart.js', line: 12, quote: 'return total' }] })] },
    'repaired, rated lower': { at: repaired, findings: [bug({ ...FIXED, severity: 'LOW' })] },
    'repaired, without its evidence': { at: repaired, findings: [bug({ ...FIXED, evidence: [{ file: 'cart.js', line: 12, quote: 'return total' }] })] },
  }
  // The fill's copy of the finding that an earlier hunt gave it, by what its own test showed.
  const COPY = mergeBase => ({
    reproduced: bug({ ...tested('REPRODUCED'), verification_status: 'reproduced', test_results: [run('head', head, true), run('merge-base', mergeBase, false)] }),
    'not reproduced': bug({ ...tested('NOT_REPRODUCED'), verification_status: 'not_reproduced', test_results: [run('head', head, false)] }),
    untested: bug({ reproduction_artifact: { written: false, reason: 'no test could be written' } }),
  })
  const claim = (extra = {}) => ({ lenses: ['reproduce'], provider: 'claude', owed: ['F1'], ...extra })
  const hunt = findings => ({
    ...emptyLedger('pr-7'), target: { head, mergeBase: base, pr: 7 }, status: 'done', runs: [{ status: 'done', head }], findings,
    routing: { lenses: ['logic'], skipped: [], reasons: {} }, coverage: [{ lens: 'logic', status: 'covered', note: '', areas: 1, provider: 'codex' }],
  })
  const fill = (mergeBase, findings, extra = {}, took = claim()) => ({
    ...emptyLedger('pr-7'), target: { head, mergeBase, pr: 7 }, status: 'done', runs: [{ status: 'done', head, fill: took }], fill: took, findings, ...extra,
  })
  const review = (ledger, saved, at = head, provider = 'claude') => {
    rmSync(join(repo, '.git', 'bughunt'), { recursive: true, force: true })
    writeLedger(join(state, 'ledger.json'), ledger)
    for (const [to, one] of Object.entries(saved.target ? { [provider]: saved } : saved)) writeLedger(fillLedgerPath(state, head, to), one)
    const { disposition, because } = reviewStatus(repo, at, { base })
    return [disposition, ...because].join(' ')
  }
  const PASS = 'pass', HUNTS = 'changes_requested F1', FILLS = 'changes_requested claude:F1'

  // hunt's rating:   [reproduced, not reproduced, untested] at the hunt's merge-base, then the same at another one
  const TABLE = {
    none:           [[FILLS, PASS, PASS], [FILLS, PASS, PASS]],
    LOW:            [[FILLS, PASS, PASS], [FILLS, PASS, PASS]],
    same:           [[HUNTS, PASS, HUNTS], [HUNTS, HUNTS, HUNTS]],
    'same, in other words': [[HUNTS, HUNTS, HUNTS], [HUNTS, HUNTS, HUNTS]],
    higher:         [[HUNTS, HUNTS, HUNTS], [HUNTS, HUNTS, HUNTS]],
    stale:          [[FILLS, PASS, PASS], [FILLS, PASS, PASS]],
    not_reproduced: [[FILLS, PASS, PASS], [FILLS, PASS, PASS]],
    repaired:       [[FILLS, PASS, PASS], [FILLS, PASS, PASS]],
    // Its own repair answers it: landing it clears the review.
    'repaired, the very same claim': [[PASS, PASS, PASS], [PASS, PASS, PASS]],
    'repaired after another report': [[PASS, PASS, PASS], [PASS, PASS, PASS]],
    'repaired, rated lower': [[FILLS, PASS, PASS], [FILLS, PASS, PASS]],
    'repaired, without its evidence': [[FILLS, PASS, PASS], [FILLS, PASS, PASS]],
  }
  await test('a saved fill: what it proved never loses weight, what it only carried never adds any', () => {
    for (const [rating, { findings, at }] of Object.entries(HUNT)) [base, oldBase].forEach((mergeBase, i) => {
      const got = Object.values(COPY(mergeBase)).map(copy => review(hunt(findings), fill(mergeBase, [copy]), at))
      assert.deepEqual(got, TABLE[rating][i], `the hunt has it as ${rating}; the fill is from ${i ? 'another' : 'the same'} merge-base`)
    })
  })

  await test('a repair of a finding that lacks one of the reports in the proved copy does not answer that copy', () => {
    const copy = { ...COPY(base).reproduced, also_reported_as: ['Negative total is never rejected (errors)'] }
    assert.equal(review(hunt(HUNT['repaired, the very same claim'].findings), fill(base, [copy]), repaired), FILLS)
  })

  await test('a copy whose own test proves less than the hunt now says settles nothing: the hunt\'s finding was raised since', () => {
    const raised = hunt([bug({ ...LEFT, severity: 'HIGH' })])
    assert.equal(review(raised, fill(base, [COPY(base)['not reproduced']])), HUNTS)
  })

  await test('the very same claim under another id is not what the fill was given: it settles nothing, and the line says so', () => {
    const now = hunt([bug({ finding_id: 'F2', ...LEFT })]), saved = fill(base, [COPY(base)['not reproduced']])
    assert.equal(review(now, saved), 'changes_requested F2')
    assert.match(awaitingFill(now, state)[0], /^HUNT: F2 without a test: .* took no test of a finding as it is now/)
  })

  await test('a finding of the fill itself always counts, from any merge-base and whatever the hunt has there', () => {
    const own = bug({ finding_id: 'F2' })
    for (const mergeBase of [base, oldBase]) {
      assert.equal(review(hunt([]), fill(mergeBase, [own])), 'changes_requested claude:F2')
      assert.equal(review(hunt(HUNT.higher.findings), fill(mergeBase, [own])), 'changes_requested F1 claude:F2')
    }
  })

  await test('a proved bug is not hidden behind a finding of the hunt that a fill then settles as not reproduced', () => {
    // F1 was proved from an earlier wording; F2, near it, is what the later hunt says, and its test shows nothing.
    const proved = { ...COPY(base).reproduced, title: 'The total goes negative' }, near = bug({ finding_id: 'F2', ...LEFT })
    const shown = { ...COPY(base)['not reproduced'], finding_id: 'F2' }
    const took = claim({ owed: ['F1', 'F2'] })
    for (const copies of [[proved, shown], [shown, proved]]) assert.equal(review(hunt([near]), fill(base, copies, {}, took)), FILLS)
    // The same when another provider's fill settles it.
    const other = { ...near, reproduction_artifact: { written: false, assignedTo: 'codex', reason: 'assigned to codex before the hunt' } }
    assert.equal(review(hunt([other]), { claude: fill(base, [proved]), codex: fill(base, [shown], {}, claim({ provider: 'codex', owed: ['F2'] })) }), FILLS)
  })

  await test('a fill that did not finish, or that is at another head, settles nothing, and the copies it carried add nothing', () => {
    const { untested, 'not reproduced': shown } = COPY(base)
    for (const unusable of [{ status: 'escalate', reason: 'stopped' }, { runs: [{ status: 'escalate', head, fill: claim() }] }, { target: { head: repaired, mergeBase: base, pr: 7 } }]) {
      assert.equal(review(hunt(HUNT.same.findings), fill(base, [shown], unusable)), HUNTS)
      assert.equal(review(hunt([]), fill(base, [untested], unusable)), PASS)
    }
  })

  await test('the line after a hunt says when a saved fill cannot settle the open tests, as review-status reads it', () => {
    const open = hunt(HUNT.same.findings), line = saved => {
      review(open, saved)
      const lines = awaitingFill(open, state)
      assert.equal(lines.length, 1)
      return lines[0]
    }
    const { untested, 'not reproduced': shown } = COPY(base)
    assert.match(line(fill(base, [shown])), /^HUNT: reproduce on claude: its fill is saved \(.*\); review-status reads it with this hunt$/)
    assert.match(line(fill(oldBase, [untested])), /^HUNT: F1 without a test: the fill on claude at this head \(.*\) is from another merge-base, and there is one fill per head$/)
    assert.match(line(fill(base, [untested], { status: 'escalate', reason: 'stopped' })), /^HUNT: F1 without a test: the fill on claude at this head \(.*\) did not finish, and there is one fill per head$/)
    // The fill tested F1 as another claim: the hunt has raised it since. A lens it took is still named.
    const older = bug({ ...COPY(base)['not reproduced'], severity: 'LOW' })
    assert.match(line(fill(base, [older])), /^HUNT: F1 without a test: .* took no test of a finding as it is now, and there is one fill per head; review-status reads what it took$/)
    assert.match(line(fill(base, [older], {}, claim({ lenses: ['errors', 'reproduce'] }))), /^HUNT: F1 without a test: .* took errors only, and there is one fill per head/)
    // The hunt has the very claim, but the fill was not given it: it is a finding of the fill's own.
    assert.match(line(fill(base, [shown], {}, claim({ owed: ['F2'] }))), /^HUNT: F1 without a test: .* took no test of a finding as it is now/)
    // A lens is open too, and the fill took neither: then the lens decides.
    open.coverage.push({ lens: 'security', status: 'not_covered', assignedTo: 'claude', note: '', areas: 0 })
    assert.match(line(fill(base, [], {}, claim({ lenses: ['errors'], owed: undefined }))), /^HUNT: security,reproduce stay not covered: .* hunted errors, and there is one fill per head; a new full hunt can cover them$/)
    assert.match(line(fill(base, [], { status: 'escalate', reason: 'stopped' }, claim({ lenses: ['errors'], owed: undefined }))), /^HUNT: security,reproduce stay not covered: .* hunted errors, and/)
    // It took both and did not finish: neither is settled.
    const both = claim({ lenses: ['security', 'reproduce'] })
    for (const [saved, why] of [[fill(base, [], { status: 'escalate', reason: 'stopped' }, both), 'did not finish'], [fill(oldBase, [shown], {}, both), 'is from another merge-base']]) {
      assert.match(line(saved), new RegExp(`^HUNT: security not covered and F1 without a test: the fill on claude at this head \\(.*\\) ${why}, and there is one fill per head$`))
    }
  })
} finally { rmSync(repo, { recursive: true, force: true }) }
