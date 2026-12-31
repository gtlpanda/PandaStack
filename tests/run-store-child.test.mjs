// The macOS storage child: spelling checks, filtering and self-recognition. See traceRunStore for what Linux shows.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '../scripts/workflow-harness.mjs'
import { foldsCase, NO_RUN_RECORDS, traceRunStore } from './run-store-test-support.mjs'
import { createRunStore } from '../core/skills/run-records/store.mjs'
import { checkSpelling } from '../core/skills/run-records/store-darwin.mjs'

const darwin = process.platform === 'darwin'
const run = (id, repo = '/tmp/project') => ({ schemaVersion: 1, id, repo, revision: null, runnerRoot: '/tmp/runner',
  runnerRevision: null, workflow: 'autobuild', backend: 'codex', parentRunId: null, startedAt: '2026-11-09T12:00:00Z', settings: {} })
const event = (id, runId) => ({ schemaVersion: 1, id, runId, type: 'started', at: '2026-11-09T12:00:00Z', exitCode: null })
async function fixture(work) {
  const root = fs.mkdtempSync(join(tmpdir(), 'run-store-child-'))
  try { await work(root, createRunStore(join(root, 'store'))) } finally { fs.rmSync(root, { recursive: true, force: true }) }
}
const skip = NO_RUN_RECORDS

await test('appending events never lists the runs that share the store', { skip }, () => fixture((root, store) => {
  const append = store => {
    store.putRun(run('run-1'))
    for (const id of ['start', 'finish']) assert.deepEqual(store.appendEvent(event(id, 'run-1')), { created: true })
    assert.deepEqual(store.appendEvent(event('finish', 'run-1')), { created: false })
  }
  const trace = traceRunStore(() => append(createRunStore(join(root, 'child'))))
  assert.deepEqual(trace.filter(e => e.name === 'readdirSync'), [])
  if (darwin) return
  const saved = { readdirSync: fs.readdirSync, realpathSync: fs.realpathSync }
  try {
    for (const name of Object.keys(saved)) fs[name] = () => assert.fail(`${name} is extra work on Linux`)
    fs.realpathSync.native = fs.realpathSync
    syncBuiltinESMExports()
    append(store)
  } finally { Object.assign(fs, saved); syncBuiltinESMExports() }
}))

await test('a run file or event directory stored under another spelling is refused', { skip }, () => fixture((root, store) => {
  if (darwin && !foldsCase(root)) return
  store.putRun(run('run-1')); store.putRun(run('run-2')); store.appendEvent(event('start', 'run-2'))
  const events = join(root, 'store/events')
  fs.renameSync(join(root, 'store/runs/run-1.json'), join(root, 'store/runs/RUN-1.json'))
  fs.renameSync(join(events, 'run-2'), join(events, 'RUN-2'))
  traceRunStore(() => {
    const child = createRunStore(join(root, 'store')), corrupt = work => assert.throws(work, { code: 'CORRUPT' })
    corrupt(() => child.readRun('run-1'))
    corrupt(() => child.putRun(run('run-1')))
    corrupt(() => child.appendEvent(event('start', 'run-1')))
    corrupt(() => child.readEvents('run-2'))
    corrupt(() => child.appendEvent(event('finish', 'run-2')))
    corrupt(() => child.listRuns())
    assert.deepEqual(child.readRun('run-2'), run('run-2'))
  }, [], { folds: true })
  assert.deepEqual(fs.readdirSync(events), ['RUN-2'])
  assert.deepEqual(fs.readdirSync(join(events, 'RUN-2')), ['start.json'])
}))

await test('a file still being published is accepted when realpath names its temporary link', () => {
  const native = fs.realpathSync.native
  try {
    fs.realpathSync.native = () => '/store/.tmp-1'
    checkSpelling(fs.readdirSync('.')[0])
    assert.throws(() => checkSpelling('absent'), { code: 'CORRUPT' })
  } finally { fs.realpathSync.native = native }
})

await test('listRuns filters in the child, and values JSON cannot carry still match nothing', { skip }, () => fixture((root, store) => {
  store.putRun(run('a', '/tmp/other')); store.putRun(run('b'))
  const results = [], ids = []
  traceRunStore(() => {
    const child = createRunStore(join(root, 'store'))
    for (const filters of [{ repo: '/tmp/none' }, { repo: '/tmp/project' }, { repo: undefined }, { parentRunId: NaN }, { repo: 1n }, {}]) {
      ids.push(child.listRuns(filters).map(r => r.id))
    }
  }, [], { results })
  assert.deepEqual(ids, [[], ['b'], [], [], [], ['a', 'b']])
  assert.deepEqual(results.slice(0, 2).map(({ child }) => JSON.parse(child.stdout).result.map(r => r.id)), [[], ['b']])
}))

await test('the child runs when the store was imported through a linked checkout', { skip }, () => fixture(root => {
  fs.symlinkSync(fileURLToPath(new URL('..', import.meta.url)), join(root, 'checkout'))
  const source = `import { traceRunStore } from ${JSON.stringify(new URL('./run-store-test-support.mjs', import.meta.url).href)}
    import { createRunStore } from ${JSON.stringify(join(root, 'checkout/core/skills/run-records/store.mjs'))}
    traceRunStore(() => createRunStore(${JSON.stringify(join(root, 'store'))}).putRun(${JSON.stringify(run('run-1'))}))`
  const result = spawnSync(process.execPath, ['--preserve-symlinks', '--input-type=module', '-e', source], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(createRunStore(join(root, 'store')).readRun('run-1'), run('run-1'))
}))

await test('a run-record test file passes on its own under a linked temp directory', { skip }, () => fixture(root => {
  fs.mkdirSync(join(root, 'private')); fs.symlinkSync(join(root, 'private'), join(root, 'var'))
  const suite = fileURLToPath(new URL('./run-store.test.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [suite], { env: { ...process.env, TMPDIR: join(root, 'var') }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
}))

await test('a listing far larger than a pipe comes back whole', { skip }, () => fixture(root => {
  const store = join(root, 'child'), count = 4000
  fs.mkdirSync(join(store, 'runs'), { recursive: true })
  for (let i = 0; i < count; i++) fs.writeFileSync(join(store, 'runs', `run-${i}.json`), JSON.stringify(run(`run-${i}`)))
  let listed
  traceRunStore(() => { listed = createRunStore(store).listRuns() })
  assert.equal(listed.length, count)
}))

await test('importing run tracking leaves the standard streams of the caller blocking', { skip: process.platform !== 'linux' && 'reads /proc/self/fdinfo' }, () => {
  const url = new URL('../core/skills/run-records/tracking.mjs', import.meta.url).href
  const code = `const { readFileSync: read, writeFileSync: write } = await import('node:fs')
    const flags = () => [0, 1].map(fd => /^flags:.*$/m.exec(read('/proc/self/fdinfo/' + fd, 'utf8'))[0])
    const before = flags(); await import(${JSON.stringify(url)}); write(2, JSON.stringify([before, flags()]))`
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', input: '' })
  const [before, after] = JSON.parse(child.stderr)
  assert.deepEqual(after, before)
})
