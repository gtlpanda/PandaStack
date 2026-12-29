// auto-merge-declined-hunt.test.mjs - auto-merge of a PR whose hunt has a step the provider declined: the hunt records
// hold that PR for a person, so the status is person, never needs-hunt (another hunt cannot satisfy the rule).
// Run by scripts/test-workflow.mjs. The fixture is a real temp repo with a fake gh.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { summary, test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../../hunt/skills/bughunt/git-env.mjs'
import { autoMerge } from '../skills/release-pr/auto-merge.mjs'

const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const J = JSON.stringify
const URL = 'https://github.com/o/r/pull/7'

// One auto-merge round on PR 7: code into dev, checks green, autoMerge "all", and a finished hunt ledger at its head
// whose last run lists `declined`. damaged: that ledger is cut short; hunted: false leaves no ledger at all. Returns the
// result and the merges asked of gh.
function roundWithDeclined(declined, { damaged = false, hunted = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'auto-merge-declined-')))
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
    write('src/a.js', 'a\n')
    const head = commit()
    const ledger = J({ version: 1, key: 'k', target: { kind: 'branch', pr: null, head, mergeBase: base }, findings: [], coverage: [], routing: null,
      status: 'done', reason: null, runs: [{ at: '2026-12-25T00:00:00Z', mode: 'discover', head, status: 'done', declined }] })
    if (hunted) write('.git/bughunt/k/ledger.json', damaged ? ledger.slice(0, -20) : ledger)

    const answers = {
      'pr view 7 --json url,baseRefName,headRefOid': J({ url: URL, id: 'PR_node7', headRefName: 'pr', baseRefName: 'dev', headRefOid: head }),
      'pr view 7 --json number': J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'dev', url: URL, isCrossRepository: false }),
      'repo view': J({ defaultBranchRef: { name: 'main' } }),
      'api --hostname github.com repos/o/r/branches/dev --jq .commit.sha': `${base}\n`,
      'api --hostname github.com repos/o/r/branches/dev/protection': J({ contexts: ['test'], checks: [] }),
      'api --hostname github.com graphql -f query=query($owner': J({ data: { repository: { pullRequest: { isMergeQueueEnabled: false } } } }),
      'api --hostname github.com graphql -f query=query LastLook': J({ data: { repository: { pullRequest: { url: URL, state: 'OPEN', headRefOid: head, baseRefName: 'dev', baseRef: { target: { oid: base } } } } } }),
      'pr checks': J([{ name: 'test', bucket: 'pass' }]),
    }
    const merges = []
    const gh = args => {
      const line = args.join(' '), key = Object.keys(answers).find(k => line.startsWith(k))
      if (line.startsWith('pr merge')) merges.push(args)
      if (key === undefined) return { ok: false, status: 1, stdout: '', error: `unexpected gh ${line}` }
      return { ok: true, status: 0, stdout: answers[key], error: '' }
    }
    const now = () => Date.parse('2026-12-27T00:00:00Z')
    return { out: autoMerge({ repo, pr: 7, gh, fetch: () => true, now }), merges }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('a PR held by a declined hunt step is a person, never needs-hunt', () => {
  const { out, merges } = roundWithDeclined(['hunt: security'])
  // The decline is the only thing that stops this PR, and its reason already says a person decides.
  assert.equal(out.reasons?.length, 1, J(out))
  assert.match(out.reasons[0].message, /the provider declined hunt: security.*A person decides/)
  assert.deepEqual(merges, [])
  assert.equal(out.status, 'person', `a PR held by a declined hunt step must be handed to a person, not sent to another hunt: ${J(out)}`)
  assert.equal(out.code, 2)
})

await test('any reason the hunt records hold a PR is a person; only a PR a new hunt can pass is needs-hunt', () => {
  const damaged = roundWithDeclined(['hunt: security'], { damaged: true })
  assert.deepEqual([damaged.out.status, damaged.out.reasons.map(r => r.rule), damaged.merges], ['person', ['hunt'], []], J(damaged.out))
  assert.match(damaged.out.reasons[0].message, /a damaged ledger/)
  const never = roundWithDeclined([], { hunted: false })
  assert.deepEqual([never.out.status, never.out.code, never.merges], ['needs-hunt', 2, []], J(never.out))
})

// The harness counts failures; run alone (node --test), the file must also exit non-zero.
if (summary().fail > 0) process.exitCode = 1
