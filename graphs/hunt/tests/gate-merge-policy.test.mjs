// gate-merge-policy.test.mjs - what the merge policy adds to the review gate (skills/bughunt/merge-guards.mjs,
// merge-policy P6): --admin and --auto are denied on every merge, and an agent never approves a plan. The gate does
// not read a merge's message: a PandaStack-Merged-By trailer changes none of its answers (P6c).
// Run by scripts/test-workflow.mjs. Every fixture is a real temp repo with a fake gh.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, chmodSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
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

// Every way of writing the trailer the earlier claim parsing (P6, P6b) had to read, and a body it denied.
const TRAILER_FORMS = head => [`--body '${CLAIM}'`, `-b '${CLAIM}'`, `'-sb${CLAIM}'`, '-t "PandaStack-Merged-By: x"', '--body-file body.txt', '-F missing.txt',
  `--body '$(printf PandaStack-Merged-By)'`, '--body "Adds `--dry-run`, $5"', `--match-head-commit ${head} --body '${CLAIM}'`]

await test('a trailer is not an authority: every merge gets the same answer with it or without it (P6c)', () => {
  prFixture(({ repo, head, decide }) => {
    writeFileSync(join(repo, 'body.txt'), `${CLAIM}\n`)
    for (const form of TRAILER_FORMS(head)) assert.equal(decide(`gh pr merge 7 --squash ${form}`), null, `docs-only PR: ${form}`)
    assert.equal(decide(`printf x > body.txt; gh pr merge 7 --squash --body-file body.txt`), null, 'a body file written in the same line')
  })
  prFixture(({ repo, head, decide }) => {
    writeFileSync(join(repo, 'body.txt'), `${CLAIM}\n`)
    const plain = decide('gh pr merge 7 --squash')
    assert.match(plain ?? 'allowed', /no finished \/bughunt covers PR #7/, 'an unhunted code PR is denied by the hunt rule')
    for (const form of TRAILER_FORMS(head)) assert.equal(decide(`gh pr merge 7 --squash ${form}`), plain, `code PR: ${form}`)
    assert.equal(decide(`cd src && gh pr merge 7 --squash -b '${CLAIM}'`), plain, 'from a subdirectory')
  }, { change: { 'src/a.js': 'a\n' } })
})

// P7b: the policy merge writes the trailer, as a label, in exactly one line of release-native.mjs; nothing else names it.
await test('no code outside the tests reads a PandaStack-Merged-By trailer; one line writes it (P6c, P7b, automerge-switch S2a)', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const files = spawnSync('git', ['ls-files', '-z', '--', '*.mjs', '*.js'], { cwd: root, env: ENV, encoding: 'utf8' }).stdout.split('\0').filter(Boolean)
  assert.ok(files.length > 100, `git ls-files listed ${files.length} files`)
  const naming = f => readFileSync(join(root, f), 'utf8').split('\n').filter(line => /merged-by/i.test(line) && !/^\s*\/\//.test(line))
  const WRITER = 'graphs/release/skills/release-pr/merge-record.mjs' // shared by /release-pr's policy-merge and the auto-merge verb
  const readers = files.filter(f => !/(^|\/)tests?\//.test(f) && !/\.test\.mjs$/.test(f) && f !== WRITER).filter(f => naming(f).length > 0)
  assert.deepEqual(readers, [])
  const written = naming(WRITER)
  assert.equal(written.length, 1, written.join('\n'))
  assert.match(written[0], /^  return `[^`]*\\n\\nPandaStack-Merged-By: \$\{by\}\\nPandaStack-Policy-Head: \$\{head\}\\n`$/)
})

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

// gh 2.89.0 (pflag v1.0.10) reads a bool flag with strconv.ParseBool, and the last occurrence wins: only these turn
// auto-merge off, and then gh merges nothing. Anything else is a merge request the full checks must judge (F5).
const DISABLE_TRUE = ['--disable-auto', '--disable-auto=true', '--disable-auto=1', '--disable-auto=t', '--disable-auto=T', '--disable-auto=TRUE',
  '--disable-auto=True', '--disable-auto=false --disable-auto']
const DISABLE_NOT_TRUE = ['--disable-auto=false', '--disable-auto=0', '--disable-auto=f', '--disable-auto=F', '--disable-auto=FALSE', '--disable-auto=no',
  '--disable-auto=', '--disable-auto=$X', '--disable-auto --disable-auto=false']

await test('the force denial runs before any early allow: --admin/--auto with any --disable-auto is denied (P6 hunt F5)', () => prFixture(({ decide }) => {
  for (const d of [...DISABLE_TRUE, ...DISABLE_NOT_TRUE]) for (const force of ['--admin', '--auto'])
    assert.match(decide(`gh pr merge 7 --squash ${force} ${d}`) ?? 'allowed', /--admin|--auto/, `${force} ${d}`)
}))

await test('--disable-auto skips the hunt rule only when it really turns auto-merge off (P6 hunt F5)', () => prFixture(({ decide }) => {
  const plain = decide('gh pr merge 7 --squash')
  assert.match(plain ?? 'allowed', /no finished \/bughunt covers PR #7/, 'an unhunted code PR is denied by the hunt rule')
  for (const d of DISABLE_TRUE) assert.equal(decide(`gh pr merge 7 ${d}`), null, `turns auto-merge off: ${d}`)
  for (const d of DISABLE_NOT_TRUE) assert.equal(decide(`gh pr merge 7 --squash ${d}`), plain, `asks for a merge: ${d}`)
}, { change: { 'src/a.js': 'a\n' } }))

// A script the gate cannot read (fed to a shell on its input, or nested past depth 5) is denied when its text names a
// plan approval, as it is for gh and push (P6 hunt F6). nest(s): s inside six levels of `bash -c '...'`.
const nest = s => { let c = s; for (let i = 0; i < 6; i += 1) c = `bash -c '${c.replace(/'/g, `'\\''`)}'`; return c }
const APPROVALS = ['node scripts/pandastack.mjs approve 1f2e', 'node /x/PandaStack/graphs/hunt/skills/bughunt/plan-approval.mjs approve 1f2e --repo .',
  'pandastack approve 1f2e', '/usr/local/bin/pandastack approve 1f2e']

await test('a script the gate cannot read is denied when it names a plan approval (P6 hunt F6)', () => prFixture(({ decide }) => {
  for (const a of APPROVALS) {
    for (const command of [`echo '${a}' | bash`, `printf '%s\\n' '${a}' | sh -s`, `echo '${a}' | zsh -`])
      assert.match(decide(command) ?? 'allowed', /a script fed to a shell on its input cannot be checked/, command)
    assert.match(decide(nest(a)) ?? 'allowed', /a command nested too deeply to check/, nest(a))
  }
  assert.ok(nest('true').split('bash -c').length === 7, 'nest builds six levels')
  for (const command of ["echo 'node scripts/pandastack.mjs request --plan p.md' | bash", "echo 'echo approve' | bash", "echo 'ls' | bash", nest('echo approve')])
    assert.equal(decide(command), null, command)
}))
