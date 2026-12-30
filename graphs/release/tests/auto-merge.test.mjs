// auto-merge.test.mjs - the auto-merge verb (skills/release-pr/auto-merge.mjs, automerge-switch S2a): under
// autoMerge "all" it fetches what is stale, judges the PR with merge-facts and evaluateAll, and merges it pinned to the
// judged head, once, recording the merge; a branch behind its base is updated; anything else is pending, needs-hunt,
// person or unreadable.
// Run by scripts/test-workflow.mjs. Every fixture is a real temp repo with a fake gh (and fake fetch, but for fetchFor).
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../../hunt/skills/bughunt/git-env.mjs'
import { unknownPrField } from './gh-fields.mjs'
import { autoMerge, fetchFor, main, runRounds } from '../skills/release-pr/auto-merge.mjs'
import * as verb from '../skills/release-pr/auto-merge.mjs'
import { mergeBody } from '../skills/release-pr/merge-record.mjs'
const TRAILER = head => mergeBody(head, 'automerge/v1')

const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const J = JSON.stringify
const URL = 'https://github.com/o/r/pull/7'
const TIP = 'api --hostname github.com repos/o/r/branches/dev --jq .commit.sha'
const MERGE_SHA = 'c'.repeat(40)
const FIRST = 'pr view 7 --json url,baseRefName,headRefOid'
// The final read of the facts (merge-facts.mjs collectFacts): the PR's head and base with its base's tip, in one answer
// (S2a hunt r5 F3). Unless a test gives it, it answers as the PR's view and the base tip read say (S2a hunt r9 F1).
const LAST = 'api --hostname github.com graphql -f query=query LastLook'
const lastOf = ({ url = URL, state = 'OPEN', head, base = 'dev', oid }) => J({ data: { repository: { pullRequest: { url, state, headRefOid: head, baseRefName: base, baseRef: { target: { oid } } } } } })
const UPDATE = 'api --hostname github.com -X PUT repos/o/r/pulls/7/update-branch'
const ALL = J({ version: 1, autoMerge: 'all', productionBranches: [] })

// PR 7 (branch pr into dev) changes `change`; the base holds `policy` and a CLAUDE.md naming merge_method: merge.
// gh answers by the longest matching prefix of its arguments; every call is logged. run(answers, more) runs the verb.
// opened: the gate's record bound to PR 7 when an agent opened it from this clone (S2a hunt r3 F1, F2), on by default.
// bind(repo, more) writes such a record, as the gate's PostToolUse does.
const boundPath = (repo, host = 'github.com', pr = 7) => join(repo, '.git', 'pandastack', 'opened', 'bound', host, 'o', 'r', `${pr}.json`)
function bind(repo, { host, pr = 7, ...more } = {}) {
  const file = boundPath(repo, host, pr)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, J({ v: 2, pr, nodeId: `PR_node${pr}`, url: `https://${host ?? 'github.com'}/o/r/pull/${pr}`, branch: 'pr', head: 'a'.repeat(40), createdAt: 'c', boundAt: 'b',
    clone: realpathSync(join(repo, '.git')), runtime: 'claude', toolUseId: 'toolu_A', ...more }))
}
// The fake gh's answer for a call: the longest key the call's line starts with.
// From the second run of the decision on (the second time it reads the PR), answer b; before it, a.
const inRun2 = calls => calls.filter(c => c.join(' ').startsWith('pr view 7 --json number')).length >= 2
const second = (calls, a, b) => () => (inRun2(calls) ? (typeof b === 'function' ? b() : b) : a)
const keyOf = (all, line) => Object.keys(all).filter(k => line.startsWith(k)).sort((a, b) => b.length - a.length)[0]
function fixture(work, { policy = ALL, change = { 'docs/guide.md': 'g\n' }, opened = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'auto-merge-')))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  const commit = files => {
    for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text) }
    git('add', '-A'); git('commit', '-q', '-m', 'change'); return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '-q', '-b', 'main')
    git('remote', 'add', 'origin', 'https://github.com/o/r.git')
    const base = commit({ 'CLAUDE.md': '# P\n\n## Deploy Configuration\nmerge_method: merge\n', ...(policy === null ? {} : { '.pandastack/merge-policy.json': policy }) })
    git('update-ref', 'refs/remotes/origin/dev', base)
    git('switch', '-qc', 'pr')
    const head = commit(change)
    if (opened) bind(repo)
    const view = more => J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'dev', baseRefOid: base, url: URL, isCrossRepository: false, ...more })
    const replies = {
      [FIRST]: J({ url: URL, id: 'PR_node7', headRefName: 'pr', baseRefName: 'dev', headRefOid: head }),
      'pr view 7 --json number': view(),
      'pr view 7 --json headRefOid': J({ headRefOid: head }),
      'repo view': J({ defaultBranchRef: { name: 'main' } }),
      [TIP]: `${base}\n`,
      'api --hostname github.com graphql': J({ data: { repository: { pullRequest: { isMergeQueueEnabled: false } } } }),
      api: J({ contexts: ['test'], checks: [] }),
      'pr checks': J([{ name: 'test', bucket: 'pass' }]),
      [LAST]: lastOf({ head, oid: base }),
      'pr merge': '',
      [`pr view ${URL} --json baseRefName,headRefOid`]: J({ baseRefName: 'dev', headRefOid: 'f'.repeat(40) }), // read back after an update
      [`pr view ${URL} --json state,url,mergeCommit,mergedAt,headRefOid,baseRefName`]: J({ state: 'MERGED', url: URL, mergeCommit: { oid: MERGE_SHA }, mergedAt: '2026-12-27T00:00:00Z', headRefOid: head, baseRefName: 'dev' }),
    }
    const calls = []
    const ghWith = answers => {
      const all = { ...replies, ...answers }
      // The final read, unless a test gives it: the PR as its view says now, its base tip as the tip read says.
      if (!Object.hasOwn(answers, LAST)) all[LAST] = () => {
        const answer = key => { const a = all[key]; return typeof a === 'function' ? a([]) : a }
        const v = JSON.parse(answer('pr view 7 --json number'))
        return lastOf({ url: v.url, state: v.state, head: v.headRefOid, base: v.baseRefName, oid: answer(TIP).trim() })
      }
      return args => {
        calls.push(args)
        const unknown = unknownPrField(args)
        if (unknown) return { ok: false, status: 1, stdout: '', error: unknown }
        const line = args.join(' '), key = keyOf(all, line)
        const given = key === undefined ? { fail: `unexpected gh ${line}` } : all[key]
        const a = typeof given === 'function' ? given(args) : given // an answer that changes from call to call
        return typeof a === 'string' ? { ok: true, status: 0, stdout: a, error: '' } : a.fail ? { ok: false, status: 1, stdout: '', error: a.fail } : { ok: a.status === 0, status: a.status, stdout: a.out ?? '', error: a.error ?? '' }
      }
    }
    const fetches = []
    const run = (answers = {}, more = {}) => { calls.length = 0; fetches.length = 0; return autoMerge({ repo, pr: 7, gh: ghWith(answers), fetch: (...a) => { fetches.push(a); return true }, ...more }) }
    const merges = () => calls.filter(a => a[0] === 'pr' && a[1] === 'merge')
    const records = () => { const f = join(repo, '.git', 'pandastack', 'policy-merges.jsonl'); return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [] }
    const markerDir = join(repo, '.git', 'pandastack', 'automerge', 'github.com', 'o', 'r', '7') // update markers
    const claimDir = join(repo, '.git', 'pandastack', 'merge-claims', '7') // the one merge claim per head (S2a hunt r4 F7)
    const markers = () => [markerDir, claimDir].flatMap(d => existsSync(d) ? readdirSync(d) : []).sort()
    const last = more => lastOf({ head, oid: base, ...more })
    work({ root, repo, git, commit, base, head, run, calls, replies, fetches, merges, records, markers, markerDir, claimDir, ghWith, view, last, puts: () => calls.filter(a => a.includes('PUT')) })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('row 16: green, mergeable and covered under "all": one merge pinned to the judged head, read back and recorded', () => fixture(({ head, base, run, merges, records, markers, fetches }) => {
  const out = run()
  assert.deepEqual([out.status, out.code, out.mergeSha, out.recorded], ['merged', 0, MERGE_SHA, true], J(out))
  assert.deepEqual(merges(), [['pr', 'merge', URL, '--match-head-commit', head, '--merge', '--body', TRAILER(head)]], 'one fixed call: never --auto or --admin')
  assert.deepEqual(fetches, [], 'nothing was stale')
  const [record, ...more] = records()
  assert.deepEqual(more, [])
  assert.deepEqual({ ...record, checkedAt: 'x', factsSha256: 'x' }, { v: 1, mode: 'all', url: URL, pr: 7, base: 'dev', judgedBase: 'dev', baseOid: base, head, mergeSha: MERGE_SHA, method: 'merge',
    disposition: null, openFindings: [], checkedAt: 'x', mergedAt: '2026-12-27T00:00:00Z', factsSha256: 'x', mergedBy: 'automerge/v1' })
  assert.match(record.factsSha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(markers(), [`${head}.json`])
  // Run again: the marker says this head was merged; GitHub agrees. No second merge, no second record.
  const again = run()
  assert.deepEqual([again.status, again.recorded], ['merged', false]); assert.deepEqual(merges(), []); assert.equal(records().length, 1)
}))

await test('the policy\'s merge method is the one passed to gh', () => fixture(({ head, run, merges, records }) => {
  assert.equal(run().status, 'merged')
  assert.deepEqual(merges(), [['pr', 'merge', URL, '--match-head-commit', head, '--squash', '--body', TRAILER(head)]])
  assert.equal(records()[0].method, 'squash')
}, { policy: J({ version: 1, autoMerge: 'all', productionBranches: [], mergeMethod: 'squash' }) }))

await test('rows 1-3: no policy, autoMerge false or true: a person, nothing merged', () => {
  for (const policy of [null, J({ version: 1, autoMerge: false }), J({ version: 1, autoMerge: true }), J({ version: 1, autoMerge: 'yes' }), '{']) {
    fixture(({ run, merges, markers }) => {
      const out = run()
      assert.deepEqual([out.status, out.code], ['person', 2], `${policy}: ${J(out)}`)
      assert.ok(out.reasons.some(r => r.rule === 'policy'), J(out.reasons))
      assert.deepEqual(merges(), []); assert.deepEqual(markers(), [])
    }, { policy })
  }
})

await test('pending, behind (updated), needs-hunt, a fork and an unreadable fact never merge', () => {
  fixture(({ run, merges }) => {
    const pending = run({ 'pr checks': { status: 8, out: J([{ name: 'test', bucket: 'pending' }]) } })
    assert.deepEqual([pending.status, pending.code], ['pending', 0])
    const noHead = run({ 'pr view 7 --json number': J({ number: 7, state: 'OPEN', url: URL }) })
    assert.deepEqual([noHead.status, noHead.code], ['unreadable', 3], J(noHead))
    const unreadable = run({ [FIRST]: { fail: 'HTTP 401' } })
    assert.deepEqual([unreadable.status, unreadable.code], ['unreadable', 3]); assert.match(unreadable.error, /HTTP 401/)
    assert.deepEqual(merges(), [])
  })
  fixture(({ head, base, run, merges }) => {
    const view = more => J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'dev', baseRefOid: base, url: URL, isCrossRepository: false, ...more })
    const behind = run({ 'pr view 7 --json number': view({ mergeStateStatus: 'BEHIND' }) })
    assert.deepEqual([behind.status, behind.code], ['updated', 0], J(behind))
    const fork = run({ 'pr view 7 --json number': view({ isCrossRepository: true }) })
    assert.deepEqual([fork.status, fork.code], ['person', 2]); assert.ok(fork.reasons.some(r => r.rule === 'repo'))
    const dirty = run({ 'pr view 7 --json number': view({ mergeStateStatus: 'DIRTY' }) })
    assert.equal(dirty.status, 'person')
    assert.deepEqual(merges(), [])
  })
  fixture(({ run, merges }) => {
    const out = run()
    assert.deepEqual([out.status, out.code], ['needs-hunt', 2], J(out)); assert.deepEqual(out.reasons.map(r => r.rule), ['hunt'])
    assert.deepEqual(merges(), [])
  }, { change: { 'src/a.js': 'a\n' } })
})

await test('the base is fetched when origin/<base> is not its tip on GitHub, and the head when the clone lacks it', () => fixture(({ repo, git, base, head, run, fetches }) => {
  const newer = git('commit-tree', `${base}^{tree}`, '-p', base, '-m', 'dev moves on')
  const stale = run({ [TIP]: `${newer}\n` })
  assert.deepEqual(fetches, [[repo, 'dev', 7, false]], 'the base only: the head is here')
  assert.equal(stale.status, 'person', 'the fake fetch moved nothing: the base rule refuses the stale base')
  const gone = 'd'.repeat(40)
  run({ [FIRST]: J({ url: URL, id: 'PR_node7', headRefName: 'pr', baseRefName: 'dev', headRefOid: gone }) })
  assert.deepEqual(fetches, [[repo, 'dev', 7, true]], 'the head is missing: the PR head too')
  for (const bad of ['-x', 'a..b', '', 7, 'dev name']) {
    const out = run({ [FIRST]: J({ url: URL, id: 'PR_node7', headRefName: 'pr', baseRefName: bad, headRefOid: head }) })
    assert.deepEqual([out.status, out.code], ['unreadable', 3], J(bad)); assert.deepEqual(fetches, [], J(bad))
  }
}))

await test('the decision run again: a head, base or state that moved after judging is a person, with no marker and no merge (S2a hunt r9 F1)', () => fixture(({ run, calls, merges, markers, view, commit, git, base }) => {
  const pushed = commit({ 'docs/more.md': 'm\n' }) // a head this clone has: one the PR moved to
  git('update-ref', 'refs/remotes/origin/main', base) // and a base it has fetched: one the PR was retargeted to
  for (const [moved, why] of [[{ headRefOid: pushed }, /changed while it was judged/], [{ baseRefName: 'main' }, /changed while it was judged/], [{ state: 'CLOSED' }, /CLOSED/]]) {
    const out = run({ 'pr view 7 --json number': second(calls, view(), view(moved)) })
    assert.deepEqual([out.status, out.code], ['person', 2], J(moved)); assert.match(out.reasons[0].message, why, J(out.reasons))
  }
  const otherPr = run({ 'pr view 7 --json number': second(calls, view(), view({ url: 'https://github.com/o/r/pull/8' })) })
  assert.deepEqual([otherPr.status, otherPr.code], ['unreadable', 3], 'a url that is not PR 7 is not read')
  const unreadable = run({ [LAST]: second(calls, undefined, { fail: 'HTTP 502' }) })
  assert.deepEqual([unreadable.status, unreadable.code], ['unreadable', 3])
  assert.deepEqual(merges(), []); assert.deepEqual(markers(), [])
}))

await test('after the merge call: a failed merge keeps its marker; unknown keeps it; another base or another merger is not ours', () => fixture(({ repo, head, run, merges, records, markers }) => {
  const back = `pr view ${URL} --json state,url,mergeCommit,mergedAt,headRefOid,baseRefName`
  const open = J({ state: 'OPEN', url: URL, headRefOid: head, baseRefName: 'dev' })
  // S2a hunt r2 F10: gh can fail after GitHub took the request (a timeout), and an OPEN read right after says nothing of
  // it. The marker stays: a later round reads GitHub back, pending for 5 minutes, then a person. Never a second merge.
  const failed = run({ 'pr merge': { fail: 'Post "https://api.github.com/graphql": context deadline exceeded' }, [back]: open })
  assert.deepEqual([failed.status, failed.code], ['not-merged', 3], J(failed)); assert.deepEqual(markers(), [`${head}.json`], 'kept')
  assert.deepEqual([run({ [back]: open }).status, merges()], ['pending', []], 'within 5 minutes: pending, no second merge')
  const later = run({ [back]: open }, { now: () => Date.now() + 6 * 60_000 })
  assert.deepEqual([later.status, merges()], ['person', []], J(later)); assert.match(later.reasons[0].message, /did not merge/)
  rmSync(join(repo, '.git', 'pandastack', 'merge-claims'), { recursive: true })
  const unknown = run({ [back]: { fail: 'HTTP 502' } })
  assert.deepEqual([unknown.status, unknown.code], ['escalate', 3]); assert.deepEqual(markers(), [`${head}.json`]); assert.equal(records().length, 0)
  rmSync(join(repo, '.git', 'pandastack', 'merge-claims'), { recursive: true })
  const elsewhere = run({ [back]: J({ state: 'MERGED', url: URL, mergeCommit: { oid: MERGE_SHA }, mergedAt: 'm', headRefOid: head, baseRefName: 'main' }) })
  assert.deepEqual([elsewhere.status, elsewhere.code], ['escalate', 3]); assert.match(elsewhere.reason, /landed on main, not dev/)
  assert.deepEqual(records().map(r => [r.base, r.judgedBase]), [['main', 'dev']], 'a merge that happened is recorded, with both bases')
  rmSync(join(repo, '.git', 'pandastack', 'merge-claims'), { recursive: true })
  const theirs = run({ 'pr merge': { status: 0, out: '', error: '! Pull request o/r#7 was already merged' } })
  assert.deepEqual([theirs.status, theirs.recorded], ['merged', false], 'gh found it already merged: someone else merged it')
  assert.equal(records().length, 1)
  void merges
}))

await test('a marker for this head: merged is done, a fresh one is pending, an old one is a person naming the file', () => fixture(({ head, run, merges, markers, claimDir }) => {
  const back = `pr view ${URL} --json state,url,mergeCommit,mergedAt,headRefOid,baseRefName`
  run({ [back]: { fail: 'HTTP 502' } })
  assert.deepEqual(markers(), [`${head}.json`])
  const open = J({ state: 'OPEN', url: URL, headRefOid: head, baseRefName: 'dev' })
  const fresh = run({ [back]: open })
  assert.deepEqual([fresh.status, fresh.code], ['pending', 0]); assert.deepEqual(merges(), [])
  const file = join(claimDir, `${head}.json`)
  const old = new Date(Date.now() - 6 * 60_000); utimesSync(file, old, old)
  const elsewhere = run({ [back]: J({ state: 'MERGED', url: URL, mergeCommit: { oid: MERGE_SHA }, headRefOid: 'e'.repeat(40), baseRefName: 'dev' }) })
  assert.deepEqual([elsewhere.status, elsewhere.code], ['escalate', 3], 'merged, but at another head: not this attempt\'s merge')
  const stuck = run({ [back]: open })
  assert.deepEqual([stuck.status, stuck.code], ['person', 2]); assert.ok(stuck.reasons[0].message.includes(file), stuck.reasons[0].message)
  assert.deepEqual(merges(), [])
}))

await test('fetchFor fetches the base, and the PR head when asked, from origin with the repo\'s hooks off', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'auto-merge-fetch-')))
  try {
    const g = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
    const origin = join(root, 'origin.git'), work = join(root, 'work'), clone = join(root, 'clone')
    g(root, 'init', '-q', '--bare', origin); g(root, 'init', '-q', '-b', 'dev', work)
    writeFileSync(join(work, 'a'), 'a\n'); g(work, 'add', 'a'); g(work, 'commit', '-qm', 'a')
    g(work, 'push', '-q', origin, 'dev'); g(root, 'clone', '-q', origin, clone)
    writeFileSync(join(work, 'a'), 'b\n'); g(work, 'commit', '-qam', 'b'); g(work, 'push', '-q', origin, 'dev')
    writeFileSync(join(work, 'p'), 'p\n'); g(work, 'add', 'p'); g(work, 'commit', '-qm', 'p'); g(work, 'push', '-q', origin, 'HEAD:refs/pull/7/head')
    mkdirSync(join(clone, '.git', 'hooks'), { recursive: true }); writeFileSync(join(clone, '.git', 'hooks', 'reference-transaction'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    assert.equal(fetchFor(clone, 'dev', 7, false), true)
    assert.equal(g(clone, 'rev-parse', 'origin/dev'), g(work, 'rev-parse', 'HEAD~1'))
    assert.equal(spawnSync('git', ['cat-file', '-e', `${g(work, 'rev-parse', 'HEAD')}^{commit}`], { cwd: clone }).status !== 0, true, 'the PR head is not here yet')
    assert.equal(fetchFor(clone, 'dev', 7, true), true)
    assert.equal(spawnSync('git', ['cat-file', '-e', `${g(work, 'rev-parse', 'HEAD')}^{commit}`], { cwd: clone }).status, 0, 'the PR head was fetched')
    assert.equal(fetchFor(clone, 'nope', 7, false), false, 'a branch origin does not have')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

await test('the CLI prints one JSON line and exits with the status\'s code; bad usage is exit 1', () => {
  const lines = []
  const io = { out: s => lines.push(s), err: s => lines.push(`ERR ${s}`) }
  for (const argv of [[], ['run'], ['run', '--repo', 'relative', '--pr', '7'], ['run', '--repo', '/x', '--pr', '0'], ['run', '--repo', '/x', '--pr', '7', '--extra'], ['merge', '--repo', '/x', '--pr', '7']]) {
    lines.length = 0
    assert.equal(main(argv, io), 1, J(argv)); assert.match(lines.join(''), /^ERR usage: /, J(argv))
  }
  fixture(({ repo }) => {
    lines.length = 0
    const code = main(['run', '--repo', repo, '--pr', '7'], { ...io, gh: () => ({ ok: false, status: 1, stdout: '', error: 'HTTP 401' }), fetch: () => true })
    assert.equal(code, 3); assert.equal(lines.length, 1)
    assert.deepEqual(Object.keys(JSON.parse(lines[0])).slice(0, 3), ['status', 'pr', 'error'])
  })
})

// ---------- S2b: --wait, updating a branch that is behind, and the sweep

await test('behind: the branch is updated through GitHub, pinned to the judged head; a refused update is a person', () => fixture(({ head, base, run, calls, merges, markerDir }) => {
  const view = J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'BEHIND', headRefOid: head, baseRefName: 'dev', baseRefOid: base, url: URL, isCrossRepository: false })
  const updated = run({ 'pr view 7 --json number': view, [UPDATE]: J({ message: 'Updating pull request branch.' }) })
  assert.deepEqual([updated.status, updated.code], ['updated', 0], J(updated))
  assert.deepEqual(calls.filter(a => a.includes('PUT')), [['api', '--hostname', 'github.com', '-X', 'PUT', 'repos/o/r/pulls/7/update-branch', '-f', `expected_head_sha=${head}`]])
  assert.match(updated.next, /a new head: it merges once a \/bughunt covers it \(carried or new\) and its checks pass/)
  rmSync(join(markerDir, `${head}.update.json`)) // the update above was asked for: its marker holds a retry for 5 minutes
  const refused = run({ 'pr view 7 --json number': view, [UPDATE]: { status: 1, out: '', error: 'HTTP 422: expected head sha didn\'t match current head ref.' } })
  assert.deepEqual([refused.status, refused.code], ['person', 2]); assert.match(refused.reasons[0].message, /422/)
  assert.deepEqual(merges(), [])
}))

await test('--wait: pending or updated rounds repeat every 30 s until a final status or the time is up', () => {
  const rounds = (statuses, waitMs) => {
    const sleeps = []
    let clock = 0, i = 0
    const out = runRounds({ round: () => { const status = statuses[Math.min(i, statuses.length - 1)]; i += 1; return { status, code: status === 'person' ? 2 : 0 } },
      waitMs, sleep: ms => { sleeps.push(ms); clock += ms }, now: () => clock })
    return { status: out.status, sleeps, rounds: i }
  }
  assert.deepEqual(rounds(['pending', 'pending', 'merged'], 300_000), { status: 'merged', sleeps: [30_000, 30_000], rounds: 3 })
  assert.deepEqual(rounds(['updated', 'pending', 'merged'], 300_000), { status: 'merged', sleeps: [30_000, 30_000], rounds: 3 }, 'after an update the new head is judged')
  assert.deepEqual(rounds(['pending'], 45_000), { status: 'pending', sleeps: [30_000, 15_000], rounds: 3 }, 'the last round is at the deadline')
  assert.deepEqual(rounds(['pending'], 0), { status: 'pending', sleeps: [], rounds: 1 }, '--wait 0: one round')
  assert.deepEqual(rounds(['person'], 300_000), { status: 'person', sleeps: [], rounds: 1 }, 'a final status ends it')
  assert.deepEqual(rounds(['needs-hunt'], 300_000).rounds, 1)
})

await test('sweep: one round per open PR, one JSON line each; exit 3 when any round is 3, else 0', () => fixture(({ repo, head }) => {
  const lines = []
  const prs = J([{ number: 7 }, { number: 8 }])
  const view7 = J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'dev', url: URL, isCrossRepository: false })
  const gh = args => {
    const line = args.join(' ')
    if (line === 'pr list --state open --json number --limit 1001') return { ok: true, status: 0, stdout: prs, error: '' }
    if (line.startsWith(FIRST)) return { ok: true, status: 0, stdout: J({ url: URL, id: 'PR_node7', headRefName: 'pr', baseRefName: 'dev', headRefOid: head }), error: '' }
    if (line.startsWith('pr view 7 --json number')) return { ok: true, status: 0, stdout: view7, error: '' }
    return { ok: false, status: 1, stdout: '', error: `no answer for ${line}` }
  }
  const code = main(['sweep', '--repo', repo], { out: s => lines.push(s), err: s => lines.push(`ERR ${s}`), gh, fetch: () => true })
  const results = lines.map(l => JSON.parse(l))
  assert.deepEqual(results.map(r => [r.pr, r.status]), [[7, 'unreadable'], [8, 'unreadable']])
  assert.equal(code, 3)
  lines.length = 0
  const none = main(['sweep', '--repo', repo], { out: s => lines.push(s), err: s => lines.push(`ERR ${s}`), gh: () => ({ ok: true, status: 0, stdout: '[]', error: '' }), fetch: () => true })
  assert.deepEqual([none, lines], [0, []], 'no open PR: nothing to do')
  lines.length = 0
  const broken = main(['sweep', '--repo', repo], { out: s => lines.push(s), err: s => lines.push(`ERR ${s}`), gh: () => ({ ok: false, status: 1, stdout: '', error: 'HTTP 401' }), fetch: () => true })
  assert.equal(broken, 3); assert.match(lines.join(''), /"status":"unreadable".*HTTP 401/)
}))

await test('sweep: a round a person must take is not a sweep failure (exit 0); a malformed list runs no round (exit 3)', () => fixture(({ repo, ghWith, view, calls }) => {
  const lines = []
  const io = gh => ({ out: s => lines.push(s), err: s => lines.push(`ERR ${s}`), gh, fetch: () => true })
  const LIST = 'pr list --state open --json number --limit 1001'
  assert.equal(main(['sweep', '--repo', repo], io(ghWith({ [LIST]: J([{ number: 7 }]), 'pr view 7 --json number': view({ isCrossRepository: true }) }))), 0)
  assert.deepEqual(lines.map(l => JSON.parse(l).status), ['person'])
  for (const bad of [J([{ number: '7' }]), J([{}]), J([{ number: 0 }]), J([{ number: 1.5 }]), J({ number: 7 }), J([null])]) {
    lines.length = 0; calls.length = 0
    assert.equal(main(['sweep', '--repo', repo], io(ghWith({ [LIST]: bad }))), 3, bad)
    assert.deepEqual(lines.map(l => JSON.parse(l).status), ['unreadable'], bad)
    assert.deepEqual(calls.map(a => a.slice(0, 2).join(' ')), ['pr list'], `${bad}: no round`)
  }
  // S2a hunt r2 F4: gh lists at most --limit PRs. More open PRs than the sweep reads is said, never a silent partial sweep.
  lines.length = 0; calls.length = 0
  const many = J(Array.from({ length: 1001 }, (_, i) => ({ number: i + 1 })))
  assert.equal(main(['sweep', '--repo', repo], io(ghWith({ [LIST]: many }))), 3)
  assert.deepEqual(lines.map(l => JSON.parse(l).status), ['unreadable']); assert.match(JSON.parse(lines[0]).error, /more than 1000 open pull requests/)
  assert.deepEqual(calls.map(a => a.join(' ')), [LIST], 'no round: the list is not all of them')
}))

await test('the CLI takes --wait 0 to 120 minutes on run, and sweep takes --repo alone', () => {
  const lines = []
  const io = { out: s => lines.push(s), err: s => lines.push(`ERR ${s}`) }
  for (const argv of [['run', '--repo', '/x', '--pr', '7', '--wait', '121'], ['run', '--repo', '/x', '--pr', '7', '--wait', '-1'], ['run', '--repo', '/x', '--pr', '7', '--wait', '1.5'],
    ['run', '--repo', '/x', '--pr', '7', '--wait', ''], ['sweep'], ['sweep', '--repo', 'relative'], ['sweep', '--repo', '/x', '--pr', '7'], ['sweep', '--repo', '/x', '--wait', '1']]) {
    lines.length = 0
    assert.equal(main(argv, io), 1, J(argv)); assert.match(lines.join(''), /^ERR usage: /, J(argv))
  }
})

// ---------- One key for the PR acted on (S2a hunt r1 F1, F3, F4, F6): its url, number, head and base, from the first read

const BACK = `pr view ${URL} --json state,url,mergeCommit,mergedAt,headRefOid,baseRefName`

await test('F1: the facts and the last look must show the base of the first read: a verdict for another base never merges', () => fixture(({ run, merges, markers, view, puts, last }) => {
  // The first read sees main; the PR view sees dev (eligible); the final read of the facts sees main again: a PR
  // retargeted while its facts were read is another PR, never judged on one base and merged into the other.
  const swap = run({ [FIRST]: J({ url: URL, id: 'PR_node7', headRefName: 'pr', baseRefName: 'main', headRefOid: JSON.parse(view()).headRefOid }), [LAST]: last({ base: 'main' }) })
  assert.deepEqual([swap.status, swap.code], ['person', 2], J(swap)); assert.match(swap.reasons[0].message, /changed while it was judged/)
  const behind = run({ [FIRST]: J({ url: URL, id: 'PR_node7', headRefName: 'pr', baseRefName: 'main', headRefOid: JSON.parse(view()).headRefOid }), 'pr view 7 --json number': view({ mergeStateStatus: 'BEHIND' }) })
  assert.equal(behind.status, 'person', 'nor is the branch updated')
  const otherUrl = run({ [FIRST]: J({ url: 'https://github.com/o/r/pull/8', id: 'PR_node7', headRefName: 'pr', baseRefName: 'dev', headRefOid: JSON.parse(view()).headRefOid }) })
  assert.deepEqual([otherUrl.status, otherUrl.code], ['unreadable', 3], 'a url that is not PR 7')
  for (const url of [undefined, 'http://github.com/o/r/pull/7', 'https://github.com/o/r/pull/7/files', 'https://github.com/../r/pull/7', 'https://github.com/o/r/pull/07']) {
    assert.equal(run({ [FIRST]: J({ url, id: 'PR_node7', headRefName: 'pr', baseRefName: 'dev', headRefOid: JSON.parse(view()).headRefOid }) }).status, 'unreadable', String(url))
  }
  assert.deepEqual(merges(), []); assert.deepEqual(puts(), []); assert.deepEqual(markers(), [])
}))

await test('F3: a rerun reads the base the marker judged: landed on another base stays an escalate, a retargeted PR is a person', () => {
  fixture(({ head, run, markers }) => {
  const elsewhere = J({ state: 'MERGED', url: URL, mergeCommit: { oid: MERGE_SHA }, mergedAt: 'm', headRefOid: head, baseRefName: 'main' })
  assert.equal(run({ [BACK]: elsewhere }).status, 'escalate')
  assert.deepEqual(markers(), [`${head}.json`])
  const again = run({ [BACK]: elsewhere })
  assert.deepEqual([again.status, again.code], ['escalate', 3], J(again)); assert.match(again.reason, /landed on main, not dev/)
  })
  fixture(({ head, run, merges }) => {
  assert.equal(run({ [BACK]: { fail: 'HTTP 502' } }).status, 'escalate')
  const moved = run({ [FIRST]: J({ url: URL, id: 'PR_node7', headRefName: 'pr', baseRefName: 'main', headRefOid: head }), [BACK]: J({ state: 'OPEN', url: URL, headRefOid: head, baseRefName: 'main' }) })
  assert.deepEqual([moved.status, moved.code], ['person', 2], J(moved)); assert.match(moved.reasons[0].message, /judged against dev.*now targets main/)
  assert.deepEqual(merges(), [])
  })
})

await test('F6: a merge claim of this PR and head holding another PR\'s url is never read as this PR\'s', () => fixture(({ head, run, claimDir, calls }) => {
  const OTHER = 'https://github.com/o/s/pull/7'
  mkdirSync(claimDir, { recursive: true }); writeFileSync(join(claimDir, `${head}.json`), J({ url: OTHER, pr: 7, head, base: 'dev', by: 'auto-merge' }))
  const foreign = run()
  assert.deepEqual([foreign.status, foreign.code], ['escalate', 3], J(foreign)); assert.match(foreign.reason, /holds another pull request/)
  assert.ok(!calls.some(a => a.includes(OTHER)))
}))

await test('F4: a marker that cannot be written is unreadable, naming it, and nothing is merged', () => fixture(({ run, merges, claimDir }) => {
  mkdirSync(join(claimDir, '..'), { recursive: true }); writeFileSync(claimDir, 'a file where the directory goes')
  const out = run()
  assert.deepEqual([out.status, out.code], ['unreadable', 3], J(out)); assert.ok(out.error.includes(claimDir), out.error)
  assert.deepEqual(merges(), [])
}))

await test('an update is asked once per head: a branch GitHub has not updated yet is pending, then asked again after 5 minutes', () => fixture(({ head, run, puts, markers, markerDir, last }) => {
  const V = more => J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'BEHIND', headRefOid: head, baseRefName: 'dev', url: URL, isCrossRepository: false, ...more })
  assert.equal(run({ 'pr view 7 --json number': V() }).status, 'updated')
  assert.deepEqual(markers(), [`${head}.update.json`]); assert.equal(puts().length, 1)
  const waiting = run({ 'pr view 7 --json number': V() })
  assert.deepEqual([waiting.status, waiting.code, puts().length], ['pending', 0, 0], J(waiting))
  const old = new Date(Date.now() - 6 * 60_000); utimesSync(join(markerDir, `${head}.update.json`), old, old)
  assert.deepEqual([run({ 'pr view 7 --json number': V() }).status, puts().length], ['updated', 1])
  rmSync(join(markerDir, `${head}.update.json`))
  const refused = run({ 'pr view 7 --json number': V(), [UPDATE]: { fail: 'HTTP 422: expected head sha didn\'t match current head ref' } })
  assert.equal(refused.status, 'person'); assert.deepEqual(markers(), [], 'a refused update leaves no marker')
  const moved = run({ 'pr view 7 --json number': V(), [LAST]: last({ head: 'e'.repeat(40) }) })
  assert.deepEqual([moved.status, puts().length], ['person', 0], 'the last look comes before the update too')
}))

await test('no update unless every other rule passed: policy off or true, a fork, a draft, a production base, .github/, no hunt', () => {
  const cases = [
    [{ policy: J({ version: 1, autoMerge: false }) }, {}], [{ policy: J({ version: 1, autoMerge: true }) }, {}], [{ policy: null }, {}],
    [{}, { isCrossRepository: true }], [{}, { isDraft: true }], [{ policy: J({ version: 1, autoMerge: 'all', productionBranches: ['dev'] }) }, {}],
    [{ change: { '.github/workflows/ci.yml': 'x\n' } }, {}], [{ change: { 'src/a.js': 'a\n' } }, {}],
  ]
  for (const [opts, more] of cases) {
    fixture(({ run, puts, merges, view }) => {
      const out = run({ 'pr view 7 --json number': view({ mergeStateStatus: 'BEHIND', ...more }) })
      assert.ok(['person', 'needs-hunt'].includes(out.status), `${J(opts)} ${J(more)}: ${J(out)}`)
      assert.deepEqual(puts(), [], `${J(opts)} ${J(more)}: no update`); assert.deepEqual(merges(), [])
    }, opts)
  }
})

await test('--wait across an update: behind, then the new head with checks pending, then merged', () => fixture(({ commit, head, run, merges, last }) => {
  const after = commit({ 'docs/more.md': 'm\n' })
  const at = (h, more) => ({ [FIRST]: J({ url: URL, id: 'PR_node7', headRefName: 'pr', baseRefName: 'dev', headRefOid: h }), 'pr view 7 --json headRefOid': J({ headRefOid: h }),
    [BACK]: J({ state: 'MERGED', url: URL, mergeCommit: { oid: MERGE_SHA }, mergedAt: 'm', headRefOid: h, baseRefName: 'dev' }), ...more })
  const V = (h, more) => J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: h, baseRefName: 'dev', url: URL, isCrossRepository: false, ...more })
  const script = [
    at(head, { 'pr view 7 --json number': V(head, { mergeStateStatus: 'BEHIND' }) }),
    at(after, { 'pr view 7 --json number': V(after, { mergeStateStatus: 'UNKNOWN' }), 'pr checks': { status: 1, out: '', error: "no checks reported on the 'pr' branch" } }),
    at(after, { 'pr view 7 --json number': V(after, { mergeStateStatus: 'BLOCKED' }), 'pr checks': { status: 8, out: J([{ name: 'test', bucket: 'pending' }]) } }),
    at(after, { 'pr view 7 --json number': V(after) }),
  ]
  const seen = []
  let i = 0
  const out = runRounds({ round: () => { const r = run(script[Math.min(i, script.length - 1)]); i += 1; seen.push(r.status); return r }, waitMs: 10 * 60_000, sleep: () => {}, now: () => i * 30_000 })
  assert.deepEqual(seen, ['updated', 'pending', 'pending', 'merged'])
  assert.equal(out.head, after); assert.equal(merges().length, 1)
}))

await test('gh pr merge exits 0 but the PR reads back open at the head: an escalate naming a possible merge queue, the marker kept', () => fixture(({ head, run, markers }) => {
  const out = run({ [BACK]: J({ state: 'OPEN', url: URL, headRefOid: head, baseRefName: 'dev' }) })
  assert.deepEqual([out.status, out.code], ['escalate', 3], J(out)); assert.match(out.reason, /still open: GitHub may have queued it/)
  assert.deepEqual(markers(), [`${head}.json`])
}))

await test('the head GitHub reports after the facts were read must be the key\'s head; an update marker for another base is a person', () => fixture(({ head, run, merges, puts, markerDir, view, last }) => {
  const after = run({ [LAST]: last({ head: 'e'.repeat(40) }) })
  assert.deepEqual([after.status, after.code], ['person', 2], J(after)); assert.deepEqual(merges(), [])
  mkdirSync(markerDir, { recursive: true }); writeFileSync(join(markerDir, `${head}.update.json`), J({ url: URL, pr: 7, head, base: 'main' }))
  const held = run({ 'pr view 7 --json number': view({ mergeStateStatus: 'BEHIND' }) })
  assert.deepEqual([held.status, held.code], ['person', 2], J(held)); assert.ok(held.reasons[0].message.includes(join(markerDir, `${head}.update.json`)))
  assert.deepEqual(puts(), [])
}))

await test('F4: a marker directory that refuses the file (not an existing claim) is unreadable, never pending', () => fixture(({ run, merges, claimDir }) => {
  // S2a hunt r2 F5: a file where a directory must be refuses the marker for root too (root ignores 0500).
  mkdirSync(join(claimDir, '..', '..'), { recursive: true })
  writeFileSync(join(claimDir, '..'), 'not a directory\n', { flag: 'wx' }) // .../merge-claims is a file, so .../merge-claims/7 cannot be made
  const notDir = run()
  assert.deepEqual([notDir.status, notDir.code], ['unreadable', 3], J(notDir)); assert.match(notDir.error, /cannot write the marker .*ENOTDIR/)
  assert.deepEqual(merges(), [])
}))

await test('F4: a marker directory without write permission is unreadable (skipped as root, which writes anyway)', () => fixture(({ run, merges, claimDir }) => {
  if (process.getuid?.() === 0) { console.log('  skip: running as root, which writes past 0500 (S2a hunt r2 F5)'); return }
  mkdirSync(claimDir, { recursive: true }); chmodSync(claimDir, 0o500)
  try {
    const out = run()
    assert.deepEqual([out.status, out.code], ['unreadable', 3], J(out)); assert.match(out.error, /cannot write the marker .*EACCES/)
    assert.deepEqual(merges(), [])
  } finally { chmodSync(claimDir, 0o700) }
}))

await test('F2: run through an installed (symlinked) skill directory, the CLI still runs: bad usage is exit 1 with the usage line', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'auto-merge-link-')))
  try {
    const skill = fileURLToPath(new globalThis.URL('../skills/release-pr', import.meta.url))
    symlinkSync(skill, join(root, 'release-pr'))
    for (const entry of [join(skill, 'auto-merge.mjs'), join(root, 'release-pr', 'auto-merge.mjs')]) {
      const r = spawnSync(process.execPath, [entry, 'bogus'], { encoding: 'utf8', env: ENV })
      assert.deepEqual([r.status, r.stdout], [1, ''], `${entry}: ${r.stderr}`); assert.match(r.stderr, /^usage: auto-merge\.mjs run /, entry)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

await test('F10: a base behind a merge queue is a person, and nothing is handed to GitHub', () => fixture(({ run, merges, puts, calls, view }) => {
  const queued = { 'api --hostname github.com graphql': J({ data: { repository: { pullRequest: { isMergeQueueEnabled: true } } } }) }
  const out = run(queued)
  assert.deepEqual([out.status, out.code], ['person', 2], J(out)); assert.match(out.reasons.map(r => r.message).join(' '), /merge queue/)
  assert.ok(calls.some(a => a[0] === 'api' && a[1] === '--hostname' && a[2] === 'github.com' && a[3] === 'graphql' && a.includes('number=7') && a.includes('owner=o') && a.includes('name=r')), 'read for this PR')
  assert.equal(run({ ...queued, 'pr view 7 --json number': view({ mergeStateStatus: 'BEHIND' }) }).status, 'person')
  assert.deepEqual(merges(), []); assert.deepEqual(puts(), [])
}))

await test('F2: every gh api call goes to the PR\'s own host and repository, a port included, never gh\'s default host', () => fixture(({ repo, git, head, base, run, calls, merges, records }) => {
  const GHE = 'https://ghe.example.com:8443/o/r/pull/7', H = 'api --hostname ghe.example.com:8443'
  git('remote', 'set-url', 'origin', 'https://ghe.example.com:8443/o/r.git')
  bind(repo, { host: 'ghe.example.com:8443' })
  const out = run({
    [FIRST]: J({ url: GHE, id: 'PR_node7', headRefName: 'pr', baseRefName: 'dev', headRefOid: head }),
    'pr view 7 --json number': J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'dev', url: GHE, isCrossRepository: false }),
    api: { fail: 'gh api without the PR\'s host' },
    [`${H} repos/o/r/branches/dev --jq .commit.sha`]: `${base}\n`,
    [`${H} repos/o/r/branches/dev/protection/required_status_checks`]: J({ contexts: ['test'], checks: [] }),
    [`${H} graphql`]: J({ data: { repository: { pullRequest: { isMergeQueueEnabled: false } } } }),
    [`${H} graphql -f query=query LastLook`]: lastOf({ url: GHE, head, oid: base }),
    [`pr view ${GHE} --json state,url,mergeCommit,mergedAt,headRefOid,baseRefName`]: J({ state: 'MERGED', url: GHE, mergeCommit: { oid: MERGE_SHA }, mergedAt: 'm', headRefOid: head, baseRefName: 'dev' }),
  })
  assert.deepEqual([out.status, out.code], ['merged', 0], J(out))
  const apis = calls.filter(a => a[0] === 'api')
  assert.ok(apis.length >= 3 && apis.every(a => a[1] === '--hostname' && a[2] === 'ghe.example.com:8443'), J(apis))
  assert.ok(apis.filter(a => a[3] === 'graphql').every(a => a.includes('owner=o') && a.includes('name=r')), 'the queue read names the PR\'s repository')
  assert.deepEqual(merges().map(a => a[2]), [GHE]); assert.equal(records()[0].url, GHE)
}))

await test('S2a hunt r2 F1, r5 F3: a base that moves between the judgment and the merge is judged again, never merged on the old policy', () => fixture(({ run, calls, merges, markers, records, last }) => {
  // The first decision sees the base; the second, run again before the merge, sees dev at a newer commit.
  const out = run({ [LAST]: second(calls, last({}), last({ oid: 'e'.repeat(40) })) })
  assert.deepEqual([out.status, out.code], ['pending', 0], J(out)); assert.match(out.next, /base .* moved/)
  assert.deepEqual([merges(), markers(), records()], [[], [], []])
  for (const unread of [{ fail: 'HTTP 502' }, last({ oid: 'not a sha' }), J({ data: { repository: { pullRequest: null } } })]) {
    const r = run({ [LAST]: second(calls, last({}), unread) })
    assert.deepEqual([r.status, merges(), markers()], ['unreadable', [], []], J(r))
  }
}))

await test('S2a hunt r2 F11: the record\'s checkedAt is when the policy judged, before the merge was asked for', () => fixture(({ run, records }) => {
  let clock = Date.parse('2026-12-27T00:00:00Z'), askedAt = null
  const out = run({ 'pr merge': () => { askedAt = clock; return '' } }, { now: () => (clock += 1000) })
  assert.equal(out.status, 'merged', J(out))
  const checkedAt = Date.parse(records()[0].checkedAt)
  assert.ok(Number.isFinite(checkedAt) && checkedAt < askedAt, `checkedAt ${records()[0].checkedAt} is before the merge call at ${new Date(askedAt).toISOString()}`)
}))

await test('S2a hunt r2 F6: an expired update marker is renewed by one process only; a renewal from an old reading is busy', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'auto-merge-renew-')))
  try {
    const file = join(dir, 'h.update.json'), key = { url: URL, pr: 7, head: 'a'.repeat(40), base: 'dev' }
    writeFileSync(file, J({ ...key, at: 'old' }) + '\n')
    const old = Date.now() - 10 * 60_000
    utimesSync(file, old / 1000, old / 1000)
    const seenByB = verb.readMarker(file), seenByA = verb.readMarker(file) // both see the expired marker
    assert.equal(verb.renewMarker(file, seenByA, { ...key, at: 'A' }), 'claimed', 'A renews it')
    assert.equal(verb.renewMarker(file, seenByB, { ...key, at: 'B' }), 'busy', 'B read it before A renewed: never a second claim')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).at, 'A')
    mkdirSync(`${file}.renew`) // another process is inside its renewal
    assert.equal(verb.renewMarker(file, verb.readMarker(file), { ...key, at: 'C' }), 'busy')
    utimesSync(`${file}.renew`, old / 1000, old / 1000) // a renewal that stopped inside the lock
    assert.match(verb.renewMarker(file, verb.readMarker(file), { ...key, at: 'D' }), /left by a stopped run/)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).at, 'A')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await test('S2a hunt r3 F1, F2, F6: "all" merges only a PR whose record is bound to its number and node id; the verb says why not', () => fixture(({ repo, git, head, run, merges, markers, puts, view }) => {
  const person = (why, answers = {}, message = /./) => {
    const out = run(answers)
    assert.deepEqual([out.status, out.code], ['person', 2], `${why}: ${J(out)}`)
    const said = out.reasons.filter(r => r.rule === 'opened').map(r => r.message).join(' ')
    assert.match(said, message, `${why}: ${J(out.reasons)}`)
    assert.deepEqual([merges(), puts(), markers()], [[], [], []], why)
  }
  const notes = join(repo, '.git', 'pandastack', 'opened', 'notes')
  const note = (id, more) => { mkdirSync(notes, { recursive: true }); writeFileSync(join(notes, `${id}.json`), J({ v: 2, toolUseId: id, repoId: 'github.com/o/r', branch: 'pr', ...more })) }
  person('no record at all', {}, /noted no `gh pr create` of pr here/)
  person('no record, and behind: never an update either', { 'pr view 7 --json number': view({ mergeStateStatus: 'BEHIND' }) })
  // F1: an agent's earlier PR 5 from this branch was squash-merged; a person opened PR 7 from the same branch. The old
  // per-branch record (r2) and PR 5's binding both say nothing of PR 7.
  const v1 = join(repo, '.git', 'pandastack', 'opened', 'github.com', 'o', 'r', 'pr.json')
  mkdirSync(dirname(v1), { recursive: true }); writeFileSync(v1, J({ v: 1, branch: 'pr', heads: [head], at: 'a', clone: realpathSync(join(repo, '.git')), runtime: 'claude' }))
  bind(repo, { pr: 5 })
  person('F1: a squash-merged agent PR on the branch, a person\'s PR now', {}, /no record that an agent opened PR 7/)
  // F2: an agent's create failed (a person's PR already existed); its note is dead and binds nothing.
  note('toolu_F', { state: 'dead', why: 'the create failed (PostToolUseFailure)', at: '2026-12-27T08:00:00Z' })
  person('F2: a failed create', {}, /the create failed/)
  note('toolu_G', { state: 'intent', at: '2026-12-27T08:01:00Z' })
  person('an intent never bound', {}, /PostToolUse hook did not run/)
  for (const [why, more] of [['bound to another node id (a deleted and renumbered PR)', { nodeId: 'PR_other' }], ['bound for another branch', { branch: 'main' }],
    ['another clone', { clone: '/elsewhere/.git' }], ['a runtime the gate cannot name', { runtime: 'unknown' }], ['not a v2 record', { v: 1 }], ['another number inside', { pr: 8 }]]) {
    bind(repo, more); person(why)
  }
  writeFileSync(boundPath(repo), '{'); person('unreadable', {}, /cannot be read/)
  bind(repo)
  for (const name of [undefined, '', 7]) {
    rmSync(join(repo, '.git', 'pandastack', 'automerge'), { recursive: true, force: true })
    person(`headRefName ${name}`, { [FIRST]: J({ url: URL, id: 'PR_node7', headRefName: name, baseRefName: 'dev', headRefOid: head }) })
  }
  person('no node id', { [FIRST]: J({ url: URL, headRefName: 'pr', baseRefName: 'dev', headRefOid: head }) })
  // F6: a branch named _docs is a valid head branch; its bound record counts.
  git('branch', '_docs')
  bind(repo, { branch: '_docs' })
  assert.equal(run({ [FIRST]: J({ url: URL, id: 'PR_node7', headRefName: '_docs', baseRefName: 'dev', headRefOid: head }) }).status, 'merged', '_docs')
}, { opened: false }))

await test('S2a hunt r3 F3: an unresolved /release-pr merge attempt of this PR, in any worktree of the clone, is a person: never a second merge request', () => fixture(({ repo, run, merges, puts, markers }) => {
  const attempt = gitDir => { const d = join(gitDir, 'harness-release', '7'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'merge-attempt.json'), J({ pr: 7, by: 'policy' })); return d }
  for (const gitDir of [join(repo, '.git'), join(repo, '.git', 'worktrees', 'w')]) {
    const d = attempt(gitDir)
    const out = run()
    assert.deepEqual([out.status, out.code], ['person', 2], J(out))
    const said = out.reasons.map(r => r.message).join(' ')
    assert.ok(said.includes(d) && /unresolved/.test(said), said)
    assert.deepEqual([merges(), puts(), markers()], [[], [], []])
    rmSync(d, { recursive: true })
  }
  const other = join(repo, '.git', 'harness-release', '8'); mkdirSync(other, { recursive: true }); writeFileSync(join(other, 'merge-attempt.json'), '{}')
  assert.equal(run().status, 'merged', 'another PR\'s attempt says nothing of PR 7')
}))

await test('S2a hunt r3 F7: an update whose outcome is unknown keeps its marker (pending); only GitHub\'s 4xx answer is a refusal that clears it', () => fixture(({ head, run, puts, markers, markerDir, view }) => {
  const behind = { 'pr view 7 --json number': view({ mergeStateStatus: 'BEHIND' }) }
  for (const error of ['timeout awaiting response headers', 'gh: Server Error (HTTP 502)', 'connection reset by peer', '']) {
    const out = run({ ...behind, [UPDATE]: { status: 1, out: '', error } })
    assert.deepEqual([out.status, out.code], ['pending', 0], `${error}: ${J(out)}`)
    assert.match(out.next, /may still be updating/)
    assert.deepEqual(markers(), [`${head}.update.json`], 'kept: no second update for 5 minutes')
    assert.deepEqual([run(behind).status, puts().length], ['pending', 0], 'the next round asks nothing')
    rmSync(join(markerDir, `${head}.update.json`), { force: true })
  }
  const refused = run({ ...behind, [UPDATE]: { status: 1, out: '', error: 'gh: Validation Failed (HTTP 422)' } })
  assert.equal(refused.status, 'person'); assert.deepEqual(markers(), [], 'a refusal clears it')
}))

await test('S2a hunt r3 F9: the PR is the last thing read before a write, and an update that landed on another base is a person', () => fixture(({ run, calls, view, markerDir, claimDir }) => {
  const order = () => calls.map(a => a.join(' ')).map(l => l.startsWith(LAST) ? 'look' : l.startsWith('pr checks') ? 'checks' : l.includes('PUT') ? 'put' : l.startsWith('pr merge') ? 'merge' : null).filter(Boolean)
  assert.equal(run().status, 'merged')
  assert.deepEqual(order().slice(-3), ['checks', 'look', 'merge'], 'the checks, then the PR with its base tip, then the merge')
  rmSync(claimDir, { recursive: true })
  const behind = { 'pr view 7 --json number': view({ mergeStateStatus: 'BEHIND' }) }
  assert.equal(run(behind).status, 'updated')
  assert.deepEqual(order().slice(-3), ['checks', 'look', 'put'])
  for (const marker of readdirSync(markerDir)) rmSync(join(markerDir, marker))
  const moved = run({ ...behind, [`pr view ${URL} --json baseRefName,headRefOid`]: J({ baseRefName: 'main', headRefOid: 'f'.repeat(40) }) })
  assert.deepEqual([moved.status, moved.code], ['person', 2], J(moved))
  assert.match(moved.reasons[0].message, /now targets main/)
}))

await test('S2a hunt r4 F9: a required check that changed after the facts were read is pending, never merged; another check changing merges', () => fixture(({ run, merges, markers }) => {
  const checksBecome = rows => { let n = 0; return () => (++n === 1 ? J([{ name: 'test', bucket: 'pass' }]) : rows) }
  // Pending now: judged again next round. Failed now: the decision run again says a person (S2a hunt r9 F1).
  for (const [rows, status, why] of [
    [J([{ name: 'test', bucket: 'pending' }]), 'pending', 'the required check is pending now'],
    [J([{ name: 'test', bucket: 'fail' }]), 'person', 'the required check failed now'],
    [J([{ name: 'test', bucket: 'pass' }, { name: 'test', bucket: 'fail' }]), 'person', 'a second run of the required check failed'],
  ]) {
    const r = run({ 'pr checks': checksBecome(rows) })
    assert.deepEqual([r.status, merges(), markers()], [status, [], []], `${why}: ${J(r)}`)
    assert.match(status === 'pending' ? r.next : r.reasons[0].message, status === 'pending' ? /the decision changed while it was made/ : /required check test failed/)
  }
  const unread = run({ 'pr checks': checksBecome({ fail: 'HTTP 502' }) })
  assert.deepEqual([unread.status, unread.code, merges()], ['unreadable', 3, []], J(unread))
  const other = run({ 'pr checks': checksBecome(J([{ name: 'test', bucket: 'pass' }, { name: 'lint', bucket: 'pending' }])) })
  assert.deepEqual([other.status, merges().length], ['merged', 1], J(other))
}))

await test('S2a hunt r4 F7: a merge claim of this head by /release-pr (land or policy-merge) is a person naming the file; nothing is merged', () => fixture(({ head, run, merges, records, claimDir }) => {
  const file = join(claimDir, `${head}.json`)
  for (const record of [{ pr: 7, head, base: 'dev', at: new Date().toISOString(), by: 'land' },
    { url: URL, pr: 7, head, base: 'dev', at: new Date().toISOString(), method: 'merge', by: 'policy-merge' }]) {
    mkdirSync(claimDir, { recursive: true }); writeFileSync(file, J(record))
    const r = run()
    assert.deepEqual([r.status, r.code, merges(), records()], ['person', 2, [], []], J(r))
    assert.ok(r.reasons[0].message.includes(file) && r.reasons[0].message.includes(record.by), r.reasons[0].message)
    rmSync(file)
  }
  assert.equal(run().status, 'merged')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).by, 'auto-merge', 'its own claim names it')
}))

await test('S2a hunt r5 F3: a push to the base during the last checks read is seen by the last look, which reads the PR and its base tip at once', () => fixture(({ run, merges, markers, records, last }) => {
  let checks = 0
  const pushedDuringChecks = () => (checks >= 2 ? last({ oid: 'e'.repeat(40) }) : last({}))
  const out = run({ 'pr checks': () => { checks += 1; return J([{ name: 'test', bucket: 'pass' }]) }, [LAST]: pushedDuringChecks })
  assert.equal(checks, 2, 'the checks are read again after judging')
  assert.deepEqual([out.status, out.code, merges(), markers(), records()], ['pending', 0, [], [], []], J(out))
}))

await test('S2a hunt r7 F1: an accepted update is "updated" only when the read-back shows another head; the judged head or none is pending', () => fixture(({ head, run, merges, puts, markers, markerDir, view }) => {
  const READ = `pr view ${URL} --json baseRefName,headRefOid`, behind = { 'pr view 7 --json number': view({ mergeStateStatus: 'BEHIND' }) }
  for (const [why, back] of [['the judged head', { baseRefName: 'dev', headRefOid: head }], ['no head', { baseRefName: 'dev' }], ['not a commit', { baseRefName: 'dev', headRefOid: 'soon' }]]) {
    rmSync(markerDir, { recursive: true, force: true })
    const out = run({ ...behind, [READ]: J(back) })
    assert.deepEqual([out.status, out.code], ['pending', 0], `${why}: ${J(out)}`)
    assert.doesNotMatch(J(out), /new head/, `${why}: no new head is announced`)
    assert.equal(puts().length, 1, `${why}: the update was asked for`)
    assert.equal(markers().filter(m => /update/.test(m)).length, 1, `${why}: its marker stays, so no second update is asked for 5 minutes`)
    assert.equal(run({ ...behind, [READ]: J(back) }).status, 'pending', `${why}: the next round waits`)
    assert.equal(puts().length, 0, `${why}: no second update (puts() is the last run's)`)
  }
  rmSync(markerDir, { recursive: true, force: true })
  assert.equal(run({ ...behind, [READ]: J({ baseRefName: 'dev', headRefOid: 'f'.repeat(40) }) }).status, 'updated', 'another head: updated')
  assert.deepEqual(merges(), [])
}))

await test('S2a hunt r8 F1, r9 F1: a merge queue or a draft switched on after the judgment is seen by the decision run again: a person, no claim, no merge', () => fixture(({ run, calls, view, merges, markers, records }) => {
  const queue = on => J({ data: { repository: { pullRequest: { isMergeQueueEnabled: on } } } })
  for (const [answers, why] of [[{ 'api --hostname github.com graphql': second(calls, queue(false), queue(true)) }, 'a queue'], [{ 'pr view 7 --json number': second(calls, view(), view({ isDraft: true })) }, 'a draft']]) {
    const out = run(answers)
    assert.deepEqual([out.status, out.code, merges(), markers(), records()], ['person', 2, [], [], []], `${why}: ${J(out)}`)
  }
  // The next round reads the queue from the start: a queued base belongs to a person.
  const queued = run({ 'api --hostname github.com graphql': J({ data: { repository: { pullRequest: { isMergeQueueEnabled: true } } } }) })
  assert.deepEqual([queued.status, merges()], ['person', []], J(queued))
}))


await test('S2a hunt r9 F1: the default branch becomes the base between the judgment and the merge: the decision, run again, sees it: a person, no merge', () => fixture(({ run, calls, merges, markers, records }) => {
  const out = run({ 'repo view': second(calls, J({ defaultBranchRef: { name: 'main' } }), J({ defaultBranchRef: { name: 'dev' } })) })
  assert.deepEqual([out.status, merges(), markers(), records()], ['person', [], [], []], J(out))
  assert.ok(out.reasons.some(r => r.rule === 'base' && /dev/.test(r.message)), J(out.reasons))
  const next = run({ 'repo view': J({ defaultBranchRef: { name: 'dev' } }) })
  assert.deepEqual([next.status, merges()], ['person', []], J(next))
}, { policy: J({ version: 1, autoMerge: 'all' }) }))

// For every GitHub read the decision makes: an answer from the second run on that the first run did not see.
const FLIP = {
  'pr view 7 --json number': ({ view }) => view({ isDraft: true }),
  'repo view': () => J({ defaultBranchRef: { name: 'dev' } }),
  'api --hostname github.com graphql': () => J({ data: { repository: { pullRequest: { isMergeQueueEnabled: true } } } }),
  api: () => J({ contexts: ['test', 'lint'], checks: [] }),
  'pr checks': () => J([{ name: 'test', bucket: 'fail' }]),
  [LAST]: ({ last }) => last({ head: 'e'.repeat(40) }),
}
await test('S2a hunt r9 F1 (generated): each GitHub read of the decision, answered otherwise in its second run, stops the merge; a read with no row here fails', () => {
  const policy = J({ version: 1, autoMerge: 'all' }) // productionBranches from the default branch, so 'repo view' decides too
  let reads
  fixture(({ run, calls, replies }) => {
    assert.equal(run().status, 'merged')
    const lines = calls.map(c => c.join(' '))
    const from = lines.findIndex(l => l.startsWith('pr view 7 --json number'))
    const to = lines.findIndex((l, i) => i > from && (l.startsWith('pr view 7 --json number') || l.startsWith('pr merge')))
    reads = [...new Set(lines.slice(from, to).map(l => keyOf(replies, l)))].sort()
  }, { policy })
  assert.deepEqual(reads, Object.keys(FLIP).sort(), 'the reads of one decision, each with a flip')
  for (const key of reads) {
    fixture(ctx => {
      const out = ctx.run({ [key]: second(ctx.calls, ctx.replies[key], () => FLIP[key](ctx)) })
      assert.notEqual(out.status, 'merged', `${key}: ${J(out)}`)
      assert.deepEqual([ctx.merges(), ctx.markers(), ctx.records()], [[], [], []], `${key}: ${J(out)}`)
    }, { policy })
  }
})

await test('S2a hunt r9 F1: this clone changing between the two runs stops the merge: origin/<base> moved, origin pointing elsewhere', () => {
  const flips = {
    'origin/dev moved': ({ git, commit, base }) => { const was = git('rev-parse', 'HEAD'); git('switch', '-q', '--detach', base); const moved = commit({ 'docs/other.md': 'o\n' }); git('update-ref', 'refs/remotes/origin/dev', moved); git('switch', '-q', '--detach', was) },
    'origin elsewhere': ({ git }) => git('remote', 'set-url', 'origin', 'https://github.com/o/other.git'),
  }
  for (const [why, flip] of Object.entries(flips)) {
    fixture(ctx => {
      let done = false
      const out = ctx.run({ 'pr view 7 --json number': () => { if (inRun2(ctx.calls) && !done) { done = true; flip(ctx) } return ctx.view() } })
      assert.ok(done, `${why}: the decision ran twice`)
      assert.notEqual(out.status, 'merged', `${why}: ${J(out)}`); assert.deepEqual([ctx.merges(), ctx.records()], [[], []], why)
    })
  }
})

await test('S2a hunt r9 F1: a base that moved and was fetched between the two runs is judged again next round, never merged on the first run\'s base', () => fixture(({ run, calls, git, base, view, merges, records }) => {
  const newer = git('commit-tree', `${base}^{tree}`, '-p', base, '-m', 'dev moves on')
  let moved = false
  const tipNow = () => { if (inRun2(calls) && !moved) { moved = true; git('update-ref', 'refs/remotes/origin/dev', newer) } return `${moved ? newer : base}\n` }
  const out = run({ [TIP]: tipNow, 'pr view 7 --json number': () => { tipNow(); return view() } })
  assert.ok(moved, 'the base moved before the second run read it')
  assert.deepEqual([out.status, merges(), records()], ['pending', [], []], J(out)); assert.match(out.next, /the base dev moved/)
}))
