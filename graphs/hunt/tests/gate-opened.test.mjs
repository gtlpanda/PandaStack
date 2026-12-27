// gate-opened.test.mjs - the review gate records an agent's allowed `gh pr create` (S2a hunt r2 F3): the record the
// auto-merge verb needs before it merges a PR under autoMerge "all". Only the hook's allow path writes it, and only
// Claude Code's input names its runtime. Run by scripts/test-workflow.mjs.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../skills/bughunt/git-env.mjs'
import { notOpenedByAgent, writeOpened } from '../skills/bughunt/opened-record.mjs'

const GATE = fileURLToPath(new URL('../skills/bughunt/gate.mjs', import.meta.url))
const CREATE = 'gh pr create --base main --head pr --title t --body b'

// A clone of https://github.com/o/r with origin/main and a branch pr whose change is `change` (docs: no hunt needed).
// hook(command, more) runs the gate as Claude Code does: the hook input on stdin, with a transcript in a Claude
// projects directory unless more.transcript says otherwise.
function fixture(work, { change = { 'docs/guide.md': 'g\n' } } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gate-opened-')))
  const repo = join(root, 'repo'), config = join(root, 'claude')
  const env = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  const commit = files => {
    for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), text) }
    git('add', '-A'); git('commit', '-q', '-m', 'c'); return git('rev-parse', 'HEAD')
  }
  try {
    mkdirSync(repo); mkdirSync(join(config, 'projects', 'p'), { recursive: true })
    const transcript = join(config, 'projects', 'p', 's.jsonl')
    writeFileSync(transcript, '')
    git('init', '-q', '-b', 'main'); git('remote', 'add', 'origin', 'https://github.com/o/r.git')
    const base = commit({ 'README.md': '# r\n' })
    git('update-ref', 'refs/remotes/origin/main', base)
    git('switch', '-qc', 'pr')
    const head = commit(change)
    const hook = (command, more = {}) => {
      const input = { tool_name: 'Bash', tool_input: { command }, cwd: repo, hook_event_name: 'PreToolUse', transcript_path: 'transcript' in more ? more.transcript : transcript }
      const r = spawnSync(process.execPath, [GATE], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: config, PANDASTACK_REVIEW_GATE: '1', ...more.env } })
      assert.equal(r.status, 0, r.stderr)
      return r.stdout === '' ? null : JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason
    }
    const recordFile = join(repo, '.git', 'pandastack', 'opened', 'github.com', 'o', 'r', 'pr.json')
    const record = () => (existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, 'utf8')) : null)
    work({ root, repo, git, commit, base, head, hook, record, recordFile })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('an allowed gh pr create from Claude Code records the branch, its head, this clone and the runtime', () => fixture(({ repo, head, hook, record }) => {
  assert.equal(hook(CREATE), null, 'allowed: a docs-only change needs no hunt')
  const r = record()
  assert.deepEqual({ ...r, at: 'x' }, { v: 1, branch: 'pr', heads: [head], at: 'x', clone: realpathSync(join(repo, '.git')), runtime: 'claude' })
  assert.equal(new Date(r.at).toISOString(), r.at)
}))

await test('a hook input that names no Claude Code transcript is recorded as runtime unknown (Codex runs the same gate)', () => fixture(({ root, hook, record }) => {
  const elsewhere = join(root, 'rollout.jsonl')
  writeFileSync(elsewhere, '')
  for (const transcript of [elsewhere, null, 7, join(root, 'missing.jsonl')]) {
    assert.equal(hook(CREATE, { transcript }), null)
    assert.equal(record().runtime, 'unknown', String(transcript))
  }
}))

await test('no record unless the gate allowed a real gh pr create: denied, dry run, web, the gate off, another command', () => fixture(({ hook, record }) => {
  for (const command of [`${CREATE} --dry-run`, `${CREATE} --web`, 'gh pr view 7', 'gh pr list']) {
    assert.equal(hook(command), null, command); assert.equal(record(), null, command)
  }
  assert.equal(hook(CREATE, { env: { PANDASTACK_REVIEW_GATE: '0' } }), null); assert.equal(record(), null, 'the gate off records nothing')
}))

await test('a gh pr create the gate denies records nothing', () => fixture(({ hook, record }) => {
  assert.match(hook(CREATE), /no finished \/bughunt covers pr/)
  assert.equal(record(), null)
}, { change: { 'src/app.mjs': 'export const x = 1\n' } }))

await test('a command the gate denies records nothing, even when its gh pr create alone was allowed', () => fixture(({ hook, record }) => {
  assert.match(hook(`${CREATE} && git push origin HEAD:main`), /default branch|main/)
  assert.equal(record(), null, 'the command never ran')
}))

await test('a later allowed create for the same branch replaces the record with the new head', () => fixture(({ commit, hook, record }) => {
  assert.equal(hook(CREATE), null)
  const next = commit({ 'docs/more.md': 'm\n' })
  assert.equal(hook(CREATE), null)
  assert.deepEqual(record().heads, [next])
}))

await test('a recorded head counts when it is the PR head or under it, and not yet in the base; never when the base holds it', () => fixture(({ repo, git, commit, base, head }) => {
  const later = commit({ 'docs/later.md': 'l\n' }) // the agent pushed more after opening the PR at head
  const at = (heads, prHead, baseOid) => {
    writeOpened(repo, { repoId: 'github.com/o/r', branch: 'pr', heads, runtime: 'claude' })
    return notOpenedByAgent(repo, { authority: 'github.com', owner: 'o', name: 'r', branch: 'pr', head: prHead, baseOid })
  }
  assert.equal(at([head], later, base), null, 'opened at head, now at a later head')
  assert.equal(at([later], later, base), null)
  assert.match(at([base], later, base), /already in the base/, 'a head the base holds proves nothing about this PR')
  // The PR merged (the base now holds head and later); a new PR from the same branch name, at a new head.
  const merged = later
  git('switch', '-q', 'pr'); const reused = commit({ 'docs/again.md': 'a\n' })
  assert.match(at([head], reused, merged), /already in the base/)
  assert.match(at([later], reused, merged), /already in the base/)
  for (const baseOid of [undefined, null, 'x', 'f'.repeat(40)]) assert.notEqual(at([head], later, baseOid), null, `base ${baseOid}: never a pass`)
}))
