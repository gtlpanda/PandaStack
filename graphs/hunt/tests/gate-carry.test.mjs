// gate-carry.test.mjs - the merge hook (gate.mjs) and a hunt carried across a merge of the base (review-status'
// mergeCarry). The hook carries a hunt only when origin/<base> is the base branch's tip on GitHub now (liveBaseTip),
// never gh pr view's baseRefOid, which is the base as of the PR's last push: a stale or unknown tip means no carry
// (am-carry r3 F5). A head whose findings were capped stays capped for good, whatever runs follow (r3 F2), and a capped
// hunt is never a pass, carried or not (r3 F4). Run by scripts/test-workflow.mjs. Every fixture is a real temp repo
// with a fake gh.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, chmodSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../skills/bughunt/git-env.mjs'
import { gateDecision, prLocation } from '../skills/bughunt/gate.mjs'
import { reviewStatus } from '../skills/bughunt/review-status.mjs'
import { disposition, emptyLedger, findingsCapped, ledgerProblems, readLedger, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { archiveLedger, residualDisposition } from '../skills/bughunt/land.mjs'
import { existsSync, readFileSync } from 'node:fs'

const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const J = JSON.stringify
const POLICY = '.pandastack/merge-policy.json'
const REFUTED = head => ({
  finding_id: 'F1', title: 'bug', description: 'd', file_path: 'a.js', line_range: [1, 1], bug_category: 'logic', severity: 'HIGH', confidence: 90,
  expected_behavior: 'e', actual_behavior: 'a', failure_scenario: { trigger: 't', path: 'p', observable: 'o' }, evidence: [{ file: 'a.js', line: 1, quote: 'q' }],
  verification_status: 'refuted', fix_status: 'none', head, history: [], test_results: [],
})

// PR 7 (feat into main): a.js changed, hunted at H; main then moves (c.js) and is merged into feat, giving the head M.
// origin/main is main's tip. ledger(extra) rewrites the hunt's ledger. decide(view, live) answers gh pr view with view
// and the branch read (liveBaseTip) with live: a sha, or null for a failed read; by default both name main's tip.
function fixture(work) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gate-carry-')))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  const commit = files => {
    for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text) }
    git('add', '-A'); git('commit', '-q', '-m', 'change'); return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '-q', '-b', 'main')
    const base = commit({ 'a.js': 'a\n', [POLICY]: J({ version: 1, carryOver: true }) })
    git('switch', '-qc', 'feat')
    const head = commit({ 'a.js': 'changed\n' })
    git('switch', '-q', 'main'); const tip = commit({ 'c.js': 'c\n' }); git('switch', '-q', 'feat')
    git('merge', '-q', '--no-edit', 'main'); const merged = git('rev-parse', 'HEAD')
    git('update-ref', 'refs/remotes/origin/main', tip)
    const ledger = (extra = {}) => {
      const dir = join(repo, '.git', 'bughunt', 'pr-7')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'ledger.json'), J({ version: 1, key: 'pr-7', target: { kind: 'pr', pr: 7, head, mergeBase: base, url: 'https://github.com/o/r/pull/7' },
        findings: [], coverage: [], routing: null, status: 'done', reason: null, runs: [{ at: '2026-12-25T00:00:00Z', mode: 'discover', head, status: 'done' }], ...extra }))
    }
    ledger()
    const decide = (view = {}, live = tip) => {
      const gh = join(root, 'gh')
      const answer = J({ number: 7, headRefOid: merged, headRefName: 'feat', baseRefName: 'main', baseRefOid: tip, url: 'https://github.com/o/r/pull/7', ...view })
      writeFileSync(gh, `#!/usr/bin/env node\nconst line = process.argv.slice(2).join(' ')\nif (line.startsWith('pr view')) { process.stdout.write(${J(answer)}); process.exit(0) }\n` +
        `if (line === 'api --hostname ' + ${J(new globalThis.URL(JSON.parse(answer).url).host)} + ' repos/o/r/branches/main --jq .commit.sha' && ${J(live)} !== null) { process.stdout.write(${J(live)} + '\\n'); process.exit(0) }\n` +
        `process.stderr.write('no answer for ' + line); process.exit(1)\n`)
      chmodSync(gh, 0o755)
      return gateDecision(`gh pr merge 7 --merge --match-head-commit ${merged}`, repo, { env: { ...process.env, PANDASTACK_REVIEW_GATE: '', GH_REPO: '', PANDASTACK_GATE_GH: gh } })
    }
    work({ repo, git, commit, base, head, tip, merged, ledger, decide })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('the merge hook carries a hunt across a merge of the base when origin/<base> is GitHub\'s base tip', () => fixture(({ repo, merged, decide }) => {
  assert.equal(decide(), null, 'carried: the merge applies exactly the PR\'s changes')
  // reviewStatus' carry option is a function; any other value, the old boolean true included, turns carry off.
  const carried = carry => reviewStatus(repo, merged, { base: 'main', ...(carry === undefined ? {} : { carry }) }).hunted
  assert.deepEqual([undefined, () => true, () => false, () => 'yes', true, 1, null].map(carried), [true, true, false, false, false, false, false])
}))

await test('the merge hook carries only against the base branch\'s live tip, never gh\'s baseRefOid (am-carry r3 F5)', () => fixture(({ git, commit, tip, decide }) => {
  // The remote base moved on and turned carry off. gh pr view still names the old tip (the base at the PR's last push),
  // and so does this clone's origin/main: only the branch read sees the new tip.
  git('switch', '-q', 'main'); const newer = commit({ [POLICY]: J({ version: 1, carryOver: false }) }); git('switch', '-q', 'feat')
  assert.equal(git('rev-parse', 'refs/remotes/origin/main'), tip)
  const stale = decide({ baseRefOid: tip }, newer)
  assert.match(String(stale), /no finished \/bughunt covers PR #7/, 'origin/main and baseRefOid agree, but the branch has moved: no carry')
  assert.match(String(stale), /git fetch origin main/, 'the denial says to fetch the base')
  assert.match(String(decide({}, 'f'.repeat(40))), /no finished \/bughunt covers PR #7/, 'a live tip this clone does not hold')
  assert.match(String(decide({}, null)), /no finished \/bughunt covers PR #7/, 'the branch could not be read')
  assert.match(String(decide({}, 'not a sha')), /no finished \/bughunt covers PR #7/, 'the branch read gave no commit')
  // Once fetched, the current base's policy decides: carryOver false, so no carry, whatever baseRefOid says.
  git('update-ref', 'refs/remotes/origin/main', newer)
  assert.match(String(decide({ baseRefOid: newer }, newer)), /no finished \/bughunt covers PR #7/, 'the current base turned carry off')
}))

await test('a hunt that dropped findings over its cap is never a pass, at its own head or carried (am-carry r3 F4)', () => fixture(({ repo, head, merged, ledger, decide }) => {
  // Only the ledger's list says so: the capped run row has expired (r3 F2, read through reviewStatus).
  ledger({ findings: [REFUTED(head)], cappedHeads: [head] })
  for (const sha of [head, merged]) {
    const s = reviewStatus(repo, sha, { base: 'main' })
    assert.deepEqual([s.hunted, s.disposition, s.open], [true, 'manual_review', null], sha === head ? 'at H' : 'carried to M')
    assert.ok(s.because.some(b => /cap/.test(b)), J(s.because))
    assert.equal(s.because.filter(b => /cap/.test(b)).length, 1, `the cap is said once: ${J(s.because)}`)
  }
  assert.match(String(decide()), /manual_review/, 'the merge hook needs a person')
}))

await test('a head whose findings were capped stays capped, whatever runs follow (am-carry r3 F2)', () => {
  const [A, B] = ['a'.repeat(40), 'b'.repeat(40)]
  const at = head => ({ key: 'pr-7', target: { head, label: 'x' } })
  const done = (l, head, extra = {}, n = 1) => { for (let i = 0; i < n; i += 1) l = saveRun(l, at(head), { status: 'done', findings: [], ...extra }, `t${i}`); return l }
  let l = done(emptyLedger('pr-7'), A, { capped: true })
  assert.equal(findingsCapped(l, A), true, 'the finished capped run caps A (its row until the next save lists it: S2a hunt r3 F5)')
  l = done(l, A, {}, 25)
  assert.equal(l.runs.some(r => r.capped), false, 'the capped run row has expired')
  assert.equal(findingsCapped(l, A), true, 'still capped at A')
  l = saveRun(l, at(A), { status: 'escalate', findings: [] }, 'te')
  assert.equal(findingsCapped(l, A), true, 'an unfinished run changes nothing')
  // Another head, finished clean or capped, clears nothing: the PR can come back to A.
  l = done(done(l, B), A, {}, 25)
  assert.equal(findingsCapped(l, A), true, 'back at A after B')
  assert.equal(findingsCapped(l, B), false)
  l = done(done(l, B, { capped: true }), B)
  assert.deepEqual(l.cappedHeads, [A, B], 'one entry per head, in order')
  l = done(l, B, { capped: true }, 25)
  assert.deepEqual(l.cappedHeads, [A, B], 'no duplicates')
  assert.equal(findingsCapped(l, A) && findingsCapped(l, B), true)
  assert.equal(findingsCapped({ runs: [], cappedHeads: [A] }, A), true)
  // A list that is not a list of commits makes the ledger unsound: it is never read as "not capped".
  for (const bad of [A, [A, 7], null, {}]) assert.ok(ledgerProblems({ ...emptyLedger('k'), cappedHeads: bad }).some(p => /cappedHeads/.test(p)), J(bad))
  assert.deepEqual(ledgerProblems({ ...emptyLedger('k'), cappedHeads: [A] }), [])
})

await test('a new hunt in the same state directory keeps the heads the earlier ledger capped (am-carry r3 F2)', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gate-carry-archive-')))
  const A = 'a'.repeat(40)
  try {
    const ledgerFile = join(dir, 'ledger.json')
    writeLedger(ledgerFile, saveRun(emptyLedger('pr-7'), { key: 'pr-7', target: { head: A, label: 'x' } }, { status: 'done', findings: [], capped: true }, 't0'))
    archiveLedger(dir, 's1', 'pr-7')
    assert.ok(existsSync(join(dir, 'ledger-s1.json')), 'the old ledger is set aside')
    const fresh = readLedger(ledgerFile, 'pr-7')
    assert.deepEqual([fresh.runs, fresh.findings, fresh.cappedHeads], [[], [], [A]])
    assert.equal(findingsCapped(saveRun(fresh, { key: 'pr-7', target: { head: A, label: 'x' } }, { status: 'done', findings: [] }, 't1'), A), true, 'a clean new hunt at A')
    // Nothing capped: no new file. No old ledger: nothing happens. An unsound one whose caps can be read (none here) is
    // set aside as it was; one whose caps cannot be told stays (S2a hunt r6 F7, below).
    writeLedger(ledgerFile, emptyLedger('pr-7')); archiveLedger(dir, 's2', 'pr-7')
    assert.equal(existsSync(ledgerFile), false)
    archiveLedger(dir, 's3', 'pr-7')
    assert.equal(existsSync(join(dir, 'ledger-s3.json')), false)
    writeFileSync(ledgerFile, J({ key: 'not a slug', runs: [] })); archiveLedger(dir, 's4', 'pr-7')
    assert.equal(readFileSync(join(dir, 'ledger-s4.json'), 'utf8'), J({ key: 'not a slug', runs: [] })); assert.equal(existsSync(ledgerFile), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await test('a capped hunt is never a pass: disposition holds the cap at the hunted head, so the report, the CLI and autobuild agree (S2a hunt r1 F8)', () => {
  const [A, B] = ['a'.repeat(40), 'b'.repeat(40)]
  const at = head => ({ key: 'pr-7', target: { head, label: 'x' } })
  const CAP = 'findings over the cap were dropped at this head'
  const capped = saveRun(emptyLedger('pr-7'), at(A), { status: 'done', findings: [], capped: true }, 't0')
  assert.deepEqual(disposition(capped), { disposition: 'manual_review', because: [CAP] })
  assert.deepEqual(residualDisposition(capped), { disposition: 'manual_review', because: [CAP] }, 'autobuild\'s fresh path')
  const legacy = { ...capped }; delete legacy.cappedHeads
  assert.deepEqual(disposition(legacy).disposition, 'manual_review', 'a legacy ledger: the capped row alone')
  const fixed = { ...capped, findings: [{ ...REFUTED(A), verification_status: 'reproduced', fix_status: 'verified' }] }
  assert.equal(residualDisposition(fixed).disposition, 'manual_review', 'landed fixes do not lift the cap')
  const blocked = { ...capped, findings: [{ ...REFUTED(A), verification_status: 'reproduced' }] }
  assert.deepEqual(disposition(blocked), { disposition: 'changes_requested', because: ['F1', CAP] })
  // A hunt at B is judged at B: A's cap is A's.
  const atB = saveRun(capped, at(B), { status: 'done', findings: [] }, 't1')
  assert.deepEqual(disposition(atB), { disposition: 'pass', because: [] })
  assert.deepEqual(disposition({ ...emptyLedger('k'), status: 'done', cappedHeads: [A] }), { disposition: 'pass', because: [] }, 'no target head: nothing to hold')
})

await test('archiving a legacy ledger keeps the cap of its finished capped rows, not only its cappedHeads list (S2a hunt r1 F7)', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gate-carry-legacy-')))
  const [A, B] = ['a'.repeat(40), 'b'.repeat(40)]
  try {
    const ledgerFile = join(dir, 'ledger.json')
    const l = saveRun(saveRun(emptyLedger('pr-7'), { key: 'pr-7', target: { head: A, label: 'x' } }, { status: 'done', findings: [], capped: true }, 't0'),
      { key: 'pr-7', target: { head: B, label: 'x' } }, { status: 'escalate', findings: [], capped: true }, 't1')
    delete l.cappedHeads
    writeLedger(ledgerFile, l)
    archiveLedger(dir, 's1', 'pr-7')
    assert.deepEqual(readLedger(ledgerFile, 'pr-7').cappedHeads, [A], 'the finished capped row is kept; the unfinished one is not')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await test('the base tip is read on the PR\'s own GitHub host, never gh\'s default one (S2a hunt r1 F9)', () => fixture(({ head, base, merged, ledger, decide }) => {
  const GHE = 'https://ghe.example.com/o/r/pull/7'
  ledger({ target: { kind: 'pr', pr: 7, head, mergeBase: base, url: GHE } })
  assert.equal(decide({ url: GHE }), null, 'carried: the tip was read on ghe.example.com')
  void merged
}))

await test('saving a run keeps a legacy ledger\'s capped rows as capped heads before old rows expire (S2a hunt r2 F7)', () => {
  const [A, B] = ['a'.repeat(40), 'b'.repeat(40)]
  const at = head => ({ key: 'pr-7', target: { head, label: 'x' } })
  let l = saveRun(emptyLedger('pr-7'), at(A), { status: 'done', findings: [], capped: true }, 't0')
  delete l.cappedHeads // a ledger from before the list: the cap is in the row alone
  for (let i = 0; i < 19; i += 1) l = { ...l, runs: [...l.runs, { at: `r${i}`, mode: 'discover', head: B, status: 'done' }] }
  assert.equal(l.runs.length, 20); assert.equal(findingsCapped(l, A), true, 'the oldest row holds the cap')
  const next = saveRun(l, at(A), { status: 'done', findings: [] }, 't1')
  assert.equal(next.runs.some(r => r.capped), false, 'the capped row expired')
  assert.deepEqual(next.cappedHeads, [A]); assert.equal(findingsCapped(next, A), true)
  assert.equal(disposition(next).disposition, 'manual_review')
})

await test('archiving writes the cap-only ledger before the old one leaves: a failed write keeps the caps active (S2a hunt r2 F8)', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gate-carry-archive-fail-')))
  const A = 'a'.repeat(40)
  try {
    const ledgerFile = join(dir, 'ledger.json')
    writeLedger(ledgerFile, saveRun(emptyLedger('pr-7'), { key: 'pr-7', target: { head: A, label: 'x' } }, { status: 'done', findings: [], capped: true }, 't0'))
    mkdirSync(`${ledgerFile}.tmp`) // the replacement cannot be written
    assert.throws(() => archiveLedger(dir, 's1', 'pr-7'))
    assert.equal(findingsCapped(readLedger(ledgerFile, 'pr-7'), A), true, 'ledger.json still holds the cap')
    rmSync(`${ledgerFile}.tmp`, { recursive: true })
    archiveLedger(dir, 's2', 'pr-7')
    assert.deepEqual(readLedger(ledgerFile, 'pr-7').cappedHeads, [A]); assert.ok(existsSync(join(dir, 'ledger-s2.json')))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await test('only a completed hunt leaves a permanent cap: a native run marked escalate after its graph finished leaves none (S2a hunt r3 F5)', () => {
  const A = 'a'.repeat(40)
  const at = { key: 'pr-7', target: { head: A, label: 'x' } }
  let l = saveRun(emptyLedger('pr-7'), at, { status: 'done', findings: [], capped: true }, 't0')
  assert.equal(findingsCapped(l, A), true, 'a finished capped run caps its head')
  // native-runner.mjs publishes the same run as escalate while host checks run, and leaves it so if they never finish.
  l.status = 'escalate'; l.runs.at(-1).status = 'escalate'
  assert.equal(findingsCapped(l, A), false, 'an unfinished run leaves no cap')
  l = saveRun(l, at, { status: 'done', findings: [] }, 't1')
  assert.deepEqual([findingsCapped(l, A), l.cappedHeads], [false, undefined], 'a complete uncapped retry at A is not capped')
})

await test('archiving stops, leaving ledger.json in place, when it cannot be read (S2a hunt r3 F8)', () => {
  if (process.getuid?.() === 0) return // root reads a 000 file
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gate-carry-archive-unreadable-')))
  const A = 'a'.repeat(40), ledgerFile = join(dir, 'ledger.json')
  try {
    writeLedger(ledgerFile, saveRun(saveRun(emptyLedger('pr-7'), { key: 'pr-7', target: { head: A, label: 'x' } }, { status: 'done', findings: [], capped: true }, 't0'),
      { key: 'pr-7', target: { head: A, label: 'x' } }, { status: 'done', findings: [] }, 't1'))
    chmodSync(ledgerFile, 0o000)
    assert.throws(() => archiveLedger(dir, 's1', 'pr-7'), /cannot read/)
    chmodSync(ledgerFile, 0o600)
    assert.deepEqual(readLedger(ledgerFile, 'pr-7').cappedHeads, [A], 'ledger.json and its cap stay where the next hunt reads them')
    assert.equal(existsSync(join(dir, 'ledger-s1.json')), false)
  } finally { chmodSync(ledgerFile, 0o600); rmSync(dir, { recursive: true, force: true }) }
})

await test('one parser of PR urls: the authority keeps its port; anything that is not exactly a PR url is null (S2a hunt r2 F9)', () => {
  assert.deepEqual(prLocation('https://github.com/o/r/pull/7', 7), { authority: 'github.com', owner: 'o', name: 'r', number: 7, url: 'https://github.com/o/r/pull/7' })
  assert.deepEqual(prLocation('https://ghe.example.com:8443/o/r.js/pull/12'), { authority: 'ghe.example.com:8443', owner: 'o', name: 'r.js', number: 12, url: 'https://ghe.example.com:8443/o/r.js/pull/12' })
  for (const bad of ['http://github.com/o/r/pull/7', 'https://github.com/o/r/pull/7/files', 'https://github.com/../r/pull/7', 'https://github.com/o/r/pull/07',
    'https://github.com:/o/r/pull/7', 'https://github.com:0/o/r/pull/7', 'https://user@github.com/o/r/pull/7', 'https://github.com/o/r/pull/7?x', ' https://github.com/o/r/pull/7', 7, null, undefined]) {
    assert.equal(prLocation(bad), null, String(bad))
  }
  assert.equal(prLocation('https://github.com/o/r/pull/7', 8), null, 'another number')
  // Every name main's parser took, a leading dot or dash included (a .github repository); only '.' and '..' are refused.
  for (const [owner, name] of [['o', '.github'], ['.o', 'r'], ['o', '-x'], ['o-', 'r_'], ['O', 'R.git']]) {
    assert.deepEqual([prLocation(`https://github.com/${owner}/${name}/pull/7`)?.owner, prLocation(`https://github.com/${owner}/${name}/pull/7`)?.name], [owner, name], `${owner}/${name}`)
  }
  for (const bad of ['https://github.com/o/./pull/7', 'https://github.com/./r/pull/7', 'https://github.com/o/../pull/7', 'https://github.com/o/r r/pull/7']) assert.equal(prLocation(bad), null, bad)
})

await test('a PR url with an explicit port carries: the tip is read on that authority (S2a hunt r2 F9)', () => fixture(({ head, base, ledger, decide }) => {
  const PORTED = 'https://ghe.example.com:8443/o/r/pull/7'
  ledger({ target: { kind: 'pr', pr: 7, head, mergeBase: base, url: PORTED } })
  assert.equal(decide({ url: PORTED }), null, 'carried: read on ghe.example.com:8443')
}))

// S2a hunt r6 F7: the caps are decided from one read, and a ledger whose caps cannot be told is held, never set aside.
await test('archiving decides from one read: a ledger that changes between reads, or whose caps cannot be told, keeps its caps (S2a hunt r6 F7)', async () => {
  const A = 'a'.repeat(40)
  const capped = J(saveRun(emptyLedger('pr-7'), { key: 'pr-7', target: { head: A, label: 'x' } }, { status: 'done', findings: [], capped: true }, 't0'))
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gate-carry-archive-once-')))
  const ledgerFile = join(dir, 'ledger.json')
  try {
    // The first read of ledger.json gets the capped ledger, any later read '{' (an error on a second read).
    // readFileSync is replaced in node:fs and synced into its ESM exports, so land.mjs's import sees it. A FIFO
    // did this before, but it carries a stream, not reads: on Linux the second writer joined the first read.
    writeFileSync(ledgerFile, capped)
    const realRead = fs.readFileSync
    let reads = 0
    fs.readFileSync = function (path, ...rest) { return path === ledgerFile && reads++ > 0 ? '{' : realRead.call(this, path, ...rest) }
    syncBuiltinESMExports()
    try { archiveLedger(dir, 's1', 'pr-7') } finally { fs.readFileSync = realRead; syncBuiltinESMExports() }
    assert.equal(reads, 1, 'ledger.json is read once')
    assert.deepEqual(readLedger(ledgerFile, 'pr-7').cappedHeads, [A], 'the cap the one read saw stays active')
    assert.equal(readFileSync(join(dir, 'ledger-s1.json'), 'utf8'), capped, 'the archive holds what was judged')
    // Unsound, but its caps can be read: kept.
    writeFileSync(ledgerFile, J({ ...JSON.parse(capped), key: 'Not A Slug' })); archiveLedger(dir, 's2', 'pr-7')
    assert.deepEqual(readLedger(ledgerFile, 'pr-7').cappedHeads, [A], 'an unsound ledger\'s caps are kept')
    // Caps that cannot be told: held, ledger.json as it was, nothing archived.
    for (const [why, text] of [
      ['not JSON', '{'],
      ['not an object', '[1]'],
      ['cappedHeads not a list of commits', J({ ...emptyLedger('pr-7'), cappedHeads: A })],
      ['runs not a list', J({ ...emptyLedger('pr-7'), runs: { 0: { status: 'done', head: A, capped: true } } })],
      ['a finished capped run with no head', J({ ...emptyLedger('pr-7'), runs: [{ status: 'done', capped: true }] })],
    ]) {
      writeFileSync(ledgerFile, text)
      assert.throws(() => archiveLedger(dir, `s-${why}`, 'pr-7'), /capped heads cannot be told/, why)
      assert.equal(readFileSync(ledgerFile, 'utf8'), text, `${why}: ledger.json stays`)
      assert.equal(existsSync(join(dir, `ledger-s-${why}.json`)), false, `${why}: nothing archived`)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ---------- merging main (#210, a declined step is a recorded outcome) into the carry and caps rules ----------
await test('main merge: a hunt carried while the receipts became unreadable is never a review: it looks again and holds', () => fixture(({ repo, merged }) => {
  const store = join(repo, '.git', 'native-resolutions')
  let asked = 0
  // The carry answer drops a stray file into the receipt store: from then on the receipts cannot be read.
  const carry = () => { asked += 1; mkdirSync(store, { recursive: true }); writeFileSync(join(store, 'stray'), 'x'); return true }
  try {
    const s = reviewStatus(repo, merged, { base: 'main', carry })
    assert.ok(asked >= 1, 'the carry was asked')
    assert.equal(s.hunted, false, `receipts that cannot be read never carry a hunt: ${J(s)}`)
  } finally { rmSync(store, { recursive: true, force: true }) }
}))

await test('main merge: a capped run that also declined a step keeps both its cap and its row past the run limit', () => {
  const A = 'a'.repeat(40), B = 'b'.repeat(40)
  let l = saveRun(emptyLedger('pr-7'), { key: 'pr-7', target: { head: A, label: 'x' } }, { status: 'done', findings: [], capped: true, declined: ['hunt: security'] }, 't0')
  for (let i = 1; i <= 25; i += 1) l = saveRun(l, { key: 'pr-7', target: { head: B, label: 'x' } }, { status: 'done', findings: [] }, `t${i}`)
  assert.deepEqual(ledgerProblems(l), [])
  assert.deepEqual(l.cappedHeads, [A], 'the cap outlives its row')
  assert.ok(l.runs.some(r => r.head === A && r.declined?.length), 'the decline is kept past the limit')
})

await test('main merge: archiving never overwrites a ledger set aside before, with caps or without', () => {
  const A = 'a'.repeat(40)
  const capped = J(saveRun(emptyLedger('pr-7'), { key: 'pr-7', target: { head: A, label: 'x' } }, { status: 'done', findings: [], capped: true }, 't0'))
  for (const text of [J(emptyLedger('pr-7')), capped]) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gate-carry-archive-free-')))
    try {
      writeFileSync(join(dir, 'ledger-s1.json'), 'an earlier decline')
      writeFileSync(join(dir, 'ledger.json'), text)
      archiveLedger(dir, 's1', 'pr-7')
      assert.equal(readFileSync(join(dir, 'ledger-s1.json'), 'utf8'), 'an earlier decline', 'the earlier archive stays')
      assert.equal(readFileSync(join(dir, 'ledger-s1-2.json'), 'utf8'), text, 'this one is set aside under a free name')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
})

// #216 hunt (6b0a49c) F7: a cap the ledger records at a head holds wherever that head is judged, also when the answer
// is carried to it from a hunt at an earlier commit. Else a PR that went back to an ancestor, was hunted there
// uncapped and came back reads as a clean pass at the very head whose findings were dropped (fail-open).
await test('#216 r F7: a head the ledger records as capped is never a pass when the review is carried to it', () => fixture(({ repo, git, commit, base, head, tip, merged, ledger }) => {
  const docs = commit({ 'docs/x.md': 'docs\n' }) // feat: merged (M) then a docs-only commit
  const runs = capped => [{ at: '2026-12-27T00:00:00Z', mode: 'discover', head: capped, status: 'done', capped: true }, { at: '2026-12-27T01:00:00Z', mode: 'discover', head, status: 'done' }]
  for (const [why, capped, at] of [['carried by a docs-only commit', docs, docs], ['carried by the merge of the base', merged, merged], ['the docs head, through the merge', merged, docs]]) {
    for (const extra of [{ cappedHeads: [capped], runs: runs(capped) }, { cappedHeads: [capped] }, { runs: runs(capped) }]) {
      ledger(extra)
      const s = reviewStatus(repo, at, { base: 'main' })
      assert.equal(s.hunted, true, `${why}: ${J(s)}`)
      assert.deepEqual([s.disposition, s.open], ['manual_review', null], `${why} ${J(Object.keys(extra))}: ${J(s)}`)
      assert.ok(s.because.some(b => /cap/.test(b)), `${why}: ${J(s.because)}`)
    }
  }
  // A cap at a head the answer does not cover changes nothing: the hunted head itself, uncapped, is still a pass.
  ledger({ cappedHeads: [docs] })
  assert.equal(reviewStatus(repo, head, { base: 'main' }).disposition, 'pass')
  void git; void base; void tip
}))
