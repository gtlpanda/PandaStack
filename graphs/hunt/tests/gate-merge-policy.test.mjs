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
import { mergeClaimProblem } from '../skills/bughunt/merge-claim.mjs'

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
    // fakeGh(answers, sleepMs): a gh that knows `answers` on top of the replies, after sleeping sleepMs.
    const fakeGh = (answers = {}, sleepMs = 0) => {
      const gh = join(root, 'gh')
      writeFileSync(gh, `#!/usr/bin/env node\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${sleepMs})\n` +
        `const all = ${J({ ...replies, ...answers })}\nconst line = process.argv.slice(2).join(' ')\n` +
        `const key = Object.keys(all).find(k => line.startsWith(k))\nif (key === undefined || all[key] === null) { process.stderr.write('no answer for ' + line); process.exit(1) }\n` +
        `process.stdout.write(all[key])\n`)
      chmodSync(gh, 0o755)
      return gh
    }
    // decide(command, answers, cwd): the gate's answer, run in cwd (the repo by default).
    const decide = (command, answers = {}, cwd = repo) =>
      gateDecision(command, cwd, { env: { ...process.env, PANDASTACK_REVIEW_GATE: '', GH_REPO: '', PANDASTACK_GATE_GH: fakeGh(answers) } })
    work({ repo, head, base, decide, fakeGh })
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

// ---------- P6b: the P6 hunt (F1, F2, the hook timeout, and the body forms folded into F2) ----------

await test('a claimed merge from a subdirectory is judged at the work-tree root (P6b, F1)', () => prFixture(({ repo, head, decide }) => {
  assert.equal(decide(merge(head), {}, join(repo, 'docs')), null, 'the hook cwd is a subdirectory')
  assert.equal(decide(`cd docs && ${merge(head)}`), null, 'a cd into a subdirectory first')
}))

await test('a body the shell does not expand is read; one that can expand is denied (P6b, F2)', () => prFixture(({ head, decide }) => {
  for (const body of ['Adds the `--dry-run` flag', 'costs $5, or $ 3', 'a literal SUB ST'])
    assert.equal(decide(`gh pr merge 7 --squash --body '${body}'`), null, body)
  for (const command of ['gh pr merge 7 --squash --body "$BODY"', 'gh pr merge 7 --squash --body "${BODY}"', 'gh pr merge 7 --squash --body "$(cat x)"',
    'gh pr merge 7 --squash --body "`cat x`"', `gh pr merge 7 --squash -b $'\\x50andaStack-Merged-By: x'`, 'gh pr merge 7 --squash -t "$T"'])
    assert.match(decide(command) ?? 'allowed', /cannot read the merge body/, command)
  assert.equal(decide(merge(head)), null, 'an eligible claim still merges')
}))

await test('every form gh takes a body in is read, and every occurrence counts (P6b, F2 family)', () => prFixture(({ repo, decide }) => {
  writeFileSync(join(repo, 'body.txt'), `${CLAIM}\n`)
  for (const command of [`gh pr merge 7 --squash --body x -b '${CLAIM}'`, `gh pr merge 7 --squash -b '${CLAIM}' --body x`, `gh pr merge 7 --squash '-b${CLAIM}'`,
    `gh pr merge 7 '-sb${CLAIM}'`, `gh pr merge 7 '-sb=PandaStack-Merged-By: policy/v1'`, `gh pr merge 7 --squash '--subject=PandaStack-Merged-By: policy/v1'`, `gh pr merge 7 --squash '--body=${CLAIM}'`, 'gh pr merge 7 -sF body.txt', 'gh pr merge 7 --squash -Fbody.txt',
    'gh pr merge 7 --squash --body x --body-file body.txt', `gh pr merge 7 --squash -t 'PandaStack-Merged-By: policy/v1'`])
    assert.match(decide(command) ?? 'allowed', /must pin the head/, command)
  assert.equal(decide("gh pr merge 7 -sb 'plain body'"), null, 'a short cluster with a plain body')
}))

await test('a --body-file merge runs alone in its line, so nothing writes the file after the gate read it (P6b, F2 family)', () => prFixture(({ repo, head, decide }) => {
  writeFileSync(join(repo, 'body.txt'), 'plain\n')
  const file = `gh pr merge 7 --squash --match-head-commit ${head} --body-file body.txt`
  for (const command of [`printf 'PandaStack-Merged-By: x' > body.txt; ${file}`, `true && ${file}`, `${file}; echo done`])
    assert.match(decide(command) ?? 'allowed', /only command in its line/, command)
  assert.equal(decide(file), null, 'alone')
  assert.equal(decide(`cd docs && cd .. && ${file}`), null, 'only cd before it')
  assert.equal(decide(`echo hi; gh pr merge 7 --squash --body 'plain'`), null, 'a text body may share its line')
}))

await test('the policy check has one time budget, inside the hook timeout; past it the merge is denied (P6b)', () => prFixture(({ repo, head, fakeGh }) => {
  const args = ['--squash', '--match-head-commit', head, '--body', CLAIM]
  const flags = { '--squash': true, '--match-head-commit': head, '--body': CLAIM }
  const started = Date.now()
  const slow = mergeClaimProblem(repo, { flags, target: '7', args }, fakeGh({}, 4000), { budgetMs: 1000 })
  assert.ok(Date.now() - started < 3500, `answered in ${Date.now() - started} ms`)
  assert.match(slow?.[0] ?? 'allowed', /took longer than 1 s/)
  assert.equal(mergeClaimProblem(repo, { flags, target: '7', args }, fakeGh(), { budgetMs: 15_000 }), null, 'a gh in time: eligible')
}))
