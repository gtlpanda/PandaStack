// merge-facts.test.mjs - the git facts the merge policy judges (skills/release-pr/merge-facts.mjs, P5a).
// Run by scripts/test-workflow.mjs. Every fixture is a real temp repo.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../../hunt/skills/bughunt/git-env.mjs'
import { buildPolicy } from '../../hunt/skills/bughunt/repo-policy.mjs'
import { requestApproval, approvePlan } from '../../hunt/skills/bughunt/plan-approval.mjs'
import { localBaseOid, gitFacts, planApprovals, deployMergeMethod } from '../skills/release-pr/merge-facts.mjs'

const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
// A temp repo on main with a PR branch. commit(files, message) writes, commits and returns the sha.
function fixture(work) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'merge-facts-')))
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  const write = files => { for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text) } }
  const commit = (files, message = 'change') => { write(files); git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', message); return git('rev-parse', 'HEAD') }
  try { git('init', '-q', '-b', 'main'); work({ repo, git, write, commit }) } finally { rmSync(repo, { recursive: true, force: true }) }
}
const POLICY = buildPolicy({ policyText: null, baseAutobuildText: null, headAutobuildText: null, manifestTexts: {}, defaultBranch: 'main' }).policy
const trailer = plan => `change\n\nPandaStack-Plan: ${plan}`
const P1 = 'a'.repeat(64), P2 = 'b'.repeat(64)

await test('the base is the local origin/<base> commit, or null when it is not fetched (P5a)', () => fixture(({ repo, git, commit }) => {
  const base = commit({ 'a.txt': 'a\n' })
  assert.equal(localBaseOid(repo, 'main'), null, 'no origin/main yet')
  git('update-ref', 'refs/remotes/origin/main', base)
  assert.equal(localBaseOid(repo, 'main'), base)
  assert.equal(localBaseOid(repo, 'no-such'), null)
  assert.throws(() => localBaseOid('relative/repo', 'main'), /absolute/)
}))

await test('files are every path changed since the merge-base, each with its class (P5a)', () => fixture(({ repo, git, commit }) => {
  const fork = commit({ 'src/a.js': 'a\n', 'CLAUDE.md': 'c\n' })
  git('switch', '-qc', 'pr')
  commit({ 'src/a.js': 'a2\n', 'CLAUDE.md': 'c2\n', '.github/workflows/ci.yml': 'on: push\n' })
  const head = git('rev-parse', 'HEAD')
  git('switch', '-q', 'main'); const base = commit({ 'later.txt': 'base only\n' })
  const { files } = gitFacts(repo, { baseOid: base, headOid: head, policy: POLICY })
  assert.deepEqual(files, [
    { path: '.github/workflows/ci.yml', class: 'guarded' }, { path: 'CLAUDE.md', class: 'protected' }, { path: 'src/a.js', class: null }])
  assert.ok(fork)
}))

await test('commits: plans from trailers, docs-only commits, and merges only when proven clean merges of the base (P5a)', () => fixture(({ repo, git, commit }) => {
  commit({ 'a.js': '1\n', 'b.js': '1\n' })
  git('switch', '-qc', 'pr')
  const code = commit({ 'a.js': '2\n' }, `${trailer(P1)}\nPandaStack-Plan: ${P2}`)
  const docs = commit({ 'docs/guide.md': 'g\n' }, 'docs')
  const empty = commit({}, 'empty')
  git('switch', '-q', 'main'); const base = commit({ 'b.js': '2\n' }); git('switch', '-q', 'pr')
  git('merge', '-q', '--no-edit', 'main'); const clean = git('rev-parse', 'HEAD')
  git('switch', '-q', 'main'); const base2 = commit({ 'b.js': '3\n' }); git('switch', '-q', 'pr')
  git('merge', '-q', '--no-commit', 'main'); writeFileSync(join(repo, 'a.js'), 'smuggled\n'); git('commit', '-qam', 'merge'); const evil = git('rev-parse', 'HEAD')
  git('switch', '-qc', 'side', code); const side = commit({ 'c.js': 'c\n' }); git('switch', '-q', 'pr')
  git('merge', '-q', '--no-edit', 'side'); const other = git('rev-parse', 'HEAD')
  const { commits } = gitFacts(repo, { baseOid: base2, headOid: other, policy: POLICY })
  const by = Object.fromEntries(commits.map(c => [c.sha, c]))
  assert.deepEqual(by[code], { sha: code, merge: false, docsOnly: false, plans: [P1, P2] })
  assert.deepEqual(by[docs], { sha: docs, merge: false, docsOnly: true, plans: [] })
  assert.equal(by[empty].docsOnly, false, 'an empty commit is not docs-only: it needs a plan')
  assert.equal(by[clean].merge, true, 'a clean merge of the base')
  assert.equal(by[evil].merge, false, 'a merge that changes more than git would')
  assert.equal(by[other].merge, false, 'a merge of a branch that is not the base')
  assert.equal(by[side].merge, false)
  assert.ok(!by[base], 'base commits are not PR commits')
}))

await test('approvals are read only for plans of commits that need a trace (P5a)', () => fixture(({ repo, commit }) => {
  commit({ 'a.js': '1\n' })
  const planFile = join(repo, '..', `plan-${Date.now()}.md`)
  writeFileSync(planFile, 'Protected changes:\n- CLAUDE.md\n')
  try {
    const { sha256 } = requestApproval({ repo, planPath: planFile })
    const pending = planApprovals(repo, [{ sha: 'c'.repeat(40), merge: false, docsOnly: false, plans: [sha256] }])
    assert.equal(pending[sha256].ok, false, 'stored but not approved')
    approvePlan({ repo, id: sha256 })
    const commits = [
      { sha: 'c'.repeat(40), merge: false, docsOnly: false, plans: [sha256, P1, 'not-hex'] },
      { sha: 'd'.repeat(40), merge: true, docsOnly: false, plans: [P2] }, { sha: 'e'.repeat(40), merge: false, docsOnly: true, plans: [P2] }]
    const approvals = planApprovals(repo, commits)
    assert.deepEqual(approvals[sha256], { ok: true, protectedChanges: ['CLAUDE.md'] })
    assert.equal(approvals[P1].ok, false); assert.equal(typeof approvals[P1].reason, 'string')
    assert.deepEqual(Object.keys(approvals).sort(), [P1, sha256].sort(), 'no lookup for a non-hex plan, or for merge and docs-only commits')
  } finally { rmSync(planFile, { force: true }) }
}))

await test('the deploy merge method is the merge_method line of CLAUDE.md Deploy Configuration at the given commit (P5a)', () => fixture(({ repo, commit }) => {
  const section = m => `# Project\n\nmerge_method: merge\n\n## Deploy Configuration\n\`\`\`\nmerge_method: ${m}\ntargets:\n\`\`\`\n\n## Other\nmerge_method: merge\n`
  const none = commit({ 'README.md': 'r\n' })
  const squash = commit({ 'CLAUDE.md': section('squash') })
  const rebase = commit({ 'CLAUDE.md': section('rebase') })
  const outside = commit({ 'CLAUDE.md': '# P\nmerge_method: squash\n## Deploy Configuration\ntargets:\n' })
  assert.equal(deployMergeMethod(repo, none), null, 'no CLAUDE.md')
  assert.equal(deployMergeMethod(repo, squash), 'squash')
  assert.equal(deployMergeMethod(repo, rebase), 'rebase', 'any value: the rule judges it')
  assert.equal(deployMergeMethod(repo, outside), null, 'a merge_method outside the section does not count')
  rmSync(join(repo, 'CLAUDE.md')); writeFileSync(join(repo, 'real.md'), section('squash')); symlinkSync('real.md', join(repo, 'CLAUDE.md'))
  assert.equal(deployMergeMethod(repo, commit({})), null, 'a symlinked CLAUDE.md is not read through')
}))
