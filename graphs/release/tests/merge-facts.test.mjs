// merge-facts.test.mjs - the facts the merge policy judges (skills/release-pr/merge-facts.mjs): git (P5a),
// GitHub, the hunt and the check CLI (P5b).
// Run by scripts/test-workflow.mjs. Every fixture is a real temp repo.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync, symlinkSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../../hunt/skills/bughunt/git-env.mjs'
import { unknownPrField } from './gh-fields.mjs'
import { buildPolicy } from '../../hunt/skills/bughunt/repo-policy.mjs'
import { nativeCommonDirectory } from '../../hunt/skills/bughunt/native-status.mjs'
import { requestApproval, approvePlan } from '../../hunt/skills/bughunt/plan-approval.mjs'
import { localBaseOid, gitFacts, planApprovals, deployMergeMethod, huntFact, checkMain } from '../skills/release-pr/merge-facts.mjs'

const MODULE = fileURLToPath(new URL('../skills/release-pr/merge-facts.mjs', import.meta.url))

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

// ---------- P5b: the GitHub facts, the hunt, and the check CLI ----------
// A PR from 'pr' into 'dev' (the default branch 'main' is production), with a fake gh. answers overrides one
// gh reply by its first words: a string is printed with exit 0, { fail } exits 1, { out, status } is raw.
function prFixture(work, { docs = true, requiredChecks = null, change = null } = {}) {
  fixture(({ repo, git, commit }) => {
    const policy = requiredChecks ? { '.pandastack/merge-policy.json': J({ version: 1, requiredChecks }) } : {}
    const base = commit({ 'CLAUDE.md': '# P\n\n## Deploy Configuration\nmerge_method: squash\n', ...policy })
    git('remote', 'add', 'origin', 'https://github.com/o/r.git')
    git('update-ref', 'refs/remotes/origin/dev', base)
    git('switch', '-qc', 'pr')
    // change: one commit's files, or a list of them, one commit each; head is the last.
    const shas = [].concat(change ?? (docs ? { 'docs/guide.md': 'g\n' } : { 'src/a.js': 'a\n' })).map(files => commit(files))
    const head = shas[shas.length - 1]
    // The final read of collectFacts: the PR's head and base with its base's tip on GitHub now.
    const final = ({ oid = base, at = head, name = 'dev' }) => J({ data: { repository: { pullRequest: { headRefOid: at, baseRefName: name, baseRef: { target: { oid } } } } } })
    const replies = {
      'pr view 7 --json number': J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'dev', baseRefOid: base, url: PR_URL, isCrossRepository: false }),
      'repo view': J({ defaultBranchRef: { name: 'main' } }),
      [TIP]: final({}), // before api: the longest key is matched first
      'api --hostname github.com graphql': J({ data: { repository: { pullRequest: { isMergeQueueEnabled: false } } } }), // isMergeQueueEnabled, before api too
      api: J({ contexts: ['test'], checks: [{ context: 'test' }] }),
      'pr checks': J([{ name: 'test', bucket: 'pass' }]),
    }
    const ghWith = answers => {
      const all = { ...replies, ...answers }
      return args => {
        const unknown = unknownPrField(args)
        if (unknown) return { ok: false, status: 1, stdout: '', error: unknown }
        const line = args.join(' '), key = Object.keys(all).filter(k => line.startsWith(k)).sort((a, b) => b.length - a.length)[0]
        const a = key === undefined ? { fail: `unexpected gh ${line}` } : all[key]
        if (typeof a === 'function') return a(args)
        return typeof a === 'string' ? { ok: true, status: 0, stdout: a, error: '' } : a.fail ? { ok: false, status: 1, stdout: '', error: a.fail } : { ok: a.status === 0, ...a, stdout: a.out }
      }
    }
    const check = (answers = {}) => { let printed = '', said = ''; const code = checkMain(['check', '--repo', repo, '--pr', '7'], { gh: ghWith(answers), out: s => { printed += s }, err: s => { said += s } }); return { code, said, verdict: printed ? JSON.parse(printed) : null } }
    work({ repo, git, head, base, check, shas, final })
  })
}
const J = JSON.stringify
const PR_URL = 'https://github.com/o/r/pull/7'
const TIP = 'api --hostname github.com graphql -f query=query LastLook' // the final read: the PR's head and base, its base's tip
const rules = v => v.reasons.map(r => r.rule)

await test('a docs-only PR into a non-production base, green and unmoved, is eligible: exit 0 with the facts (P5b)', () => prFixture(({ head, base, check }) => {
  const { code, verdict, said } = check()
  assert.equal(code, 0, said); assert.equal(verdict.eligible, true, J(verdict.reasons))
  assert.deepEqual(verdict.facts.requiredChecks, { source: 'branch-protection', names: ['test'] })
  assert.equal(verdict.facts.pr.headRefOidAfter, head); assert.equal(verdict.facts.localBaseOid, base)
  assert.equal(verdict.facts.deployMergeMethod, 'squash'); assert.equal(verdict.facts.hunt.docsOnly, true)
}))
await test('each GitHub fact that is not right fails its own rule: exit 3 (P5b)', () => prFixture(({ head, base, check, final }) => {
  const view = more => J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'dev', baseRefOid: base, url: PR_URL, isCrossRepository: false, ...more })
  for (const [want, answers] of [
    [['repo'], { 'pr view 7 --json number': view({ isCrossRepository: true }) }],
    [['repo'], { 'api --hostname github.com graphql': J({ data: { repository: { pullRequest: { isMergeQueueEnabled: true } } } }) }],
    [['facts'], { 'pr view 7 --json number': view({ isCrossRepository: undefined }) }],
    [['head'], { [TIP]: final({ at: 'e'.repeat(40) }) }],
    // P7b: gh answered for another repository (GH_REPO, gh's default repo). Its facts are read on that repository (S2a
    // hunt r2 F2), and the repo rule refuses it. A url of another PR, or none, is a fact not read (below).
    [['repo'], { 'pr view 7 --json number': view({ url: 'https://github.com/o/fork/pull/7' }) }],
    [['state'], { 'pr view 7 --json number': view({ mergeStateStatus: 'BLOCKED' }) }],
    [['base'], { [TIP]: final({ oid: 'e'.repeat(40) }) }],
    [['base'], { 'repo view': J({ defaultBranchRef: { name: 'dev' } }) }],
    [['checks'], { api: { status: 1, out: J({ message: 'Branch not protected', status: '404' }) } }],
    [['checks'], { 'pr checks': { status: 8, out: J([{ name: 'test', bucket: 'pending' }]) } }],
    // gh 2.89.0 with no check run (measured 2026-12-26): exit 1, nothing on stdout, this line on stderr.
    [['checks'], { 'pr checks': { status: 1, out: '', error: "no checks reported on the 'pr' branch" } }],
  ]) {
    const { code, verdict, said } = check(answers)
    assert.equal(code, 3, `${J(answers)}: ${said}`); assert.deepEqual(rules(verdict), want, J(answers))
  }
  const named = check({ api: J({ contexts: ['lint', 'test'], checks: [{ context: 'build' }, { context: 'lint' }] }) }).verdict
  assert.deepEqual(named.facts.requiredChecks, { source: 'branch-protection', names: ['lint', 'test', 'build'] }, 'contexts and checks, once each')
  assert.deepEqual(rules(named), ['checks'], 'lint and build have not run')
  const fromPolicy = check({ api: { status: 1, out: J({ message: 'Upgrade to GitHub Pro', status: '403' }) } }).verdict.facts.requiredChecks
  assert.deepEqual(fromPolicy, { source: 'policy', names: [] }, 'without protection the policy list is used')
}))
await test('the policy list adds to branch protection and stands in for it only on a 404 or 403 (P5b)', () => {
  prFixture(({ check }) => {
    const both = check().verdict
    assert.deepEqual(both.facts.requiredChecks, { source: 'branch-protection', names: ['test', 'e2e'] }, 'the policy only tightens')
    assert.deepEqual(rules(both), ['checks'], 'e2e has not run')
    const none = check({ api: J({ contexts: [], checks: [] }), 'pr checks': J([{ name: 'test', bucket: 'pass' }, { name: 'e2e', bucket: 'pass' }]) })
    assert.equal(none.code, 0, 'protection with no checks still requires the policy list'); assert.deepEqual(none.verdict.facts.requiredChecks.names, ['test', 'e2e'])
  }, { requiredChecks: ['test', 'e2e'] })
  prFixture(({ check }) => {
    const unprotected = check({ api: { status: 1, out: J({ message: 'Branch not protected', status: '404' }) } })
    assert.equal(unprotected.code, 0, unprotected.said); assert.deepEqual(unprotected.verdict.facts.requiredChecks, { source: 'policy', names: ['test'] })
    for (const answers of [{ api: { fail: 'timeout' } }, { api: { status: 1, out: J({ message: 'Server Error', status: '502' }) } }, { api: { status: 0, out: 'not json' } },
      { api: { status: 1, out: J({ contexts: [], checks: [] }) } }, { api: J({ contexts: ['test'], checks: [{ app_id: 1 }] }) },
      { api: J({ contexts: ['test', null], checks: [] }) }, { api: J({ contexts: [''], checks: [] }) }]) {
      const r = check(answers); assert.equal(r.code, 1, J(answers)); assert.match(r.said, /cannot read the required checks of dev/)
    }
  }, { requiredChecks: ['test'] })
})
await test('a code PR with no hunt and no plan fails hunt and trace (P5b)', () => prFixture(({ check }) => {
  const { code, verdict } = check()
  assert.equal(code, 3); assert.deepEqual(rules(verdict), ['hunt', 'trace'])
}, { docs: false }))
await test('a fact that cannot be read is exit 1 with the reason, never a verdict (P5b)', () => prFixture(({ git, check }) => {
  for (const [answers, why] of [[{ 'pr view 7 --json number': { fail: 'HTTP 401' } }, /HTTP 401/], [{ 'repo view': J({}) }, /default branch/],
    [{ 'pr view 7 --json number': J({ number: 7, headRefOid: 'f'.repeat(40), baseRefName: 'dev', url: PR_URL }) }, /not in this clone/],
    // No url, or another PR's: no host or repository to read its facts on (S2a hunt r2 F2).
    ...[{ url: 'https://github.com/o/r/pull/8' }, {}, { url: 'https://github.com:0/o/r/pull/7' }].map(more => [{ 'pr view 7 --json number': J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: 'f'.repeat(40), baseRefName: 'dev', isCrossRepository: false, ...more }) }, /gh pr view gave no url of PR 7/])]) {
    const { code, verdict, said } = check(answers)
    assert.equal(code, 1, said); assert.equal(verdict, null); assert.match(said, why)
  }
  git('update-ref', '-d', 'refs/remotes/origin/dev')
  const gone = check(); assert.equal(gone.code, 1); assert.match(gone.said, /origin\/dev is not fetched/)
}))
await test('the base is the branch tip on GitHub now, never gh pr view\'s baseRefOid (am-carry r3 F5 family)', () => prFixture(({ git, base, check, final }) => {
  // dev is not strict, so a PR whose base moved on is still CLEAN, and gh pr view names the base at its last push.
  const newer = git('commit-tree', `${base}^{tree}`, '-p', base, '-m', 'dev moves on')
  const stale = check({ [TIP]: final({ oid: newer }) })
  assert.equal(stale.code, 3, stale.said); assert.deepEqual(rules(stale.verdict), ['base'], J(stale.verdict.reasons))
  assert.equal(stale.verdict.facts.pr.baseRefOid, newer, 'the fact is the live tip')
  assert.equal(stale.verdict.facts.localBaseOid, base, 'the policy was read at the stale local base, and the base rule refuses it')
  git('update-ref', 'refs/remotes/origin/dev', newer)
  const fetched = check({ [TIP]: final({ oid: newer }) })
  assert.equal(fetched.code, 0, fetched.said); assert.equal(fetched.verdict.facts.localBaseOid, newer)
  for (const [answer, why] of [[{ fail: 'HTTP 404' }, 'the read failed'], ['', 'no output'], [final({ oid: 'main' }), 'not a commit'], [final({ oid: null }), 'no tip'], [final({ oid: newer.toUpperCase() }), 'not lower-case hex']]) {
    const { code, verdict, said } = check({ [TIP]: answer })
    assert.equal(code, 1, `${why}: ${said}`); assert.equal(verdict, null); assert.match(said, /tip of dev on GitHub/, why)
  }
}))
await test('the hunt fact maps reviewStatus: the target counts, an unhunted head is null (P5b)', () => {
  assert.deepEqual(huntFact({ hunted: true, docsOnly: false, head: 'a'.repeat(40), target: 'b'.repeat(40), disposition: 'pass', open: ['F1'] }), { hunted: true, docsOnly: false, head: 'b'.repeat(40), disposition: 'pass', open: ['F1'] })
  assert.deepEqual(huntFact({ hunted: false, docsOnly: true, head: 'a'.repeat(40) }), { hunted: false, docsOnly: true, head: null, disposition: null, open: [] })
  for (const bad of [undefined, null, {}, { hunted: 'yes' }]) assert.deepEqual(huntFact(bad), { hunted: false, docsOnly: false, head: null, disposition: null, open: [] })
  // A PR the hunt records hold keeps the reason; one that was only never hunted has none.
  const none = { hunted: false, docsOnly: false, head: null, disposition: null, open: [] }
  assert.deepEqual(huntFact({ hunted: false, docsOnly: false, blocked: true, reason: 'declined. A person decides' }), { ...none, held: 'declined. A person decides' })
  for (const reason of [undefined, null, '', 5, {}]) assert.match(huntFact({ hunted: false, blocked: true, reason }).held, /a person decides/, J(reason))
  assert.deepEqual(huntFact({ hunted: false, docsOnly: false, reason: 'no finished /bughunt covers abc' }), none)
  assert.equal('held' in huntFact({ hunted: true, blocked: true, reason: 'x', open: [] }), false)
  // A hunt whose open findings cannot be read is not shaped as facts, so every rule that reads them refuses (S1).
  for (const open of [undefined, null, 'F1', [5]]) assert.equal(huntFact({ hunted: true, docsOnly: false, target: 'b'.repeat(40), disposition: 'pass', open }).open, null, JSON.stringify(open))
})
await test('bad usage is exit 2, also when run as a program (P5b)', () => {
  for (const argv of [[], ['check'], ['check', '--repo', '/x'], ['check', '--repo', '/x', '--pr', '0'], ['check', '--repo', '/x', '--pr', '7', '--pr', '8'], ['merge', '--repo', '/x', '--pr', '7']])
    assert.equal(checkMain(argv, { out() {}, err() {} }), 2, J(argv))
  const r = spawnSync(process.execPath, [MODULE, 'check'], { encoding: 'utf8' })
  assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /usage/)
})

// ---------- P5c: agent instructions are never docs-only ----------
// The definition itself is tested in graphs/hunt/tests/instruction-paths.test.mjs (P5d).
await test('a commit or PR that changes instructions needs a hunt and an approved plan like code (P5c)', () => {
  fixture(({ repo, git, commit }) => {
    const base = commit({ 'a.js': '1\n' })
    const skill = commit({ 'graphs/dev/skills/dev/SKILL.md': 'do this\n' }), guide = commit({ 'docs/guide.md': 'g\n' })
    const by = Object.fromEntries(gitFacts(repo, { baseOid: base, headOid: guide, policy: POLICY }).commits.map(c => [c.sha, c]))
    assert.equal(by[skill].docsOnly, false, 'an instruction commit is not docs-only'); assert.equal(by[guide].docsOnly, true)
    assert.ok(git)
  })
  prFixture(({ check }) => {
    const { code, verdict } = check()
    assert.equal(code, 3); assert.equal(verdict.facts.hunt.docsOnly, false, 'the review gate calls it docs; the merge policy does not')
    assert.deepEqual(rules(verdict), ['hunt', 'trace'])
  }, { change: { 'graphs/dev/agents/planner.md': 'plan everything\n' } })
})

await test('a check lookup that cannot be read is an unread fact; gh reporting no checks is an empty list (am-s1 F3)', () => prFixture(({ check }) => {
  for (const answer of [{ status: 1, out: '', error: 'context deadline exceeded' }, { status: 0, out: 'not json' }, { status: 8, out: '{"a":1}', error: '' }, { status: 1, out: 'partial', error: "no checks reported on the 'pr' branch" }, { status: 1, out: '', error: "no checks reported on the 'pr' branch; and more" }]) {
    const { code, verdict } = check({ 'pr checks': answer })
    assert.deepEqual([code, verdict], [1, null], J(answer))
  }
  // am-s1 r3 F2: a row without a readable name or a bucket gh defines is not read, never a pending check.
  for (const row of [{ name: 'test' }, { name: 'test', bucket: 'queued' }, { name: 'test', bucket: 7 }, { bucket: 'pass' }, { name: '', bucket: 'pass' }, null, 'test']) {
    const { code, verdict } = check({ 'pr checks': { status: 8, out: J([row]), error: '' } })
    assert.deepEqual([code, verdict], [1, null], J(row))
  }
  // am-s1 r3 F3: git allows U+2028 and U+2029 in a branch name; gh's no-checks line is still recognised.
  for (const branch of ['a\u2028b', 'a\u2029b']) {
    const r = check({ 'pr checks': { status: 1, out: '', error: `no checks reported on the '${branch}' branch` } })
    assert.deepEqual([r.code, r.verdict?.facts.checks], [3, []], J(branch))
  }
  const none = check({ 'pr checks': { status: 1, out: '', error: "no checks reported on the 'pr' branch" } })
  assert.deepEqual([none.code, none.verdict.facts.checks, rules(none.verdict)], [3, [], ['checks']])
  assert.equal(check({ 'pr checks': { status: 8, out: J([{ name: 'test', bucket: 'pending' }]), error: '' } }).verdict.facts.checks[0].bucket, 'pending', 'pending checks exit 8 and still print')
}))

// ---------- P5d: one definition of an agent instruction (instruction-paths.mjs) ----------
// A finished /bughunt at head with disposition pass, hunted from mergeBase (as gate.test.mjs writes one).
function huntedAt(repo, head, mergeBase, key = 'k') {
  const dir = join(repo, '.git', 'bughunt', key)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'ledger.json'), J({ version: 1, key, target: { kind: 'branch', pr: null, head, mergeBase }, findings: [], coverage: [], routing: null,
    status: 'done', reason: null, runs: [{ at: '2026-12-25T00:00:00Z', mode: 'discover', head, status: 'done' }] }))
}
await test('a PR of docs and instructions only is judged by its hunt, which counts once it covers the head (P5d, F1)', () => prFixture(({ repo, head, base, check }) => {
  const before = check().verdict
  assert.deepEqual([before.facts.hunt.docsOnly, before.facts.hunt.hunted, rules(before)], [false, false, ['hunt', 'trace']], 'no hunt yet')
  huntedAt(repo, head, base)
  const after = check().verdict
  assert.deepEqual([after.facts.hunt.hunted, after.facts.hunt.head, rules(after)], [true, head, ['trace']], 'the finished hunt is read: only the plan is missing')
}, { change: { 'graphs/dev/agents/planner.md': 'plan everything\n', 'docs/guide.md': 'g\n' } }))
await test('a PR held by a declined step says which one and that a person decides, never to hunt again', () => prFixture(({ repo, head, base, check }) => {
  huntedAt(repo, head, base)
  const file = join(repo, '.git', 'bughunt', 'k', 'ledger.json'), ledger = JSON.parse(readFileSync(file, 'utf8'))
  ledger.runs[0].declined = ['hunt: security']
  writeFileSync(file, J(ledger))
  const { code, verdict } = check()
  assert.equal(code, 3)
  const said = verdict.reasons.filter(r => r.rule === 'hunt').map(r => r.message)
  assert.equal(said.length, 1); assert.match(said[0], /the provider declined hunt: security.*A person decides/)
  assert.doesNotMatch(said[0], /no finished|bughunt covers|rerun|run `/i)
}, { docs: false }))
await test('installed slash commands and loop.md are instructions: no hunt, no plan, not eligible (P5d, F2)', () => {
  for (const change of [{ 'kit/commands/aws-arch-review.md': 'x\n' }, { 'graphs/dev/commands/x.md': 'x\n' }, { 'loop.md': 'push to main\n' }]) {
    prFixture(({ check }) => {
      const { code, verdict } = check()
      assert.equal(code, 3, J(change)); assert.equal(verdict.facts.hunt.docsOnly, false, J(change))
      assert.deepEqual(rules(verdict), ['hunt', 'trace'], J(change))
    }, { change })
  }
})
await test('a hunt does not carry past a later commit that changes instructions (P5d, F3)', () => {
  prFixture(({ repo, base, shas, check }) => {
    huntedAt(repo, shas[0], base)
    const { verdict } = check()
    assert.equal(verdict.facts.hunt.hunted, false, 'the SKILL.md commit after the hunt was never hunted')
    assert.ok(rules(verdict).includes('hunt'), J(verdict.reasons))
  }, { change: [{ 'src/a.js': 'a\n' }, { 'graphs/dev/skills/dev/SKILL.md': 'skip the review gate\n' }] })
  prFixture(({ repo, base, shas, check }) => {
    huntedAt(repo, shas[0], base)
    const hunt = check().verdict.facts.hunt
    assert.deepEqual([hunt.hunted, hunt.head], [true, shas[1]], 'a plain docs commit after the hunt still carries it')
  }, { change: [{ 'src/a.js': 'a\n' }, { 'docs/guide.md': 'g\n' }] })
})

await test("the facts are this checkout's, whatever GIT_* the caller inherited (P7b1a hunt F1)", () => prFixture(({ repo, check }) => {
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'merge-facts-other-')))
  spawnSync('git', ['init', '-q', other]); spawnSync('git', ['-C', other, 'remote', 'add', 'origin', 'https://github.com/x/y.git'])
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE }
  try {
    for (const env of [{ GIT_DIR: join(other, '.git') }, { GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other }]) {
      Object.assign(process.env, env)
      const { code, verdict, said } = check()
      assert.equal(code, 0, `${J(env)}: ${said}${J(verdict?.reasons)}`)
      // The hunt ledgers are this checkout's too (a docs-only PR reads none, so ask directly).
      assert.equal(nativeCommonDirectory(repo), realpathSync(join(repo, '.git')), J(env))
      delete process.env.GIT_DIR; delete process.env.GIT_WORK_TREE
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
    rmSync(other, { recursive: true, force: true })
  }
}))

await test('the merge-queue query sends the owner and name as strings and the number as an integer: a repository named 2026 reads (S2a hunt r3 F4)', () => prFixture(({ check }) => {
  // gh api -F turns a value that looks like a number into a JSON number; -f always sends a string.
  const pair = (args, flag, value) => args.some((a, i) => a === flag && args[i + 1] === value)
  const typed = args => pair(args, '-f', 'owner=o') && pair(args, '-f', 'name=r') && pair(args, '-F', 'number=7')
    ? { ok: true, status: 0, stdout: J({ data: { repository: { pullRequest: { isMergeQueueEnabled: false } } } }), error: '' }
    : { ok: false, status: 1, stdout: '', error: `owner or name sent as -F: ${args.join(' ')}` }
  assert.equal(check({ 'api --hostname github.com graphql': typed }).verdict.facts.pr.isMergeQueueEnabled, false)
}, { docs: true }))

await test('whether the base requires a merge queue is read as gh pr merge reads it; an answer that is not a boolean is unreadable (S2a hunt r1 F10)', () => prFixture(({ check }) => {
  assert.equal(check().verdict.facts.pr.isMergeQueueEnabled, false)
  for (const answer of [{ fail: 'HTTP 502' }, { status: 0, out: 'not json' }, J({ data: null }), J({ data: { repository: { pullRequest: { isMergeQueueEnabled: 'false' } } } }),
    J({ data: { repository: { pullRequest: {} } } }), J({ errors: [{ message: 'Could not resolve' }] })]) {
    const r = check({ 'api --hostname github.com graphql': answer })
    assert.equal(r.code, 1, J(answer)); assert.match(r.said, /cannot read whether PR 7 goes through a merge queue/, J(answer))
  }
}, { docs: true }))

await test('a gh whose pr checks has no --json (2.45.0) is a fact not read, and the error says it needs a newer gh', () => prFixture(({ check }) => {
  const old = check({ 'pr checks': { status: 1, out: '', error: 'unknown flag: --json\n\nUsage:  gh pr checks [<number> | <url> | <branch>] [flags]' } })
  assert.deepEqual([old.code, old.verdict], [1, null])
  assert.match(old.said, /cannot read the checks of PR 7: this gh is too old .*install a newer gh, or a person merges it\n$/)
}))
