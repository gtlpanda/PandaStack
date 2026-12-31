// Managed tracking compares folders by identity, so no other spelling of a path leads into a working tree.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from '../scripts/workflow-harness.mjs'
import { foldsCase, NO_RUN_RECORDS } from './run-store-test-support.mjs'
import { withTrackedRun, currentRunId } from '../core/skills/run-records/tracking.mjs'
import { createRunStore } from '../core/skills/run-records/store.mjs'

const warning = 'PandaStack: run tracking unavailable; execution continues.\n'
const unidentified = 'PandaStack: run tracking unavailable (cannot identify the store folder); execution continues.\n'

async function fixture(work) {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'run-identity-')))
  const repo = join(base, 'project'), runnerRoot = join(base, 'runner'), external = join(base, 'external')
  for (const folder of [repo, runnerRoot, external]) fs.mkdirSync(folder)
  execFileSync('git', ['-C', repo, 'init', '-q'])
  const previous = process.env.PANDASTACK_RUNS_DIR
  delete process.env.PANDASTACK_RUNS_DIR
  try { await work({ base, repo, runnerRoot, external }) } finally {
    if (previous !== undefined) process.env.PANDASTACK_RUNS_DIR = previous
    fs.rmSync(base, { recursive: true, force: true })
  }
}

// The work always runs once with its own result. Returns whether it was recorded, and the warnings.
async function tracked({ repo, runnerRoot }, storeDir, runId = 'run-1') {
  const write = process.stderr.write
  let warnings = '', calls = 0, id
  process.stderr.write = text => { warnings += String(text); return true }
  try {
    assert.equal(await withTrackedRun({ workflow: 'autobuild', backend: 'codex', settings: {}, repo, runnerRoot, storeDir, runId },
      async () => { calls++; id = currentRunId(); return 17 }), 17)
  } finally { process.stderr.write = write }
  assert.equal(calls, 1)
  return { recorded: id !== null, warnings }
}
const recorded = { recorded: true, warnings: '' }
const refused = { recorded: false, warnings: warning }

async function withFs(changes, work) {
  const saved = Object.fromEntries(Object.keys(changes).map(name => [name, fs[name]]))
  try {
    for (const [name, change] of Object.entries(changes)) fs[name] = change(saved[name])
    syncBuiltinESMExports()
    return await work()
  } finally { Object.assign(fs, saved); syncBuiltinESMExports() }
}
// Changes what the file system reports about a folder: ino, dev or an error.
const reporting = answer => ({
  statSync: stat => (path, options) => {
    const stats = stat(path, options), change = answer(String(path), stats)
    if (change instanceof Error) throw change
    for (const [key, value] of Object.entries(change ?? {})) stats[key] = options?.bigint ? value : Number(value)
    return stats
  },
})

// Real on a volume that ignores letter case, as most macOS volumes do. Elsewhere the lookups are imitated: like
// macOS, realpathSync then keeps the spelling it was given.
const { mkdtempSync, readdirSync } = fs
const folds = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'run-identity-folds-'))
  try { return foldsCase(probe) } finally { fs.rmSync(probe, { recursive: true, force: true }) }
})()
const NO_FOLDING = NO_RUN_RECORDS || (process.platform === 'darwin' && !folds && 'the temp volume keeps letter case apart')
function stored(path) {
  if (typeof path !== 'string') return path
  const [, anchor, rest] = /^(\/proc\/self\/fd\/\d+|)(\/.*)?$/s.exec(path)
  return (rest ?? '').split('/').filter(Boolean).reduce((at, part) => {
    let names = []
    try { names = readdirSync(at || '/') } catch {}
    return `${at}/${names.includes(part) ? part : names.find(name => name.toLowerCase() === part.toLowerCase()) ?? part}`
  }, anchor) || '/'
}
const lookup = real => (path, ...rest) => real(stored(path), ...rest)
const folding = work => folds ? work() : withFs({
  lstatSync: lookup, statSync: lookup, openSync: lookup, mkdirSync: lookup,
  realpathSync: real => path => {
    const found = real(stored(path))
    return found.toLowerCase() === String(path).toLowerCase() ? path : found
  },
}, work)

await test('another spelling of the project or the runner folder is refused before anything is made', { skip: NO_FOLDING }, () => fixture(o => folding(async () => {
  fs.mkdirSync(join(o.repo, 'sub'))
  const before = [fs.readdirSync(o.repo), fs.readdirSync(o.runnerRoot)]
  const PROJECT = join(o.base, 'PROJECT'), RUNNER = join(o.base, 'Runner')
  for (const storeDir of [PROJECT, join(PROJECT, 'records'), join(PROJECT, 'SUB', 'new', 'records'), join(RUNNER, 'records'),
    join(PROJECT, '.git', 'pandastack-runs-other'), join(PROJECT, '.git')]) {
    assert.deepEqual(await tracked(o, storeDir), refused, storeDir)
  }
  assert.deepEqual([fs.readdirSync(o.repo), fs.readdirSync(o.runnerRoot)], before)
  assert.deepEqual(await tracked(o, join(o.base, 'EXTERNAL', 'records')), recorded)
  assert.deepEqual(fs.readdirSync(join(o.external, 'records')).sort(), ['events', 'runs'])
})))

await test('another spelling of the allowed Git metadata folder is still allowed', { skip: NO_FOLDING }, () => fixture(o => folding(async () => {
  const PROJECT = join(o.base, 'PROJECT'), allowed = join(o.repo, '.git', 'pandastack-runs')
  // Not made yet, its own name must be exact: nothing shows which folder another spelling would become.
  assert.deepEqual(await tracked(o, join(o.repo, '.git', 'PANDASTACK-RUNS')), refused)
  assert.equal(fs.existsSync(allowed), false)
  assert.deepEqual(await tracked(o, join(PROJECT, '.git', 'pandastack-runs'), 'one'), recorded)
  assert.deepEqual(await tracked(o, join(PROJECT, '.GIT', 'PANDASTACK-RUNS'), 'two'), recorded)
  assert.deepEqual(await tracked(o, join(o.repo, '.git', 'Pandastack-Runs', 'child'), 'three'), recorded)
  assert.deepEqual(createRunStore(allowed).listRuns().map(run => run.id), ['one', 'two'])
  assert.deepEqual(createRunStore(join(allowed, 'child')).listRuns().map(run => run.id), ['three'])
  assert.deepEqual(fs.readdirSync(join(o.repo, '.git')).filter(name => /runs/i.test(name)), ['pandastack-runs'])
})))

await test('a store that turns out to be the project once it is made gets no record', { skip: NO_RUN_RECORDS }, () => fixture(async o => {
  const storeDir = join(o.external, 'records'), project = fs.statSync(o.repo, { bigint: true })
  await withFs(reporting(path => path === storeDir ? { dev: project.dev, ino: project.ino } : null), async () => {
    assert.deepEqual(await tracked(o, storeDir), refused)
  })
  assert.deepEqual(fs.readdirSync(storeDir), [], 'made, checked again, and left empty')
}))

await test('the path check still refuses when the identities differ', () => fixture(async o => {
  let next = 1n
  await withFs(reporting(() => ({ ino: next++ })), async () => {
    for (const storeDir of [o.repo, join(o.repo, 'records'), join(o.runnerRoot, 'records')]) {
      assert.deepEqual(await tracked(o, storeDir), refused, storeDir)
    }
  })
  assert.deepEqual([fs.readdirSync(o.repo), fs.readdirSync(o.runnerRoot)], [['.git'], []])
}))

await test('identities that differ only past the safe integer range stay different', { skip: NO_RUN_RECORDS }, () => fixture(async o => {
  const big = 2n ** 60n
  assert.equal(Number(big), Number(big + 1n))
  const numbers = other => reporting(path => path === o.repo ? { dev: 7n, ino: big } : path === o.external ? { dev: 7n, ino: other } : null)
  await withFs(numbers(big), async () => assert.deepEqual(await tracked(o, join(o.external, 'records')), refused))
  await withFs(numbers(big + 1n), async () => assert.deepEqual(await tracked(o, join(o.external, 'records')), recorded))
}))

await test('a folder whose identity cannot be read is refused with the reason, never compared as text', () => fixture(async o => {
  const storeDir = join(o.external, 'records'), denied = code => Object.assign(Error('PRIVATE'), { code })
  const only = (folder, answer) => reporting((path, stats) => path === folder && typeof stats.ino === 'bigint' ? answer : null)
  for (const folder of [o.external, dirname(o.base), '/', o.repo, o.runnerRoot, join(o.repo, '.git')]) {
    // The nearest folder may still be missing. One above an existing folder cannot be.
    const gone = folder === o.external ? [] : [denied('ENOENT')]
    for (const answer of [{ ino: 0n }, denied('EACCES'), denied('EIO'), ...gone]) {
      await withFs(only(folder, answer), async () => {
        assert.deepEqual(await tracked(o, storeDir), { recorded: false, warnings: unidentified }, `${folder} ${answer.code ?? 'inode 0'}`)
      })
    }
  }
  assert.deepEqual(fs.readdirSync(o.external), [])
}))

await test('a project or runner folder that the store would use for its records is refused', () => fixture(async o => {
  for (const name of ['runs', 'events', join('events', 'run-1')]) {
    const store = join(o.base, name.replace('/', '-')), folder = join(store, name)
    fs.mkdirSync(folder, { recursive: true })
    execFileSync('git', ['-C', folder, 'init', '-q'])
    for (const roots of [{ repo: folder, runnerRoot: o.runnerRoot }, { repo: o.repo, runnerRoot: folder }]) {
      assert.deepEqual(await tracked(roots, store), refused, name)
    }
    assert.deepEqual(fs.readdirSync(folder), ['.git'], name)
  }
}))

await test('pandastack-runs is allowed only as a real folder directly inside the Git metadata folder', () => fixture(async o => {
  const git = join(o.repo, '.git'), hooks = join(git, 'hooks')
  fs.mkdirSync(hooks, { recursive: true })
  const before = fs.readdirSync(hooks)
  for (const existing of [false, true]) {
    for (const storeDir of [join(o.repo, 'pandastack-runs'), join(hooks, 'pandastack-runs')]) {
      if (existing) fs.mkdirSync(storeDir)
      assert.deepEqual(await tracked(o, storeDir), refused, storeDir)
      assert.deepEqual(existing ? fs.readdirSync(storeDir) : fs.existsSync(storeDir), existing ? [] : false)
      if (existing) fs.rmdirSync(storeDir)
    }
  }
  fs.symlinkSync(hooks, join(git, 'pandastack-runs'))
  assert.deepEqual(await tracked(o, hooks), refused, 'the target of a link with the allowed name')
  assert.deepEqual(fs.readdirSync(hooks), before)
}))

await test('a store folder that another process makes after the first check is checked again', () => fixture(async o => {
  const storeDir = join(o.external, 'records'), project = fs.statSync(o.repo, { bigint: true })
  await withFs({
    statSync: stat => (path, options) => {
      if (path !== storeDir) return stat(path, options)
      try { return Object.assign(stat(path, options), { dev: project.dev, ino: project.ino }) }
      catch (error) { fs.mkdirSync(storeDir); throw error }
    },
  }, async () => assert.deepEqual(await tracked(o, storeDir), refused))
  assert.deepEqual(fs.readdirSync(storeDir), [])
}))

await test('a run that cannot be recorded leaves no store folder behind', () => fixture(async o => {
  assert.deepEqual(await tracked(o, join(o.external, 'records'), 'a/b'), refused)
  assert.deepEqual(fs.readdirSync(o.external), [])
}))
