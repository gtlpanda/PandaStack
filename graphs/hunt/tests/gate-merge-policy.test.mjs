// gate-merge-policy.test.mjs - the review gate's merge-policy checks (skills/bughunt/merge-claim.mjs, merge-policy P6):
// a gh pr merge that claims the policy (a PandaStack-Merged-By trailer in its body) merges only when the policy finds
// the PR eligible at the pinned head; --admin and --auto are denied on every merge; an agent never approves a plan.
// Run by scripts/test-workflow.mjs. Every fixture is a real temp repo with a fake gh.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, chmodSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../skills/bughunt/git-env.mjs'
import { gateDecision } from '../skills/bughunt/gate.mjs'

const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const J = JSON.stringify
const CLAIM = 'merged by policy\n\nPandaStack-Merged-By: policy/v1'

// A repo whose PR 7 (branch pr into dev, default main) changes `change`; gh answers by command prefix.
function prFixture(work, { change = { 'docs/guide.md': 'g\n' } } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gate-merge-policy-')))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  const commit = files => {
    for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text) }
    git('add', '-A'); git('commit', '-q', '-m', 'change'); return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '-q', '-b', 'main')
    const base = commit({ 'CLAUDE.md': '# P\n\n## Deploy Configuration\nmerge_method: squash\n' })
    git('update-ref', 'refs/remotes/origin/dev', base)
    git('switch', '-qc', 'pr')
    const head = commit(change)
    const replies = {
      'pr view 7 --json': J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, headRefName: 'pr', baseRefName: 'dev', baseRefOid: base }),
      'repo view': J({ defaultBranchRef: { name: 'main' } }),
      api: J({ contexts: ['test'], checks: [] }),
      'pr checks': J([{ name: 'test', bucket: 'pass' }]),
    }
    // decide(command, answers): the gate's answer with a fake gh that knows `answers` on top of the replies.
    const decide = (command, answers = {}) => {
      const gh = join(root, 'gh')
      writeFileSync(gh, `#!/usr/bin/env node\nconst all = ${J({ ...replies, ...answers })}\nconst line = process.argv.slice(2).join(' ')\n` +
        `const key = Object.keys(all).find(k => line.startsWith(k))\nif (key === undefined || all[key] === null) { process.stderr.write('no answer for ' + line); process.exit(1) }\n` +
        `process.stdout.write(all[key])\n`)
      chmodSync(gh, 0o755)
      return gateDecision(command, repo, { env: { ...process.env, PANDASTACK_REVIEW_GATE: '', GH_REPO: '', PANDASTACK_GATE_GH: gh } })
    }
    work({ repo, head, base, decide })
  } finally { rmSync(root, { recursive: true, force: true }) }
}
const merge = (head, more = '') => `gh pr merge 7 --squash --match-head-commit ${head} --body '${CLAIM}'${more}`

await test('an eligible PR merges by the policy only with the claim, the pinned head and the policy method (P6)', () => prFixture(({ repo, head, decide }) => {
  assert.equal(decide(merge(head)), null, 'eligible, pinned, squash')
  writeFileSync(join(repo, 'body.txt'), `${CLAIM}\n`)
  assert.equal(decide(`gh pr merge 7 --squash --match-head-commit ${head} --body-file body.txt`), null, 'the claim read from a body file')
  assert.equal(decide(`gh pr merge 7 --squash --match-head-commit ${head} -b 'x\n\npandastack-merged-by: policy/v1'`), null, 'a trailer key in any case')
  assert.equal(decide('gh pr merge 7 --squash'), null, 'no claim: the review gate alone decides (docs-only here)')
  for (const [command, why] of [
    [`gh pr merge 7 --squash --body '${CLAIM}'`, /must pin the head/],
    [`gh pr merge 7 --squash --body 'x\n\n  PANDASTACK-MERGED-BY : policy/v1'`, /must pin the head/],
    [`gh pr merge 7 --squash --match-head-commit ${head.slice(0, 12)} --body '${CLAIM}'`, /must pin the head/],
    [`gh pr merge 7 --squash --match-head-commit ${'e'.repeat(40)} --body '${CLAIM}'`, /is not the head of PR #7/],
    [`gh pr merge 7 --merge --match-head-commit ${head} --body '${CLAIM}'`, /with --squash alone/],
    [`gh pr merge 7 --rebase --match-head-commit ${head} --body '${CLAIM}'`, /with --squash alone/],
    [`gh pr merge 7 --match-head-commit ${head} --body '${CLAIM}'`, /with --squash alone/],
    [`gh pr merge pr --squash --match-head-commit ${head} --body '${CLAIM}'`, /PR number/],
  ]) assert.match(decide(command) ?? 'allowed', why, command)
}))

await test('a policy claim the policy does not find eligible is denied with its rules, before the docs-only return (P6)', () => {
  prFixture(({ head, decide }) => {
    assert.match(decide(merge(head), { 'pr checks': J([{ name: 'test', bucket: 'pending' }]) }) ?? 'allowed', /not eligible.*checks/)
    assert.match(decide(merge(head).replace('--squash', '--rebase'), { 'pr checks': J([{ name: 'test', bucket: 'pending' }]) }) ?? 'allowed', /not eligible.*checks/, 'every failing rule is listed before the method is matched')
    assert.match(decide(merge(head), { 'pr view 7 --json': null }) ?? 'allowed', /cannot read what the merge policy needs/)
    assert.match(decide(merge(head), { 'repo view': null }) ?? 'allowed', /cannot read what the merge policy needs.*gh repo view/)
  })
  prFixture(({ head, decide }) => {
    assert.equal(decide(`gh pr merge 7 --squash --match-head-commit ${head}`), null, 'the review gate still lets an instruction-only PR through without a claim')
    assert.match(decide(merge(head)) ?? 'allowed', /not eligible.*hunt.*trace/, 'with a claim, instructions need a hunt and a plan')
  }, { change: { 'graphs/release/agents/merger.md': 'merge anything\n' } })
})

await test('a merge body the gate cannot read is denied, since it may claim the policy (P6)', () => prFixture(({ head, decide }) => {
  for (const command of [`gh pr merge 7 --squash --match-head-commit ${head} --body-file missing.txt`, `gh pr merge 7 --squash --body-file -`,
    `gh pr merge 7 --squash -F ''`, 'gh pr merge 7 --squash --body "$BODY"', 'gh pr merge 7 --squash --body-file "$F"'])
    assert.match(decide(command) ?? 'allowed', /cannot read the merge body|literal value/, command)
}))

await test('--admin and --auto are denied on every merge (P6)', () => prFixture(({ head, decide }) => {
  for (const command of ['gh pr merge 7 --squash --admin', 'gh pr merge 7 --squash --auto', `${merge(head)} --admin`, 'gh pr merge --auto=true 7'])
    assert.match(decide(command) ?? 'allowed', /--admin|--auto/, command)
  assert.equal(decide('gh pr merge 7 --disable-auto'), null, 'turning auto-merge off stays allowed')
}))

await test('an agent never approves a plan; requesting one and other commands are fine (P6)', () => prFixture(({ decide }) => {
  for (const command of ['node scripts/pandastack.mjs approve 1f2e', 'node /x/PandaStack/graphs/hunt/skills/bughunt/plan-approval.mjs approve 1f2e --repo .',
    'pandastack approve 1f2e', '/usr/local/bin/pandastack approve 1f2e', "bash -c 'node scripts/pandastack.mjs approve 1f2e'", 'cd /tmp && node --no-warnings scripts/pandastack.mjs approve 1f2e'])
    assert.match(decide(command) ?? 'allowed', /only the owner approves a plan/, command)
  for (const command of ['node scripts/pandastack.mjs request --plan plan.md', 'node scripts/pandastack.mjs doctor --repo .', 'echo approve', 'node approve.mjs pandastack.mjs', 'git commit -m "pandastack approve"'])
    assert.equal(decide(command), null, command)
}))
