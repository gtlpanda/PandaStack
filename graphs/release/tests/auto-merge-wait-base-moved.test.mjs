// auto-merge-wait-base-moved.test.mjs - auto-merge --wait when another PR merges into the base while the first decision
// of a round is being made: the next round fetches the new tip and judges again, so an eligible PR still merges.
// Run by scripts/test-workflow.mjs. The fixture is a real temp repo with a fake gh and a fake fetch that share one base tip.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { summary, test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../../hunt/skills/bughunt/git-env.mjs'
import { autoMerge, runRounds } from '../skills/release-pr/auto-merge.mjs'

const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const J = JSON.stringify
const URL = 'https://github.com/o/r/pull/7'

// Runs auto-merge with --wait's loop (60 minutes, a pinned clock that only sleep advances) on PR 7: into dev, opened by
// an agent, docs only, checks green, autoMerge "all". Another PR merges into dev on GitHub 'before the wait' or
// 'during the first decision' (while the checks are read, after the round read the base's tip).
// checks: the required check's bucket. tipReads: false when the base's tip cannot be read on its own. fetches: false when
// a fetch of the base fails.
function waitWhileBaseMoves(when, { checks = 'pass', tipReads = true, fetches = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'auto-merge-wait-')))
  try {
    const repo = join(root, 'repo')
    mkdirSync(repo)
    const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
    const write = (p, text) => { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text) }
    const commit = () => { git('add', '-A'); git('commit', '-q', '-m', 'change'); return git('rev-parse', 'HEAD') }
    git('init', '-q', '-b', 'main')
    git('remote', 'add', 'origin', 'https://github.com/o/r.git')
    write('CLAUDE.md', '# P\n\n## Deploy Configuration\nmerge_method: merge\n')
    write('.pandastack/merge-policy.json', J({ version: 1, autoMerge: 'all', productionBranches: [] }))
    const base = commit()
    git('update-ref', 'refs/remotes/origin/dev', base)
    git('switch', '-qc', 'pr')
    write('docs/guide.md', 'g\n')
    const head = commit()
    const newer = git('commit-tree', `${base}^{tree}`, '-p', base, '-m', 'another PR merged into dev')
    // The gate's record that an agent opened PR 7 from this clone.
    write('.git/pandastack/opened/bound/github.com/o/r/7.json', J({ v: 2, pr: 7, nodeId: 'PR_node7', url: URL, branch: 'pr', head: 'a'.repeat(40), createdAt: 'c', boundAt: 'b',
      clone: realpathSync(join(repo, '.git')), runtime: 'claude', toolUseId: 'toolu_A' }))

    let tipOnGitHub = when === 'before the wait' ? newer : base
    const answers = {
      'pr view 7 --json url,baseRefName,headRefOid': () => J({ url: URL, id: 'PR_node7', headRefName: 'pr', baseRefName: 'dev', headRefOid: head }),
      'pr view 7 --json number': () => J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'dev', baseRefOid: base, url: URL, isCrossRepository: false }),
      'repo view': () => J({ defaultBranchRef: { name: 'main' } }),
      'api --hostname github.com repos/o/r/branches/dev --jq .commit.sha': () => (tipReads ? `${tipOnGitHub}\n` : ''),
      'api --hostname github.com repos/o/r/branches/dev/protection': () => J({ contexts: ['test'], checks: [] }),
      'api --hostname github.com graphql -f query=query($owner': () => J({ data: { repository: { pullRequest: { isMergeQueueEnabled: false } } } }),
      'api --hostname github.com graphql -f query=query LastLook': () => J({ data: { repository: { pullRequest: { url: URL, state: 'OPEN', headRefOid: head, baseRefName: 'dev', baseRef: { target: { oid: tipOnGitHub } } } } } }),
      'pr checks': () => { tipOnGitHub = newer; return J([{ name: 'test', bucket: checks }]) },
      'pr merge': () => '',
      [`pr view ${URL} --json state`]: () => J({ state: 'MERGED', url: URL, mergeCommit: { oid: 'c'.repeat(40) }, mergedAt: '2026-12-27T00:00:00Z', headRefOid: head, baseRefName: 'dev' }),
    }
    const merges = []
    const gh = args => {
      const line = args.join(' '), key = Object.keys(answers).find(k => line.startsWith(k))
      if (key === undefined) return { ok: false, status: 1, stdout: '', error: `unexpected gh ${line}` }
      if (key === 'pr merge') merges.push(args)
      return { ok: true, status: 0, stdout: answers[key](), error: '' }
    }
    const fetch = () => { if (!fetches) return false; git('update-ref', 'refs/remotes/origin/dev', tipOnGitHub); return true }
    let clock = Date.parse('2026-12-27T00:00:00Z')
    const now = () => clock
    const out = runRounds({ round: () => autoMerge({ repo, pr: 7, gh, fetch, now }), waitMs: 60 * 60_000, sleep: ms => { clock += ms }, now })
    assert.equal(tipOnGitHub, newer, 'the base moved')
    return { out, mergedHeads: merges.map(a => a[a.indexOf('--match-head-commit') + 1]), head }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('--wait: a base that moved before the wait is fetched, and the eligible PR merges', () => {
  const { out, mergedHeads, head } = waitWhileBaseMoves('before the wait')
  assert.deepEqual([out.status, out.code], ['merged', 0], J(out))
  assert.deepEqual(mergedHeads, [head])
})

await test('--wait: a base that moves during the first decision is judged again, and the eligible PR merges', () => {
  const { out, mergedHeads, head } = waitWhileBaseMoves('during the first decision')
  assert.equal(out.status, 'merged', `a push to the base during the first decision ended the wait instead of being judged again: ${J(out)}`)
  assert.deepEqual([out.code, mergedHeads], [0, [head]], 'merged once, at the judged head')
})

await test('--wait: only a base that moved after its tip was read waits: any other reason is a person at once', () => {
  for (const [why, when, options, rules] of [
    ['a failed check as well', 'during the first decision', { checks: 'fail' }, ['base', 'checks']],
    ['a tip that could not be read', 'during the first decision', { tipReads: false }, ['base']],
    ['a stale base that cannot be fetched', 'before the wait', { fetches: false }, ['base']],
    ['a base that moves, then cannot be fetched', 'during the first decision', { fetches: false }, ['base']],
  ]) {
    const { out, mergedHeads } = waitWhileBaseMoves(when, options)
    assert.deepEqual([out.status, out.code, out.reasons?.map(r => r.rule), mergedHeads], ['person', 2, rules, []], `${why}: ${J(out)}`)
  }
})

// The harness counts failures; run alone (node --test), the file must also exit non-zero.
if (summary().fail > 0) process.exitCode = 1
