// Run tracking outside Git, when git stops its search at the edge of a mounted file system.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from '../scripts/workflow-harness.mjs'
import { NO_RUN_RECORDS } from './run-store-test-support.mjs'
import { withTrackedRun } from '../core/skills/run-records/tracking.mjs'
import { createRunStore } from '../core/skills/run-records/store.mjs'

const warning = 'PandaStack: run tracking unavailable; execution continues.\n'
const toRoot = 'fatal: not a git repository (or any of the parent directories): .git\n'
const boundary = 'Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n'
const toMount = path => `fatal: not a git repository (or any parent up to mount point ${path})\n${boundary}`

function folders(parent, work) {
  const base = fs.realpathSync(fs.mkdtempSync(join(parent, 'run-git-mount-')))
  const repo = join(base, 'plain', 'nested'), runnerRoot = join(base, 'runner')
  fs.mkdirSync(repo, { recursive: true })
  fs.mkdirSync(runnerRoot)
  return Promise.resolve(work({ base, repo, runnerRoot })).finally(() => fs.rmSync(base, { recursive: true, force: true }))
}

// Whether the run was recorded. The work itself always runs once, and a run that is not recorded warns once.
async function tracked({ base, repo, runnerRoot }, id) {
  const storeDir = join(base, 'store-' + id), write = process.stderr.write
  let warnings = '', calls = 0
  process.stderr.write = text => { warnings += String(text); return true }
  try {
    assert.equal(await withTrackedRun({ workflow: 'autobuild', backend: 'codex', settings: {}, repo, runnerRoot, storeDir, runId: id },
      async () => { calls++; return 23 }), 23)
  } finally { process.stderr.write = write }
  assert.equal(calls, 1)
  if (!fs.existsSync(storeDir)) {
    assert.equal(warnings, warning)
    return false
  }
  assert.equal(warnings, '')
  const run = createRunStore(storeDir).readRun(id)
  assert.deepEqual([run.repo, run.runnerRoot, run.revision, run.runnerRevision], [repo, runnerRoot, null, null])
  return true
}

// A git that fails every call with the given text and exit code. It speaks another language unless it is told not to.
async function withFailingGit(base, message, status, work) {
  const bin = join(base, 'bin'), path = process.env.PATH
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(join(bin, 'message'), message)
  fs.writeFileSync(join(bin, 'git'), `#!/bin/sh\n[ "$LC_ALL" = C ] || { echo 'fatal: kein Git-Repository' >&2; exit 128; }\ncat '${join(bin, 'message')}' >&2\nexit ${status}\n`, { mode: 0o755 })
  process.env.PATH = bin + delimiter + path
  try { return await work() } finally { process.env.PATH = path }
}

// The shared memory folder, where it is a mount of its own that this user can write in.
function ownMount() {
  try {
    const path = fs.realpathSync('/dev/shm')
    fs.accessSync(path, fs.constants.W_OK)
    return fs.statSync(path).dev === fs.statSync(dirname(path)).dev ? null : path
  } catch { return null }
}
const shared = ownMount()
await test('a folder outside Git on its own mount is tracked', { skip: NO_RUN_RECORDS || (!shared && 'no writable mount at /dev/shm') },
  () => folders(shared, async o => {
    const found = spawnSync('git', ['-C', o.repo, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
    assert.deepEqual([found.status, found.stderr], [128, toMount(dirname(shared))])
    assert.equal(await tracked(o, 'mounted'), true)
  }))

await test('only the two complete messages of git say that there is no repository', { skip: NO_RUN_RECORDS }, () => folders(tmpdir(), async o => {
  // git runs for the repo and for the runner: a mount point must be a parent of both here.
  const check = (id, message, status, expected) => withFailingGit(o.base, message, status, async () =>
    assert.equal(await tracked(o, id), expected, JSON.stringify([message, status])))
  const accepted = [toRoot, toMount('/'), toMount(o.base), toMount(dirname(o.base))]
  for (const [i, message] of accepted.entries()) await check('yes-' + i, message, 128, true)
  const refused = [
    '', boundary, toRoot + boundary, toRoot.trimEnd(), toMount('/').trimEnd(), toMount('/').replace(boundary, ''),
    'warning: other\n' + toMount('/'), toMount('/') + 'warning: other\n', toMount('/').replace('fatal', 'error'),
    // A path that is no parent of the folder, or not written the way git writes it.
    toMount(''), toMount('.'), toMount('/no/parent'), toMount(o.base + '/'), toMount('/)\n' + toMount('/')), `fatal: bad config line 1 in file ${toMount('/')}`,
  ]
  for (const [i, message] of refused.entries()) await check('no-' + i, message, 128, false)
  for (const [i, path] of [o.repo, o.base + '/pl', o.repo + '/deeper'].entries()) {
    await withFailingGit(o.base, toMount(path), 128, async () => assert.equal(await tracked({ ...o, runnerRoot: o.repo }, 'own-' + i), false, path))
  }
  for (const status of [0, 1, 129]) await check('status-' + status, toMount('/'), status, false)
}))

await test('a .git entry beyond the mount, or a controlled search, still refuses', { skip: NO_RUN_RECORDS }, () => folders(tmpdir(), async o => {
  await withFailingGit(o.base, toMount(o.base), 128, async () => {
    assert.equal(await tracked(o, 'plain'), true)
    for (const [id, folder] of Object.entries({ above: o.base, own: o.repo })) {
      fs.symlinkSync('missing', join(folder, '.git'))
      assert.equal(await tracked(o, id), false, id)
      fs.unlinkSync(join(folder, '.git'))
    }
    process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM = '0'
    try { assert.equal(await tracked(o, 'controlled'), false) } finally { delete process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM }
  })
}))
