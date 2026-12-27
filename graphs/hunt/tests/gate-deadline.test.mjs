// The review gate always answers in time: a hook that runs past its host's limit is skipped, and the command runs.
import { test } from '../../../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decideWithin } from '../skills/bughunt/gate.mjs'

const HOOK = fileURLToPath(new URL('../skills/bughunt/gate.mjs', import.meta.url))
// main, and an unhunted branch feat with one code commit.
function fixture() {
  const repo = mkdtempSync(join(tmpdir(), 'gate-deadline-'))
  const git = (...args) => assert.equal(spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).status, 0, args.join(' '))
  git('init', '-q', '-b', 'main'); writeFileSync(join(repo, 'a.js'), '1\n'); git('add', '.'); git('commit', '-qm', 'base')
  git('switch', '-qc', 'feat'); writeFileSync(join(repo, 'a.js'), '2\n'); git('commit', '-qam', 'change')
  return { repo }
}

await test('the hook refuses in time when a ledger is a named pipe, live or archived', () => {
  const pipe = file => assert.equal(spawnSync('mkfifo', [file]).status, 0)
  for (const name of ['ledger.json', 'ledger-2026.json']) {
    const { repo } = fixture()
    mkdirSync(join(repo, '.git/bughunt/k'), { recursive: true }); pipe(join(repo, '.git/bughunt/k', name))
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh pr create --base main' }, cwd: repo }), encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' })
    assert.deepEqual([r.status, r.signal], [0, null], name)
    assert.match(r.stdout, /"permissionDecision":"deny".*A person decides/, name)
  }
})
await test('a check that does not finish, crashes or cannot start is refused, and one that finishes keeps its answer', () => {
  const { repo } = fixture(), ask = (command, limits) => decideWithin(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: repo }), limits)
  assert.equal(ask('git push origin feat', {}), '')
  assert.match(ask('gh pr create --base main', {}), /"deny".*no finished/)
  const script = text => { const f = join(repo, 'check.mjs'); writeFileSync(f, text); return f }
  assert.match(ask('gh pr create', { limitMs: 500, script: script('setInterval(() => {}, 1000)') }), /"deny".*did not finish/)
  assert.match(ask('gh pr create', { script: script('process.exit(1)') }), /"deny".*could not check/)
  assert.match(ask('gh pr create', { script: script('process.kill(process.pid, "SIGKILL")') }), /"deny".*could not check/)
  rmSync(join(repo, '.git/config')); assert.equal(spawnSync('mkfifo', [join(repo, '.git/config')]).status, 0)
  assert.match(ask('gh pr create --base main', { limitMs: 1500 }), /"deny".*did not finish/, 'git itself is blocked')
})
