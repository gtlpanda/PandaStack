// The review gate always answers in time: a hook that runs past its host's limit is skipped, and the command runs.
import { test } from '../../../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decideWithin } from '../skills/bughunt/gate.mjs'

delete process.env.PANDASTACK_REVIEW_GATE // these tests need the gate on, whatever the developer's own session has
const HOOK = fileURLToPath(new URL('../skills/bughunt/gate.mjs', import.meta.url))
// Runs `use` in a repository with main and an unhunted branch feat with one code commit, then removes it.
async function withRepo(use) {
  const repo = mkdtempSync(join(tmpdir(), 'gate-deadline-'))
  try { makeBranch(repo); await use(repo) } finally { rmSync(repo, { recursive: true, force: true }) }
}
function makeBranch(repo) {
  const git = (...args) => assert.equal(spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).status, 0, args.join(' '))
  git('init', '-q', '-b', 'main'); writeFileSync(join(repo, 'a.js'), '1\n'); git('add', '.'); git('commit', '-qm', 'base')
  git('switch', '-qc', 'feat'); writeFileSync(join(repo, 'a.js'), '2\n'); git('commit', '-qam', 'change')
}
const input = (repo, command) => JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: repo })
const pipe = file => { rmSync(file, { force: true }); assert.equal(spawnSync('mkfifo', [file]).status, 0) }

await test('the hook refuses in time when a ledger is a named pipe, live or archived', async () => {
  for (const name of ['ledger.json', 'ledger-2026.json']) await withRepo(repo => {
    mkdirSync(join(repo, '.git/bughunt/k'), { recursive: true }); pipe(join(repo, '.git/bughunt/k', name))
    const r = spawnSync(process.execPath, [HOOK], { input: input(repo, 'gh pr create --base main'), encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' })
    assert.deepEqual([r.status, r.signal], [0, null], name)
    assert.match(r.stdout, /"permissionDecision":"deny".*A person decides/, name)
  })
})
await test('a check that does not finish, crashes or cannot start is refused, and one that finishes keeps its answer', () => withRepo(repo => {
  const ask = (command, limits) => decideWithin(input(repo, command), limits)
  assert.equal(ask('git push origin feat', {}), '')
  assert.match(ask('gh pr create --base main', {}), /"deny".*no finished/)
  const script = text => { const f = join(repo, 'check.mjs'); writeFileSync(f, text); return f }
  assert.match(ask('gh pr create', { limitMs: 500, script: script('setInterval(() => {}, 1000)') }), /"deny".*did not finish/)
  assert.match(ask('gh pr create', { script: script('process.exit(1)') }), /"deny".*could not check/)
  assert.match(ask('gh pr create', { script: script('process.kill(process.pid, "SIGKILL")') }), /"deny".*could not check/)
  pipe(join(repo, '.git/config'))
  assert.match(ask('gh pr create --base main', { limitMs: 1500 }), /"deny".*did not finish/, 'git itself is blocked')
}))
await test('the off switch allows a command even when no check can be started; without it that command is refused', () => withRepo(repo => {
  const noProcesses = "import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module'; cp.spawnSync = () => ({ status: null, error: Object.assign(new Error('spawn'), { code: 'EAGAIN' }) }); syncBuiltinESMExports()"
  const hook = off => spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(noProcesses)}`, HOOK],
    { input: input(repo, 'git status'), encoding: 'utf8', env: { ...process.env, PANDASTACK_REVIEW_GATE: off } })
  for (const on of ['', '1', 'false']) assert.match(hook(on).stdout, /"deny".*EAGAIN/, `"${on}" is not the off switch`)
  const off = hook('0')
  assert.deepEqual([off.status, off.stdout, off.stderr], [0, '', ''])
}))
await test('the gate still answers when Node lets it start no thread, and refuses when Node lets it start no process', () => withRepo(repo => {
  const hook = (command, options) => {
    const r = spawnSync(process.execPath, [HOOK], { input: input(repo, command), encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: options } })
    assert.equal(r.status, 0, `the host runs the command after any other exit: ${r.stderr}`)
    return r.stdout
  }
  const brokenThread = "import t from 'node:worker_threads'; import { EventEmitter } from 'node:events'; import { syncBuiltinESMExports } from 'node:module'; t.Worker = class extends EventEmitter { constructor() { super(); setImmediate(() => this.emit('error', new Error('no thread'))) } unref() {} }; syncBuiltinESMExports()"
  for (const noThread of ['--permission --allow-fs-read=* --allow-child-process', `--import data:text/javascript,${encodeURIComponent(brokenThread)}`]) {
    assert.equal(hook('git status', noThread), '', noThread)
    assert.match(hook('gh pr create --base main', noThread), /"deny".*no finished/, noThread)
  }
  for (const command of ['git status', 'gh pr create --base main']) assert.match(hook(command, '--permission --allow-fs-read=*'), /"deny".*could not start .*ERR_ACCESS_DENIED.*PANDASTACK_REVIEW_GATE=0/)
}))
await test('a hook that is cancelled leaves neither its check nor the git it waits for', () => withRepo(async repo => {
  const table = () => spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat='], { encoding: 'utf8' }).stdout.trim().split('\n').map(line => line.trim().split(/\s+/))
  const until = async (what, look) => {
    for (const end = Date.now() + 10_000; Date.now() < end; await new Promise(done => setTimeout(done, 50))) { const found = look(); if (found) return found }
    assert.fail(`${what} within 10 s`)
  }
  pipe(join(repo, '.git/config'))
  for (const [signal, whole] of [['SIGTERM', true], ['SIGKILL', false]]) { // a launcher that stops the group, and one that stops the hook alone
    const hook = spawn(process.execPath, [HOOK], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] })
    hook.stdin.end(input(repo, 'gh pr create --base main'))
    let check
    try {
      check = await until('the check starts git', () => {
        const rows = table(), [pid] = rows.find(([, parent]) => Number(parent) === hook.pid) ?? []
        return pid && rows.some(([, parent]) => parent === pid) && Number(pid)
      })
      process.kill(whole ? -hook.pid : hook.pid, signal)
      await until('the check and its git are gone', () => !table().some(([, , group, state]) => Number(group) === check && !state.startsWith('Z')))
    } finally { for (const group of [hook.pid, check]) if (group) { try { process.kill(-group, 'SIGKILL') } catch { /* gone */ } } }
  }
}))
