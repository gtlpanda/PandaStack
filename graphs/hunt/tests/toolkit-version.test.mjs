// A native hunt saves which PandaStack commit it ran with, so that a later count can tell the runs that had a fix from
// those that did not. What cannot be known is saved as null, never guessed.
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { toolkitVersion } from '../skills/bughunt/toolkit-version.mjs'

const gitIn = repo => (...argv) => {
  const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...argv], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}
function inFolder(fn) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'toolkit-version-')))
  try { return fn(root) } finally { rmSync(root, { recursive: true, force: true }) }
}
function toolkitIn(root) {
  const dir = join(root, 'toolkit'), git = gitIn(dir), file = join(dir, 'tool.mjs')
  mkdirSync(dir)
  git('init', '-q', '--template=', '-b', 'main')
  writeFileSync(file, 'one\n')
  git('add', '-A'); git('commit', '-qm', 'one')
  return { dir, git, file, head: git('rev-parse', 'HEAD') }
}

const later = () => Date.now() + 60_000

await test('the toolkit is its commit, and whether tracked files differ from it', () => inFolder(root => {
  const { dir, git, file, head } = toolkitIn(root)
  assert.deepEqual(toolkitVersion(dir, later()), { commit: head, localEdits: false })
  writeFileSync(join(dir, 'notes.txt'), 'untracked')
  assert.deepEqual(toolkitVersion(dir, later()), { commit: head, localEdits: false }, 'an untracked file is no edit of the toolkit')
  writeFileSync(file, 'two\n')
  assert.deepEqual(toolkitVersion(dir, later()), { commit: head, localEdits: true })
  git('add', 'tool.mjs')
  assert.deepEqual(toolkitVersion(dir, later()), { commit: head, localEdits: true }, 'a staged edit')
  git('worktree', 'add', '-q', '--detach', join(root, 'linked'))
  assert.deepEqual(toolkitVersion(join(root, 'linked'), later()), { commit: head, localEdits: false }, 'a linked worktree is a checkout')
}))

await test('a toolkit that moved after the process started is unknown, also when it moved back', () => inFolder(root => {
  const { dir, git, file, head } = toolkitIn(root)
  // Git saves whole seconds: these times say when HEAD moved, without waiting.
  const at = (seconds, ...argv) => {
    process.env.GIT_COMMITTER_DATE = `${seconds} +0000`
    try { git(...argv) } finally { delete process.env.GIT_COMMITTER_DATE }
  }
  const now = Math.floor(Date.now() / 1000)
  writeFileSync(file, 'two\n')
  at(now + 100, 'commit', '-qam', 'two')
  const second = git('rev-parse', 'HEAD')
  assert.equal(toolkitVersion(dir, (now + 99) * 1000), null, 'updated during the run: its steps read other instructions')
  assert.deepEqual(toolkitVersion(dir, (now + 101) * 1000), { commit: second, localEdits: false }, 'updated before the start')
  assert.equal(toolkitVersion(dir, (now + 100) * 1000 + 999), null, 'the same second: Git does not say which came first')
  at(now + 200, 'reset', '-q', '--hard', head)
  assert.equal(toolkitVersion(dir, (now + 150) * 1000), null)
  at(now + 300, 'reset', '-q', '--hard', second)
  assert.equal(toolkitVersion(dir, (now + 150) * 1000), null, 'the same commit as at the start, but not all the time')
  writeFileSync(join(dir, '.git/refs/heads/main'), head + '\n')
  assert.equal(toolkitVersion(dir, (now + 400) * 1000), null, 'it moved without an entry')
  rmSync(join(dir, '.git/logs'), { recursive: true })
  assert.equal(toolkitVersion(dir, (now + 400) * 1000), null, 'no record of when it moved')
}))

await test('a toolkit that is no checkout of its own is unknown, also inside another repository', () => inFolder(root => {
  const { dir } = toolkitIn(root), copy = join(dir, 'vendor/toolkit'), empty = join(root, 'empty')
  for (const folder of [copy, join(root, 'plain'), empty, join(root, 'broken')]) mkdirSync(folder, { recursive: true })
  assert.equal(toolkitVersion(copy, later()), null, 'the commit of the repository around it says nothing about it')
  assert.equal(toolkitVersion(join(root, 'plain'), later()), null)
  gitIn(empty)('init', '-q', '--template=')
  assert.equal(toolkitVersion(empty, later()), null, 'no commit yet')
  writeFileSync(join(root, 'broken/.git'), 'gitdir: /nowhere\n')
  assert.equal(toolkitVersion(join(root, 'broken'), later()), null)
}))

await test('Git that fails or hangs is asked once and holds the hunt up for seconds at most; the toolkit is never written', () => inFolder(root => {
  const { dir, file, head } = toolkitIn(root), bin = join(root, 'bin'), calls = join(root, 'calls'), index = join(dir, '.git/index')
  const before = readFileSync(index)
  utimesSync(file, new Date(), new Date(Date.now() + 60_000)) // makes an ordinary `git status` write the index
  assert.deepEqual(toolkitVersion(dir, later()), { commit: head, localEdits: false })
  assert.deepEqual(readFileSync(index), before)

  mkdirSync(bin)
  const path = process.env.PATH
  for (const [name, ends] of [['fails', 'exit 128'], ['hangs', 'exec sleep 60']]) {
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho x >> '${calls}'\n${ends}\n`)
    chmodSync(join(bin, 'git'), 0o755)
    rmSync(calls, { force: true })
    const start = Date.now()
    process.env.PATH = `${bin}:${path}`
    try { assert.equal(toolkitVersion(dir, later()), null, name) } finally { process.env.PATH = path }
    assert.equal(readFileSync(calls, 'utf8'), 'x\n', `${name}: one call`)
    assert.ok(Date.now() - start < 12_000, name)
  }
}))

// Run from a copy of this toolkit, in a process of its own: a hunt whose first step runs `during` and fails, which ends it.
const HUNT = `
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runNativeHunt } from './graphs/hunt/skills/bughunt/native-runner.mjs'
import { prepareHunt } from './graphs/hunt/skills/bughunt/land.mjs'
import { DEFAULTS } from './graphs/autobuild/tool/lib/config.mjs'
const [repo, ...during] = process.argv.slice(2)
const { stateDir, branch } = prepareHunt({ repo, target: 'feature', base: 'main', stamp: 'test' })
const processRunner = async (bin, argv, opts) => {
  if (during.length) spawnSync('git', during)
  writeFileSync(opts.logFile, '{"type":"turn.failed","error":{"message":"scripted"}}\\n')
  writeFileSync(opts.logFile + '.stderr', '')
  return 1
}
await runNativeHunt({ repo, tree: join(stateDir, 'tree'), stateDir, mode: 'discover', fixBranch: branch, processRunner,
  config: { ...structuredClone(DEFAULTS), root: repo, codexBin: 'scripted-codex', backend: 'codex' }, isolationProbe: () => ({ pidns: true }) })
console.log(stateDir)
`
await test('a native hunt saves the toolkit it ran with, and null when that was updated under it', () => inFolder(root => {
  const kit = join(root, 'kit'), repo = join(root, 'repo'), kitGit = gitIn(kit), git = gitIn(repo)
  // Tracked files only: other tests make and remove folders in this checkout while this one runs.
  for (const name of spawnSync('git', ['-C', REPO, 'ls-files', '-z'], { encoding: 'utf8' }).stdout.split('\0').filter(Boolean)) {
    if (!existsSync(join(REPO, name))) continue
    mkdirSync(dirname(join(kit, name)), { recursive: true })
    cpSync(join(REPO, name), join(kit, name), { verbatimSymlinks: true })
  }
  writeFileSync(join(kit, 'hunt.mjs'), HUNT)
  kitGit('init', '-q', '--template='); kitGit('add', '-A')
  process.env.GIT_COMMITTER_DATE = `${Math.floor(Date.now() / 1000) - 100} +0000` // in place well before the hunt starts
  try { kitGit('commit', '-qm', 'kit') } finally { delete process.env.GIT_COMMITTER_DATE }
  mkdirSync(repo)
  git('init', '-q', '--template=', '-b', 'main')
  writeFileSync(join(repo, 'a.mjs'), 'export const a = 1\n'); git('add', '-A'); git('commit', '-qm', 'base')
  git('switch', '-qc', 'feature')
  writeFileSync(join(repo, 'a.mjs'), 'export const a = 2\n'); git('commit', '-qam', 'change')
  const saved = (...during) => {
    const ran = spawnSync(process.execPath, ['hunt.mjs', repo, ...during], { cwd: kit, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) + 100} +0000` } })
    assert.equal(ran.status, 0, ran.stderr)
    const runs = join(ran.stdout.trim().split('\n').pop(), 'native'), [newest] = readdirSync(runs).sort().reverse()
    const result = JSON.parse(readFileSync(join(runs, newest, 'result.json'), 'utf8'))
    assert.equal(Object.hasOwn(result, 'toolkit'), true)
    return result.toolkit
  }
  const head = kitGit('rev-parse', 'HEAD')
  assert.deepEqual(saved(), { commit: head, localEdits: false })
  assert.equal(saved('-C', kit, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'update'), null)
}))
