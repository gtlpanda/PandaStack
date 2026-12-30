// A split hunt's fill saves its own ledger, so the cap it records at a head is in that fill's ledger only. The cap holds
// wherever that head is judged, also when the PR went back to an earlier head, was hunted there uncapped and came back.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs'
import { disposition, emptyLedger, readLedger, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { reviewStatus } from '../skills/bughunt/review-status.mjs'
import { fillLedgerPath } from '../skills/bughunt/lens-providers.mjs'
import { residualDisposition } from '../skills/bughunt/land.mjs'

const test = import.meta.main ? nodeTest : workflowTest

const FINDING = (id, extra = {}) => ({
  finding_id: id, file_path: 'src/auth.js', line_range: [3, 4], bug_category: 'security', severity: 'HIGH', confidence: 85,
  title: 'Token compared with ==', description: 'd', failure_scenario: { trigger: 't', path: 'src/auth.js:3', observable: 'o' },
  expected_behavior: 'e', actual_behavior: 'a', evidence: [{ file: 'src/auth.js', line: 3, quote: 'token == expected' }],
  verification_status: 'candidate', fix_status: 'none', history: [], test_results: [], ...extra,
})

// PR 7: codeHead changes a.js, docsHead adds one docs-only commit to it.
function fixture(work) {
  const repo = mkdtempSync(join(realpathSync(tmpdir()), 'split-carried-cap-'))
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    { encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()
  const commit = (file, text) => {
    writeFileSync(join(repo, file), text)
    git('add', '-A'); git('commit', '-q', '-m', `change ${file}`)
    return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '-q', '-b', 'main')
    mkdirSync(join(repo, 'docs'))
    const base = commit('a.js', 'a\n')
    git('switch', '-qc', 'feat')
    const codeHead = commit('a.js', 'changed\n'), docsHead = commit('docs/notes.md', 'notes\n')
    const state = join(repo, '.git', 'bughunt', 'pr-7')
    // Both legs of one finished split hunt at head: codex hunts logic, claude fills security.
    const splitHunt = (head, at, fillExtra = {}) => {
      const intake = { key: 'pr-7', target: { kind: 'pr', pr: 7, label: 'PR #7', head, mergeBase: base } }
      const main = join(state, 'ledger.json'), fill = fillLedgerPath(state, head, 'claude')
      writeLedger(main, saveRun(readLedger(main, 'pr-7'), intake, {
        status: 'done', findings: [], routing: { lenses: ['logic'], skipped: [], reasons: {}, assigned: { security: 'claude' } },
        coverage: [{ lens: 'security', status: 'not_covered', note: '', areas: 0, assignedTo: 'claude' }, { lens: 'logic', status: 'covered', note: '', areas: 1, provider: 'codex' }],
      }, at))
      writeLedger(fill, saveRun(emptyLedger('pr-7'), intake, {
        status: 'done', findings: [], fill: { lenses: ['security'], provider: 'claude' },
        coverage: [{ lens: 'security', status: 'covered', note: '', areas: 1, provider: 'claude' }], ...fillExtra,
      }, at))
    }
    work({ codeHead, docsHead, splitHunt, fillAt: head => fillLedgerPath(state, head, 'claude'), status: head => reviewStatus(repo, head, { base: 'main', pr: 7 }) })
  } finally { rmSync(repo, { recursive: true, force: true }) }
}

await test('split: uncapped hunts at both heads leave the docs head a pass with a complete open list', () => fixture(({ codeHead, docsHead, splitHunt, status }) => {
  splitHunt(docsHead, '2026-01-01T00:00:00.000Z')
  splitHunt(codeHead, '2026-01-02T00:00:00.000Z')
  const r = status(docsHead)
  assert.deepEqual([r.hunted, r.head, r.disposition, r.open], [true, codeHead, 'pass', []])
}))

await test('split: a cap a fill recorded at the docs head holds after an uncapped hunt at the earlier head is carried to it', () => fixture(({ codeHead, docsHead, splitHunt, status }) => {
  splitHunt(docsHead, '2026-01-01T00:00:00.000Z', { capped: true })
  assert.equal(status(docsHead).open, null, 'the direct review of the docs head does not know every open finding')
  // The PR goes back to the code head, is hunted there with nothing capped, and returns to the docs head.
  splitHunt(codeHead, '2026-01-02T00:00:00.000Z')
  const r = status(docsHead)
  assert.deepEqual({ disposition: r.disposition, open: r.open }, { disposition: 'manual_review', open: null },
    `the fill's cap at the covered docs head is ignored: got ${r.disposition}, open ${JSON.stringify(r.open)}`)
}))

await test('split: a fill at the covered docs head whose caps cannot be read is never a pass', () => fixture(({ codeHead, docsHead, splitHunt, fillAt, status }) => {
  splitHunt(docsHead, '2026-01-01T00:00:00.000Z')
  splitHunt(codeHead, '2026-01-02T00:00:00.000Z')
  writeFileSync(fillAt(docsHead), JSON.stringify({ ...readLedger(fillAt(docsHead), 'pr-7'), cappedHeads: docsHead })) // not a list
  const r = status(docsHead)
  assert.deepEqual([r.disposition, r.open], ['manual_review', null])
  assert.match(r.because.join('; '), /the fill on claude at [0-9a-f]{12}: the fill cannot be read .*cappedHeads/)
  rmSync(fillAt(docsHead)) // a fill that started there and saved nothing holds no cap
  assert.deepEqual([status(docsHead).disposition, status(docsHead).open], ['pass', []])
}))

await test('split: a capped run with no head could be a cap at any head, so it holds at every covered one', () => {
  for (const leg of ['the main ledger', 'the fill at the hunted head', 'the fill at the docs head']) fixture(({ codeHead, docsHead, splitHunt, fillAt, status }) => {
    splitHunt(docsHead, '2026-01-01T00:00:00.000Z')
    splitHunt(codeHead, '2026-01-02T00:00:00.000Z')
    const file = { 'the main ledger': join(fillAt(codeHead), '..', '..', '..', 'ledger.json'), 'the fill at the hunted head': fillAt(codeHead), 'the fill at the docs head': fillAt(docsHead) }[leg]
    const saved = readLedger(file, 'pr-7')
    writeFileSync(file, JSON.stringify({ ...saved, runs: [{ status: 'done', capped: true }, ...saved.runs] }))
    assert.deepEqual([status(docsHead).disposition, status(docsHead).open], ['manual_review', null], leg)
  })
})

await test('split: a fill that cannot be read at the docs head never hides a bug the hunted head\'s fill confirmed', () => fixture(({ codeHead, docsHead, splitHunt, fillAt, status }) => {
  splitHunt(docsHead, '2026-01-01T00:00:00.000Z')
  splitHunt(codeHead, '2026-01-02T00:00:00.000Z')
  writeFileSync(fillAt(codeHead), JSON.stringify({ ...readLedger(fillAt(codeHead), 'pr-7'), findings: [FINDING('F1', { head: codeHead, verification_status: 'confirmed' })] }))
  writeFileSync(fillAt(docsHead), JSON.stringify({ ...readLedger(fillAt(docsHead), 'pr-7'), cappedHeads: 'x' })) // not a list
  const r = status(docsHead)
  assert.deepEqual([r.disposition, r.open], ['changes_requested', null])
  assert.match(r.because.join('; '), /claude:F1.*the fill cannot be read/)
}))

await test('a hunt whose caps cannot be told is not a pass in its own report either, before or after its fixes land', () => {
  const head = 'a'.repeat(40)
  const ledger = runs => ({ ...emptyLedger('pr-7'), target: { head }, status: 'done', runs, routing: { lenses: ['logic'], skipped: [], reasons: {} },
    coverage: [{ lens: 'logic', status: 'covered', note: '', areas: 1 }] })
  for (const judge of [disposition, residualDisposition]) {
    assert.equal(judge(ledger([{ status: 'done', head }])).disposition, 'pass', judge.name)
    assert.equal(judge(ledger([{ status: 'done', capped: true }, { status: 'done', head }])).disposition, 'manual_review', judge.name)
  }
})
