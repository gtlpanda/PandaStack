import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, dirname, isAbsolute } from 'node:path'
import { NO_RUN_RECORDS, traceRunStore } from './run-store-test-support.mjs'
import { test } from '../scripts/workflow-harness.mjs'
import { inspectDoctor } from '../graphs/autobuild/tool/lib/doctor.mjs'
import { loadConfig } from '../graphs/autobuild/tool/lib/config.mjs'
import { createRunStore } from '../core/skills/run-records/store.mjs'

const run = { schemaVersion: 1, id: 'hardening', repo: '/tmp/project', revision: null,
  runnerRoot: '/tmp/runner', runnerRevision: null, workflow: 'autobuild', backend: 'codex',
  parentRunId: null, startedAt: '2026-11-09T12:00:00Z', settings: {} }
const event = { schemaVersion: 1, id: 'started', runId: run.id, type: 'started',
  at: run.startedAt, exitCode: null }
const probe = async () => ({ version: 'fixture', controls: Object.fromEntries(
  ['model', 'effort', 'concurrency'].map(k => [k, { status: 'supported', evidence: 'Fixture control evidence.' }])) })
async function fixture(work) {
  const root = fs.mkdtempSync(join(tmpdir(), 'run-hardening-'))
  try { await work(root) } finally { fs.rmSync(root, { recursive: true, force: true }) }
}

await test('doctor shares launch rejection and honors selected backend without exposing rejected input', () => fixture(async repo => {
  for (const [project, env] of [
    [{ hooks: 'SECRET-invalid-hook' }, {}],
    ...[0, -2, null, '5'].map(value => [{ codex: { sessionTimeoutMinutes: value } }, {}]),
    [{ limits: { totalBudgetUsd: 5 } }, {}],
    [{}, { AUTOBUILD_TOTAL_BUDGET_USD: '5' }],
    [{}, { TOTAL_BUDGET_USD: '5' }],
  ]) {
    fs.writeFileSync(join(repo, 'autobuild.json'), JSON.stringify({ backend: 'codex', ...project }))
    assert.throws(() => loadConfig(repo, env))
    let probes = 0
    const result = await inspectDoctor({ repo, backend: 'codex', env,
      capabilityProbe: async () => { probes++; return probe() } })
    assert.equal(result.status, 'blocked')
    assert.ok(result.checks.some(c => c.id === 'configuration' && c.status === 'fail'))
    assert.equal(probes, 0)
    assert.ok(!JSON.stringify(result).includes('SECRET'))
  }
  // Explicit backend selection wins over the project and environment, just as launch overrides do.
  const project = { backend: 'claude', hooks: 'project', codex: { sessionTimeoutMinutes: 0 }, limits: { totalBudgetUsd: 5 } }
  fs.writeFileSync(join(repo, 'autobuild.json'), JSON.stringify(project))
  assert.equal(loadConfig(repo, {}, { backend: 'claude' }).limits.totalBudgetUsd, 5)
  assert.equal((await inspectDoctor({ repo, backend: 'claude', env: { AUTOBUILD_BACKEND: 'codex' }, capabilityProbe: probe })).status, 'ready')
  assert.equal((await inspectDoctor({ repo, backend: 'codex', env: {}, capabilityProbe: probe })).status, 'blocked')
  fs.writeFileSync(join(repo, 'autobuild.json'), JSON.stringify({ codex: { sessionTimeoutMinutes: 5 }, model: 'gpt-6-astra' }))
  const result = await inspectDoctor({ repo, env: { AUTOBUILD_TOTAL_BUDGET_USD: '', TOTAL_BUDGET_USD: '' }, capabilityProbe: probe })
  assert.equal(result.status, 'ready')
  assert.equal(result.settings.sources.model, 'project')
}))

// Instrument ordinary operations only; no directory substitution or race reproduction.
function instrument(work, fault) {
  const names = ['openSync', 'closeSync', 'mkdirSync', 'fsyncSync', 'linkSync', 'unlinkSync', 'readdirSync']
  const saved = Object.fromEntries(names.map(k => [k, fs[k]]))
  const active = new Set(), trace = []
  try {
    for (const name of names) fs[name] = (...args) => {
      if (fault?.(name, args)) throw Object.assign(new Error('SECRET injected failure'), { code: 'EIO' })
      const value = saved[name](...args)
      if (name === 'openSync') active.add(value)
      if (name === 'closeSync') active.delete(args[0])
      trace.push({ name, args, value,
        path: name === 'mkdirSync' ? fs.realpathSync(args[0]) :
          name === 'fsyncSync' ? fs.readlinkSync(`/proc/self/fd/${args[0]}`) : null,
        dir: name === 'openSync' ? fs.fstatSync(value).isDirectory() : null })
      return value
    }
    syncBuiltinESMExports()
    work(trace)
    assert.equal(active.size, 0, 'every retained descriptor must close')
  } finally {
    for (const name of names) fs[name] = saved[name]
    syncBuiltinESMExports()
  }
}
const darwin = process.platform === 'darwin'
const anchored = p => darwin ? !isAbsolute(p) : /^\/proc\/self\/fd\/\d+(?:\/|$)/.test(String(p))

await test('the isolated directory walk checks the retained identity before record work', () => fixture(root => {
  const module = new URL('../core/skills/run-records/store-darwin.mjs', import.meta.url).href
  const source = `import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { withDarwinDirectory } from ${JSON.stringify(module)}
const root = fs.realpathSync(process.argv[1])
assert.equal(withDarwinDirectory(root + '/absent', false, dir => dir), null)
withDarwinDirectory(root + '/nested/store', true, (dir, fd) => {
  assert.equal(dir, '.')
  assert.equal(fs.statSync('.').ino, fs.fstatSync(fd).ino)
  fs.writeFileSync('record', 'fixture')
})
assert.equal(fs.readFileSync(root + '/nested/store/record', 'utf8'), 'fixture')
fs.symlinkSync(root + '/nested', root + '/alias')
assert.throws(() => withDarwinDirectory(root + '/alias/store', false, assert.fail), { code: 'CORRUPT' })
const stat = fs.statSync
fs.statSync = (path, ...args) => stat(path === '.' ? root : path, ...args)
syncBuiltinESMExports()
assert.throws(() => withDarwinDirectory(root + '/refused', true, assert.fail), { code: 'IO_ERROR' })
assert.equal(fs.existsSync(root + '/refused'), false)`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source, root], { encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
}))

await test('a run-record operation inside a Worker preserves both callers’ cwd', { skip: NO_RUN_RECORDS }, () => fixture(async root => {
  const source = new URL('../core/skills/run-records/store.mjs', import.meta.url).href
  const script = new URL('data:text/javascript,' + encodeURIComponent(`
    import { parentPort, workerData } from 'node:worker_threads'
    import { createRunStore } from ${JSON.stringify(source)}
    const { root, run, event } = workerData
    const cwd = process.cwd()
    const store = createRunStore(root)
    const put = store.putRun(run)
    const append = store.appendEvent(event)
    parentPort.postMessage({ cwd, after: process.cwd(), put, append, events: store.readEvents(run.id) })
  `))
  const cwd = process.cwd()
  const path = fs.realpathSync(root)
  const worker = new Worker(script, { workerData: { root: path, run, event } })
  const result = await new Promise((resolve, reject) => {
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', code => reject(new Error(`Worker exited before its result (${code})`)))
  })
  assert.deepEqual(result, { cwd, after: cwd, put: { created: true }, append: { created: true }, events: [event] })
  assert.deepEqual(createRunStore(path).readRun(run.id), run)
  assert.equal(process.cwd(), cwd)
}))

await test('normal store I/O stays anchored and directory parents sync before publication', { skip: NO_RUN_RECORDS }, () => fixture(root => {
  const store = createRunStore(join(root, 'nested/store'))
  const operations = () => {
    store.putRun(run); store.appendEvent(event)
    assert.deepEqual(store.readRun(run.id), run)
    assert.deepEqual(store.readEvents(run.id), [event])
    assert.deepEqual(store.listRuns(), [run])
    assert.deepEqual(store.putRun(run), { created: false })
  }
  const check = trace => {
    for (const [i, entry] of trace.entries()) {
      if (entry.name === 'mkdirSync') {
        const sync = trace.findIndex((s, j) => j > i && s.name === 'fsyncSync' && s.path === dirname(entry.path))
        const publish = trace.findIndex((s, j) => j > i && s.name === 'linkSync')
        assert.ok(sync > i && sync < publish, `parent sync before publication: ${entry.path}`)
      }
      if (entry.name === 'openSync' && !entry.dir) assert.ok(anchored(entry.args[0]))
      if (entry.name === 'openSync' && entry.dir) {
        assert.ok(entry.args[1] & fs.constants.O_DIRECTORY)
        assert.ok(entry.args[1] & fs.constants.O_NOFOLLOW)
        if (darwin) assert.ok(entry.args[0] === '/' || anchored(entry.args[0]))
      }
      if (['linkSync', 'unlinkSync', 'readdirSync'].includes(entry.name)) {
        for (const p of entry.args) assert.ok(anchored(p))
      }
    }
    const publication = trace.findIndex(e => e.name === 'linkSync')
    assert.ok(trace.slice(0, publication).some(e => e.name === 'fsyncSync' && e.path.includes('.tmp-')))
    assert.ok(trace.slice(publication + 1).some(e => e.name === 'fsyncSync' && e.path.endsWith('/runs')))
  }
  if (darwin) {
    const trace = traceRunStore(operations)
    check(trace)
    assert.equal(trace.filter(e => e.name === 'statSync' && e.args[0] === '.').length,
      trace.filter(e => e.name === 'openSync' && e.dir).length)
  } else instrument(trace => { operations(); check(trace) })
}))

await test('missing, corrupt, conflicting and failed operations close descriptors and fail safely', { skip: NO_RUN_RECORDS }, () => fixture(root => {
  const store = createRunStore(join(root, 'store'))
  const operations = () => {
    assert.equal(store.readRun('absent'), null)
    assert.deepEqual(store.listRuns(), [])
    assert.throws(() => store.readEvents('absent'), { code: 'NOT_FOUND' })
    store.putRun(run)
    assert.throws(() => store.putRun({ ...run, backend: 'claude' }), { code: 'CONFLICT' })
    fs.writeFileSync(join(root, 'store/runs/hardening.json'), '{broken')
    assert.throws(() => store.readRun(run.id), { code: 'CORRUPT' })
  }
  if (darwin) traceRunStore(operations)
  else instrument(operations)
  for (const failing of ['openSync', 'fsyncSync', 'linkSync']) {
    const target = join(root, failing)
    const s = createRunStore(target)
    const check = () => {
      assert.throws(() => s.putRun(run), e => e.code === 'IO_ERROR' && !e.message.includes('SECRET'))
    }
    if (darwin) {
      const trace = traceRunStore(check, [{ name: failing, code: 'EIO', temp: failing === 'openSync' }])
      assert.equal(trace.filter(e => e.name === failing && e.injected === 'EIO').length, 1)
    } else instrument(check, (name, args) => name === failing && (name !== 'openSync' || String(args[0]).includes('.tmp-')))
    if (fs.existsSync(join(target, 'runs'))) assert.deepEqual(fs.readdirSync(join(target, 'runs')), [])
    assert.deepEqual(s.putRun(run), { created: true })
  }
  const target = join(root, darwin ? 'no-anchor' : 'no-proc')
  const refuse = () => {
    assert.throws(() => createRunStore(target).putRun(run), { code: 'IO_ERROR' })
    assert.equal(fs.existsSync(target), false)
  }
  if (darwin) {
    const trace = traceRunStore(refuse, [{ name: 'statSync', path: '/', code: 'EIO' }])
    assert.equal(trace.filter(e => e.name === 'statSync' && e.injected === 'EIO').length, 1)
  } else instrument(refuse, (name, args) => name === 'openSync' && String(args[0]).startsWith('/proc/self/fd/'))
}))

await test('failed publication-directory sync remains readable and replay retries the durability barrier', { skip: NO_RUN_RECORDS }, () => fixture(root => {
  const store = createRunStore(join(root, 'store'))
  const put = () => assert.throws(() => store.putRun(run), { code: 'IO_ERROR' })
  if (darwin) {
    const trace = traceRunStore(put, [{ name: 'fsyncSync', code: 'EIO', afterLink: true }])
    assert.equal(trace.filter(e => e.name === 'fsyncSync' && e.injected === 'EIO').length, 1)
  } else {
    let published = false
    instrument(put, (name) => {
      if (name === 'linkSync') published = true
      return published && name === 'fsyncSync'
    })
  }
  assert.deepEqual(store.readRun(run.id), run)
  assert.deepEqual(fs.readdirSync(join(root, 'store/runs')), ['hardening.json'])
  const replay = () => assert.deepEqual(store.putRun(run), { created: false })
  const check = trace => {
    assert.ok(trace.some(e => e.name === 'fsyncSync' && e.path === join(root, 'store/runs')))
    assert.ok(!trace.some(e => e.name === 'linkSync'))
  }
  if (darwin) check(traceRunStore(replay))
  else instrument(trace => { replay(); check(trace) })
}))
