// auto-merge.test.mjs - the auto-merge verb (skills/release-pr/auto-merge.mjs, automerge-switch S2a): under
// autoMerge "all" it fetches what is stale, judges the PR with merge-facts and evaluateAll, and merges it pinned to the
// judged head, once, recording the merge; a branch behind its base is updated; anything else is pending, needs-hunt,
// person or unreadable.
// Run by scripts/test-workflow.mjs. Every fixture is a real temp repo with a fake gh (and fake fetch, but for fetchFor).
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, realpathSync, utimesSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../../hunt/skills/bughunt/git-env.mjs'
import { autoMerge, fetchFor, main, runRounds } from '../skills/release-pr/auto-merge.mjs'
import { mergeBody } from '../skills/release-pr/merge-record.mjs'
const TRAILER = head => mergeBody(head, 'automerge/v1')

const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const J = JSON.stringify
const URL = 'https://github.com/o/r/pull/7'
const TIP = 'api repos/{owner}/{repo}/branches/dev --jq .commit.sha'
const MERGE_SHA = 'c'.repeat(40)
const ALL = J({ version: 1, autoMerge: 'all', productionBranches: [] })

// PR 7 (branch pr into dev) changes `change`; the base holds `policy` and a CLAUDE.md naming merge_method: merge.
// gh answers by the longest matching prefix of its arguments; every call is logged. run(answers, more) runs the verb.
function fixture(work, { policy = ALL, change = { 'docs/guide.md': 'g\n' } } = {}) {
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
    const view = more => J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'dev', baseRefOid: base, url: URL, isCrossRepository: false, ...more })
    const replies = {
      'pr view 7 --json baseRefName,headRefOid': J({ baseRefName: 'dev', headRefOid: head }),
      'pr view 7 --json number': view(),
      'pr view 7 --json headRefOid': J({ headRefOid: head }),
      'repo view': J({ defaultBranchRef: { name: 'main' } }),
      [TIP]: `${base}\n`,
      api: J({ contexts: ['test'], checks: [] }),
      'pr checks': J([{ name: 'test', bucket: 'pass' }]),
      [`pr view ${URL} --json url,state,headRefOid,baseRefName`]: J({ url: URL, state: 'OPEN', headRefOid: head, baseRefName: 'dev' }),
      'pr merge': '',
      [`pr view ${URL} --json state,url,mergeCommit,mergedAt,headRefOid,baseRefName`]: J({ state: 'MERGED', url: URL, mergeCommit: { oid: MERGE_SHA }, mergedAt: '2026-12-27T00:00:00Z', headRefOid: head, baseRefName: 'dev' }),
    }
    const calls = []
    const ghWith = answers => {
      const all = { ...replies, ...answers }
      return args => {
        calls.push(args)
        const line = args.join(' '), key = Object.keys(all).filter(k => line.startsWith(k)).sort((a, b) => b.length - a.length)[0]
        const a = key === undefined ? { fail: `unexpected gh ${line}` } : all[key]
        return typeof a === 'string' ? { ok: true, status: 0, stdout: a, error: '' } : a.fail ? { ok: false, status: 1, stdout: '', error: a.fail } : { ok: a.status === 0, status: a.status, stdout: a.out ?? '', error: a.error ?? '' }
      }
    }
    const fetches = []
    const run = (answers = {}, more = {}) => { calls.length = 0; fetches.length = 0; return autoMerge({ repo, pr: 7, gh: ghWith(answers), fetch: (...a) => { fetches.push(a); return true }, ...more }) }
    const merges = () => calls.filter(a => a[0] === 'pr' && a[1] === 'merge')
    const records = () => { const f = join(repo, '.git', 'pandastack', 'policy-merges.jsonl'); return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [] }
    const markers = () => { const d = join(repo, '.git', 'pandastack', 'automerge', '7'); return existsSync(d) ? readdirSync(d) : [] }
    work({ root, repo, git, commit, base, head, run, calls, fetches, merges, records, markers, ghWith, view })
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
    const unreadable = run({ 'pr view 7 --json baseRefName,headRefOid': { fail: 'HTTP 401' } })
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
  run({ 'pr view 7 --json baseRefName,headRefOid': J({ baseRefName: 'dev', headRefOid: gone }) })
  assert.deepEqual(fetches, [[repo, 'dev', 7, true]], 'the head is missing: the PR head too')
  for (const bad of ['-x', 'a..b', '', 7, 'dev name']) {
    const out = run({ 'pr view 7 --json baseRefName,headRefOid': J({ baseRefName: bad, headRefOid: head }) })
    assert.deepEqual([out.status, out.code], ['unreadable', 3], J(bad)); assert.deepEqual(fetches, [], J(bad))
  }
}))

await test('the last look: a head, base or state that moved after judging is a person, with no marker and no merge', () => fixture(({ head, run, merges, markers }) => {
  const look = `pr view ${URL} --json url,state,headRefOid,baseRefName`
  for (const moved of [{ headRefOid: 'e'.repeat(40) }, { baseRefName: 'main' }, { state: 'CLOSED' }, { url: 'https://github.com/o/r/pull/8' }]) {
    const out = run({ [look]: J({ url: URL, state: 'OPEN', headRefOid: head, baseRefName: 'dev', ...moved }) })
    assert.deepEqual([out.status, out.code], ['person', 2], J(moved)); assert.match(out.reasons[0].message, /changed while it was judged/)
  }
  const unreadable = run({ [look]: { fail: 'HTTP 502' } })
  assert.deepEqual([unreadable.status, unreadable.code], ['unreadable', 3])
  assert.deepEqual(merges(), []); assert.deepEqual(markers(), [])
}))

await test('after the merge call: not merged releases the marker; unknown keeps it; another base or another merger is not ours', () => fixture(({ repo, head, run, merges, records, markers }) => {
  const back = `pr view ${URL} --json state,url,mergeCommit,mergedAt,headRefOid,baseRefName`
  const failed = run({ 'pr merge': { fail: 'Pull request is not mergeable' }, [back]: J({ state: 'OPEN', url: URL, headRefOid: head, baseRefName: 'dev' }) })
  assert.deepEqual([failed.status, failed.code], ['not-merged', 3], J(failed)); assert.deepEqual(markers(), [], 'released: a later run may try again')
  const unknown = run({ [back]: { fail: 'HTTP 502' } })
  assert.deepEqual([unknown.status, unknown.code], ['escalate', 3]); assert.deepEqual(markers(), [`${head}.json`]); assert.equal(records().length, 0)
  rmSync(join(repo, '.git', 'pandastack', 'automerge'), { recursive: true })
  const elsewhere = run({ [back]: J({ state: 'MERGED', url: URL, mergeCommit: { oid: MERGE_SHA }, mergedAt: 'm', headRefOid: head, baseRefName: 'main' }) })
  assert.deepEqual([elsewhere.status, elsewhere.code], ['escalate', 3]); assert.match(elsewhere.reason, /landed on main, not dev/)
  assert.deepEqual(records().map(r => [r.base, r.judgedBase]), [['main', 'dev']], 'a merge that happened is recorded, with both bases')
  rmSync(join(repo, '.git', 'pandastack', 'automerge'), { recursive: true })
  const theirs = run({ 'pr merge': { status: 0, out: '', error: '! Pull request o/r#7 was already merged' } })
  assert.deepEqual([theirs.status, theirs.recorded], ['merged', false], 'gh found it already merged: someone else merged it')
  assert.equal(records().length, 1)
  void merges
}))

await test('a marker for this head: merged is done, a fresh one is pending, an old one is a person naming the file', () => fixture(({ repo, head, run, merges, markers }) => {
  const back = `pr view ${URL} --json state,url,mergeCommit,mergedAt,headRefOid,baseRefName`
  run({ [back]: { fail: 'HTTP 502' } })
  assert.deepEqual(markers(), [`${head}.json`])
  const open = J({ state: 'OPEN', url: URL, headRefOid: head, baseRefName: 'dev' })
  const fresh = run({ [back]: open })
  assert.deepEqual([fresh.status, fresh.code], ['pending', 0]); assert.deepEqual(merges(), [])
  const file = join(repo, '.git', 'pandastack', 'automerge', '7', `${head}.json`)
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

await test('behind: the branch is updated through GitHub, pinned to the judged head; a refused update is a person', () => fixture(({ head, base, run, calls, merges }) => {
  const view = J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'BEHIND', headRefOid: head, baseRefName: 'dev', baseRefOid: base, url: URL, isCrossRepository: false })
  const UPDATE = 'api -X PUT repos/{owner}/{repo}/pulls/7/update-branch'
  const updated = run({ 'pr view 7 --json number': view, [UPDATE]: J({ message: 'Updating pull request branch.' }) })
  assert.deepEqual([updated.status, updated.code], ['updated', 0], J(updated))
  assert.deepEqual(calls.filter(a => a[0] === 'api' && a[1] === '-X'), [['api', '-X', 'PUT', 'repos/{owner}/{repo}/pulls/7/update-branch', '-f', `expected_head_sha=${head}`]])
  assert.match(updated.next, /a new head: it merges once a \/bughunt covers it \(carried or new\) and its checks pass/)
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
    if (line === 'pr list --state open --json number --limit 200') return { ok: true, status: 0, stdout: prs, error: '' }
    if (line.startsWith('pr view 7 --json baseRefName,headRefOid')) return { ok: true, status: 0, stdout: J({ baseRefName: 'dev', headRefOid: head }), error: '' }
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
  const LIST = 'pr list --state open --json number --limit 200'
  assert.equal(main(['sweep', '--repo', repo], io(ghWith({ [LIST]: J([{ number: 7 }]), 'pr view 7 --json number': view({ isCrossRepository: true }) }))), 0)
  assert.deepEqual(lines.map(l => JSON.parse(l).status), ['person'])
  for (const bad of [J([{ number: '7' }]), J([{}]), J([{ number: 0 }]), J([{ number: 1.5 }]), J({ number: 7 }), J([null])]) {
    lines.length = 0; calls.length = 0
    assert.equal(main(['sweep', '--repo', repo], io(ghWith({ [LIST]: bad }))), 3, bad)
    assert.deepEqual(lines.map(l => JSON.parse(l).status), ['unreadable'], bad)
    assert.deepEqual(calls.map(a => a.slice(0, 2).join(' ')), ['pr list'], `${bad}: no round`)
  }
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
