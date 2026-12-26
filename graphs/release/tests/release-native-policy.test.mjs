// release-native-policy.test.mjs - the Codex release CLI's merge-policy approval (skills/release-pr/release-native.mjs,
// merge-policy P7a): `approve` with policy:true records { pr, head, base, by: 'policy' } only when the merge policy finds
// the PR eligible at that exact head and base; a person's approval is unchanged; `land` does not yet merge a policy
// approval (release-flow.js passes no merge body until P7b), so it refuses one before any leaf.
// Run by scripts/test-workflow.mjs. Every fixture is a real temp repo with a fake gh on PATH.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync, chmodSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../../hunt/skills/bughunt/git-env.mjs'

const CLI = fileURLToPath(new URL('../skills/release-pr/release-native.mjs', import.meta.url))
const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const J = JSON.stringify

// PR 7 (branch pr into dev; main, the default branch, is production) changes only docs/guide.md, so it is eligible
// when gh answers as `replies` says. The last `ready` stage reported this head and base.
function fixture(work) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'release-native-policy-')))
  const repo = join(root, 'repo'), bin = join(root, 'bin')
  mkdirSync(repo); mkdirSync(bin)
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  const commit = files => {
    for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text) }
    git('add', '-A'); git('commit', '-q', '-m', 'change'); return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '-q', '-b', 'main')
    const base = commit({ 'CLAUDE.md': '# P\n\n## Deploy Configuration\nmerge_method: squash\n' })
    git('update-ref', 'refs/remotes/origin/dev', base)
    git('update-ref', 'refs/remotes/origin/main', base)
    git('switch', '-qc', 'pr')
    const head = commit({ 'docs/guide.md': 'g\n' })
    const stateDir = join(repo, '.git', 'harness-release', '7')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'ledger.json'), J({ stage: 'ready', status: 'ready-to-merge', pr: 7, head, base: 'dev' }))
    const replies = {
      'pr view 7 --json number': J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'dev', baseRefOid: base }),
      'pr view 7 --json headRefOid': J({ headRefOid: head }),
      'repo view': J({ defaultBranchRef: { name: 'main' } }),
      api: J({ contexts: ['test'], checks: [] }),
      'pr checks': J([{ name: 'test', bucket: 'pass' }]),
    }
    // cli(verb, args, answers): runs the CLI with a fake gh that knows `answers` on top of the replies (null: gh fails).
    const cli = (verb, args, answers = {}) => {
      writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node\nconst all = ${J({ ...replies, ...answers })}\nconst line = process.argv.slice(2).join(' ')\n` +
        `const key = Object.keys(all).find(k => line.startsWith(k))\nif (key === undefined || all[key] === null) { process.stderr.write('no answer for ' + line); process.exit(1) }\n` +
        `process.stdout.write(all[key])\n`)
      chmodSync(join(bin, 'gh'), 0o755)
      const file = join(root, 'args.json')
      writeFileSync(file, J({ repo, pr: 7, ...args }))
      const r = spawnSync(process.execPath, [CLI, verb, '--args-file', file], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_REPO: '' } })
      return { exit: r.status, stdout: r.stdout, error: r.stderr ? JSON.parse(r.stderr).error : null }
    }
    const approval = () => (existsSync(join(stateDir, 'approval.json')) ? JSON.parse(readFileSync(join(stateDir, 'approval.json'), 'utf8')) : null)
    work({ root, repo, head, base, cli, approval, stateDir })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('approve with policy:true records a policy approval only when the PR is eligible at that head (P7a)', () => fixture(({ head, cli, approval }) => {
  const ok = cli('approve', { head, base: 'dev', policy: true })
  assert.equal(ok.exit, 0, ok.error)
  assert.deepEqual(JSON.parse(ok.stdout), { approved: true, head, by: 'policy' })
  assert.deepEqual(approval(), { pr: 7, head, base: 'dev', by: 'policy' })
}))

await test('approve with policy:true saves nothing when the policy refuses or cannot read its facts (P7a)', () => fixture(({ head, base, cli, approval }) => {
  for (const [answers, error, exit] of [
    [{ 'pr checks': J([{ name: 'test', bucket: 'pending' }]) }, 'NOT_ELIGIBLE', 2],
    [{ 'pr view 7 --json number': J({ number: 7, state: 'OPEN', isDraft: true, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'dev', baseRefOid: base }) }, 'NOT_ELIGIBLE', 2],
    [{ 'repo view': J({ defaultBranchRef: { name: 'dev' } }) }, 'NOT_ELIGIBLE', 2], // dev is now the production branch
    [{ 'pr view 7 --json number': null }, 'POLICY_UNREADABLE', 3],
    [{ api: null }, 'POLICY_UNREADABLE', 3],
  ]) {
    const r = cli('approve', { head, base: 'dev', policy: true }, answers)
    assert.deepEqual([r.exit, r.error, r.stdout], [exit, error, ''], J(answers))
    assert.equal(approval(), null, J(answers))
  }
}))

await test('a policy approval is for the head and base GitHub reports now, as well as the last reading (P7a)', () => fixture(({ head, base, cli, approval }) => {
  // GitHub now reports another head (the base commit, so it is in the clone), or another base.
  const moved = { 'pr view 7 --json number': J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: base, baseRefName: 'dev', baseRefOid: base }), 'pr view 7 --json headRefOid': J({ headRefOid: base }) }
  assert.deepEqual([cli('approve', { head, base: 'dev', policy: true }, moved).error, approval()], ['HEAD_MISMATCH', null])
  const rebased = { 'pr view 7 --json number': J({ number: 7, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'main', baseRefOid: base }) }
  assert.deepEqual([cli('approve', { head, base: 'dev', policy: true }, rebased).error, approval()], ['HEAD_MISMATCH', null])
  // The ledger's own checks come first, exactly as for a person.
  assert.equal(cli('approve', { head: 'e'.repeat(40), base: 'dev', policy: true }).error, 'HEAD_MISMATCH')
  assert.equal(cli('approve', { head, base: 'main', policy: true }).error, 'HEAD_MISMATCH')
}))

await test('policy must be true and needs the full 40-hex head; a person approval is unchanged (P7a)', () => fixture(({ head, cli, approval }) => {
  for (const args of [{ head, base: 'dev', policy: false }, { head, base: 'dev', policy: 'yes' }, { head, base: 'dev', policy: 1 }, { head: head.slice(0, 12), base: 'dev', policy: true }]) {
    assert.deepEqual([cli('approve', args).exit, cli('approve', args).error], [1, 'INVALID_ARGS'], J(args))
  }
  assert.equal(approval(), null)
  const person = cli('approve', { head, base: 'dev' }, { 'pr view 7 --json number': null })
  assert.equal(person.exit, 0, 'a person approval never asks the policy (gh would fail here)')
  assert.deepEqual(approval(), { pr: 7, head, base: 'dev' })
}))

await test('land refuses a policy approval before any leaf until release-flow passes the merge body (P7a)', () => fixture(({ root, head, cli, approval }) => {
  assert.equal(cli('approve', { head, base: 'dev', policy: true }).exit, 0)
  const host = { installationRoot: root, codexBin: join(root, 'no-codex'), env: {}, timeoutMs: 60000 }
  const r = cli('land', host)
  assert.deepEqual([r.exit, r.error], [2, 'POLICY_MERGE_NOT_WIRED'])
  assert.deepEqual(approval(), { pr: 7, head, base: 'dev', by: 'policy' }, 'the approval is kept')
  assert.equal(existsSync(join(root, 'repo', '.git', 'harness-release', '7', 'merge-attempt.json')), false, 'no merge was attempted')
}))
