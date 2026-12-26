// Contract of host-accept.mjs runAcceptance: one pinned child per file, raw events and counts, refusals before spawn.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync,
  writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { runAcceptance } from '../graphs/dev/skills/dev/host-accept.mjs'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

const SOURCE = realpathSync(resolve(import.meta.dirname, '..'))
const DEV = join(SOURCE, 'graphs/dev/skills/dev')
// A project outside the system temp roots, as in tests/dev-native.test.mjs; .gitignore covers the prefix.
const BOX = mkdtempSync(join(SOURCE, '.dev-native-projects-'))
process.on('exit', () => rmSync(BOX, { recursive: true, force: true }))
const REPO = join(BOX, 'repo'), RUN = join(BOX, 'run')
for (const dir of ['scripts', 'tests', 'bin']) mkdirSync(join(REPO, dir), { recursive: true })
mkdirSync(RUN)
cpSync(join(SOURCE, 'scripts/workflow-harness.mjs'), join(REPO, 'scripts/workflow-harness.mjs'))
// Array rows only group short lines; each element is one fixture line, and the node:test line numbers matter.
const fixtures = {
  'node.test.mjs': ["import { test } from 'node:test'", "import assert from 'node:assert/strict'",
    "test('pass', () => {})", "test('skip', t => t.skip(''))", "test('outer', async t => {",
    "  await t.test('inner', () => assert.equal(1, 2))", '})'],
  'harness.test.mjs': ["import { test } from '../scripts/workflow-harness.mjs'", "await test('a', () => {})",
    "await test('b', () => {})", "await test('c', { skip: 'not here' }, () => {})"],
  'mixed.test.mjs': ["import { test as harnessTest } from '../scripts/workflow-harness.mjs'",
    "import { test } from 'node:test'", "import assert from 'node:assert/strict'",
    "await harnessTest('h', () => {})", "test('n', () => assert.fail('no'))"],
  'net.test.mjs': ["import { test } from 'node:test'", "import { mkdtempSync } from 'node:fs'",
    "import { createServer } from 'node:net'", "import { tmpdir } from 'node:os'", "import { join } from 'node:path'",
    "test('tmp and loopback', async () => {", "  mkdtempSync(join(tmpdir(), 'x-'))", '  const server = createServer()',
    "  await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok))",
    '  await new Promise(ok => server.close(ok))', '})'],
  'env.test.mjs': ["import { test } from 'node:test'", "import assert from 'node:assert/strict'",
    "import { isAbsolute } from 'node:path'",
    "const under = (path, root) => path === root || path.startsWith(root + '/')",
    "test('isolated env', () => {", '  for (const dir of [process.env.HOME, process.env.TMPDIR]) {',
    '    assert.ok(isAbsolute(dir), dir)',
    "    for (const root of ['/tmp', '/private/tmp', process.cwd()]) assert.ok(!under(dir, root), dir + ' in ' + root)",
    '  }', "  for (const dir of process.env.PATH.split(':')) assert.ok(!under(dir, process.cwd()), dir)",
    '  assert.equal(process.env.PANDA_ACCEPT_PROBE, undefined)', '})'],
  'throws.test.mjs': ["throw new Error('boom')"],
  'noloc.test.mjs': ["import { test } from 'node:test'", "new Function('t', 't(\"q\", () => {})')(test)"],
}
for (const [name, lines] of Object.entries(fixtures)) writeFileSync(join(REPO, 'tests', name), lines.join('\n') + '\n')

const at = name => join(REPO, 'tests', name)
const entry = (name, harness = false) => ({ path: 'tests/' + name, harness })
const call = (files, extra) =>
  runAcceptance({ root: SOURCE, repo: REPO, runDir: RUN, files, deadlineMs: Date.now() + 300000, ...extra })
const event = (type, file, line, nesting, skip = false) => ({ type, file, line, nesting, skip, todo: false })
async function only(files) {
  const results = await call(files)
  assert.deepEqual(results.map(r => r.path), files.map(f => f.path))
  return results
}
// Replace spawn process-wide; every test() is awaited, so no real-spawn test overlaps it.
async function withSpawn(makeChild, fn) {
  const original = childProcess.spawn, calls = []
  try {
    childProcess.spawn = (...args) => { calls.push(args); return makeChild() }
    syncBuiltinESMExports()
    await fn(calls)
  } finally {
    childProcess.spawn = original
    syncBuiltinESMExports()
  }
}
// A refusal never spawns. keepsRun: the refusal also precedes the evidence dir, so RUN's listing is unchanged.
async function refuses(start, expected, keepsRun = true) {
  await withSpawn(() => assert.fail('spawn was called'), async calls => {
    const before = readdirSync(RUN)
    await assert.rejects(start(), expected)
    assert.equal(calls.length, 0)
    if (keepsRun) assert.deepEqual(readdirSync(RUN), before)
  })
}
const refused = { message: 'Invalid host acceptance' }, pastDeadline = { message: 'Invalid host verification' }

await test('a node:test file returns its pass and fail events in order, with exact fields, and code 1', async () => {
  const F = at('node.test.mjs')
  const [r] = await only([entry('node.test.mjs')])
  assert.equal(r.code, 1)
  assert.equal(r.counts, null)
  assert.deepEqual(r.events, [event('pass', F, 3, 0), event('pass', F, 4, 0, true), event('fail', F, 6, 1),
    event('fail', F, 5, 0)])
})

await test('a harness file returns fd 3 counts and stdout, and null events without a destination file', async () => {
  const [r] = await only([entry('harness.test.mjs', true)])
  assert.equal(r.code, 0)
  assert.deepEqual(r.counts, { pass: 2, fail: 0, skipped: 1 })
  assert.ok(r.stdout.includes('  ok   a') && r.stdout.includes('  ok   b'), r.stdout)
  assert.equal(r.events, null)
})

await test('a mixed file reports harness counts and node:test events apart, with the child exit code', async () => {
  const [r] = await only([entry('mixed.test.mjs', true)])
  assert.deepEqual(r.counts, { pass: 1, fail: 0, skipped: 0 })
  assert.equal(r.code, 1)
  assert.deepEqual(r.events, [event('fail', at('mixed.test.mjs'), 5, 0)])
})

await test('children get a fresh TMPDIR and HOME, loopback, a PATH without the repo, and no parent env', async () => {
  const saved = process.env.PATH
  try {
    process.env.PATH = join(REPO, 'bin') + ':' + saved
    process.env.PANDA_ACCEPT_PROBE = 'leak'
    for (const r of await only([entry('net.test.mjs'), entry('env.test.mjs')])) {
      assert.equal(r.code, 0, r.path)
      assert.deepEqual(r.events.map(e => e.type), ['pass'], r.path)
    }
  } finally {
    process.env.PATH = saved
    delete process.env.PANDA_ACCEPT_PROBE
  }
})

await test('an import that throws and an event without file or line both give events null', async () => {
  const [thrown, noloc] = await only([entry('throws.test.mjs'), entry('noloc.test.mjs')])
  assert.equal(thrown.code, 1)
  assert.equal(thrown.events, null)
  assert.ok(!thrown.stdout.includes('boom'), thrown.stdout)
  assert.equal(noloc.code, 0)
  assert.equal(noloc.events, null)
})

await test('the file count must be 1 to 20 inclusive, checked before any spawn or evidence dir', async () => {
  const many = n => Array.from({ length: n }, () => entry('node.test.mjs'))
  await refuses(() => call(many(21)), refused)
  await refuses(() => call([]), refused)
  // 20 passes the count check and reaches launch's own past-deadline refusal.
  await refuses(() => call(many(20), { deadlineMs: Date.now() + 500 }), pastDeadline, false)
})

// A fake package vitest: records its argv, cwd and env keys, then writes the list or report each file name asks for.
// list behaves as vitest 5.1.1 does (probed): [{ file }] per collected file, [] and exit 0 when none is collected.
const PKG = join(REPO, 'pkg'), FAKE = join(PKG, 'node_modules/vitest/vitest.mjs'), CALLS = join(BOX, 'vitest-calls.jsonl')
mkdirSync(join(PKG, 'node_modules/vitest'), { recursive: true })
writeFileSync(join(PKG, 'package.json'), '{"scripts":{"test":"vitest run"}}')
writeFileSync(FAKE, [
  "import { appendFileSync, writeFileSync } from 'node:fs'",
  'const args = process.argv.slice(2), abs = args[args.length - 1], name = abs.split("/").pop()',
  'appendFileSync(' + JSON.stringify(CALLS) + ', JSON.stringify({ args, cwd: process.cwd(), env: process.env }) + "\\n")',
  "if (args[0] === 'list') {",
  "  const listed = { none: [], extra: [abs, abs + 'x'], twice: [abs, abs], other: [abs + 'x'] }[name.split('.')[0]] ?? [abs]",
  "  writeFileSync(args.find(a => a.startsWith('--json=')).slice('--json='.length), JSON.stringify(listed.map(file => ({ file }))))",
  "  process.exit(name === 'listexit.test.js' ? 1 : 0)", // an exact list from a failed vitest is still no list
  '}',
  "const out = args.find(a => a.startsWith('--outputFile=')).slice('--outputFile='.length)",
  "if (name === 'exit2.test.js') process.exit(2)",
  "if (name === 'noreport.test.js') process.exit(1)",
  "const status = name === 'fail.test.js' ? 'failed' : 'passed'",
  "const files = name === 'none.test.js' ? [] : [{ name: abs, status, assertionResults: [{ status, location: { line: 2, column: 1 }, ancestorTitles: ['d'] }] }]",
  'const rows = files.flatMap(f => f.assertionResults), n = s => rows.filter(a => s.includes(a.status)).length',
  'writeFileSync(out, JSON.stringify({ numTotalTests: rows.length, numPassedTests: n(["passed"]), numFailedTests: n(["failed"]),' +
    ' numPendingTests: n(["skipped", "pending"]), numTodoTests: n(["todo"]), testResults: files }))',
  "process.exit(status === 'failed' || files.length === 0 ? 1 : 0)"].join('\n') + '\n')
for (const name of ['pass', 'fail', 'none', 'noreport', 'exit2', 'extra', 'twice', 'other', 'listexit']) writeFileSync(join(PKG, name + '.test.js'), "import { it } from 'vitest'\n")
const VIT = { dir: PKG, entry: FAKE }
const vEntry = name => ({ path: 'pkg/' + name + '.test.js', harness: false, vitest: VIT })
const calls = () => readFileSync(CALLS, 'utf8').trim().split('\n').map(line => JSON.parse(line))
const lastCall = () => calls().pop()

await test('a vitest file runs the package vitest in the package dir with the fixed argv and the 4-key env', async () => {
  const abs = join(PKG, 'pass.test.js')
  const [r] = await only([vEntry('pass')])
  assert.deepEqual(r, { path: 'pkg/pass.test.js', code: 0, events: [event('pass', abs, 2, 1)], counts: null, stdout: '' })
  const { args, cwd, env } = lastCall()
  const out = args.find(a => a.startsWith('--outputFile=')).slice('--outputFile='.length)
  assert.deepEqual(args, ['run', '--reporter=json', '--outputFile=' + out, '--includeTaskLocation', '--no-file-parallelism',
    '--no-cache', '--no-fsModuleCache', '--configLoader', 'runner', abs])
  assert.ok(out.startsWith(RUN + '/accept-evidence-') && out.endsWith('/0.json'), out)
  assert.equal(cwd, PKG)
  // macOS adds __CF_USER_TEXT_ENCODING to every process it starts; the host passes exactly the other four.
  assert.deepEqual(Object.keys(env).filter(k => k !== '__CF_USER_TEXT_ENCODING').sort(), ['HOME', 'PATH', 'TMPDIR', 'npm_config_update_notifier'])
  assert.ok(env.HOME !== env.TMPDIR && !env.HOME.startsWith(REPO) && !env.TMPDIR.startsWith(REPO), JSON.stringify(env))
  // Before the run, the same filter and config flags list what vitest collects, in the same dir and env.
  const list = calls().at(-2)
  assert.deepEqual(list.args, ['list', '--filesOnly', '--json=' + out.replace(/0\.json$/, '0.list.json'), '--no-cache', '--no-fsModuleCache',
    '--configLoader', 'runner', abs])
  assert.equal(list.cwd, PKG)
  assert.deepEqual(Object.keys(list.env).sort(), Object.keys(env).sort())
})

await test('a vitest failure, no collected file, no report or another exit code is never a pass', async () => {
  const [fail, none, noreport, exit2] = await only(['fail', 'none', 'noreport', 'exit2'].map(vEntry))
  assert.deepEqual(fail, { path: 'pkg/fail.test.js', code: 1, events: [event('fail', join(PKG, 'fail.test.js'), 2, 1)], counts: null, stdout: '' })
  assert.deepEqual(none, { path: 'pkg/none.test.js', code: 0, events: null, counts: null, stdout: '', error: 'HOST_ACCEPT_NOT_COLLECTED' })
  assert.deepEqual(noreport, { path: 'pkg/noreport.test.js', code: 1, events: null, counts: null, stdout: '', error: 'HOST_ACCEPT_NO_RESULT' })
  assert.deepEqual(exit2, { path: 'pkg/exit2.test.js', code: null, events: null, counts: null, stdout: '', error: 'HOST_ACCEPT_CHILD' })
})

await test('a vitest file runs only when vitest collects exactly it: any other list refuses and nothing is run', async () => {
  writeFileSync(CALLS, '')
  const results = await only(['extra', 'twice', 'other', 'listexit', 'none'].map(vEntry))
  assert.deepEqual(results.map(r => [r.path, r.code, r.events, r.error]), [['pkg/extra.test.js', 0, null, 'HOST_ACCEPT_NOT_EXACT'],
    ['pkg/twice.test.js', 0, null, 'HOST_ACCEPT_NOT_EXACT'], ['pkg/other.test.js', 0, null, 'HOST_ACCEPT_NOT_EXACT'],
    ['pkg/listexit.test.js', 1, null, 'HOST_ACCEPT_NO_RESULT'], ['pkg/none.test.js', 0, null, 'HOST_ACCEPT_NOT_COLLECTED']])
  // vitest was only ever asked to list: no test file, cited or not, was run.
  assert.deepEqual(calls().map(c => c.args[0]), ['list', 'list', 'list', 'list', 'list'])
})

await test('a vitest runner outside the repo, an entry not under its package, or harness with vitest refuses before spawn', async () => {
  const outside = mkdtempSync(join(BOX, 'outside-'))
  for (const vitest of [{ dir: outside, entry: join(outside, 'node_modules/vitest/vitest.mjs') }, { dir: PKG, entry: join(PKG, 'x.mjs') },
    { dir: REPO + 'x', entry: join(REPO + 'x', 'node_modules/vitest/vitest.mjs') }, { dir: 'pkg', entry: 'pkg/node_modules/vitest/vitest.mjs' },
    { dir: PKG }, 'vitest', null]) {
    await refuses(() => call([{ path: 'pkg/pass.test.js', harness: false, vitest }]), refused)
  }
  await refuses(() => call([{ path: 'pkg/pass.test.js', harness: true, vitest: VIT }]), refused)
})

await test('a drifted runner or reporter refuses before spawn, read from the module directory', async () => {
  for (const name of ['accept-runner.mjs', 'accept-reporter.mjs']) {
    const tree = mkdtempSync(join(BOX, 'tree-'))
    for (const file of ['host-accept.mjs', 'host-verify.mjs', 'accept-runner.mjs', 'accept-reporter.mjs']) {
      copyFileSync(join(DEV, file), join(tree, file))
    }
    appendFileSync(join(tree, name), '\n')
    const copy = await import(pathToFileURL(join(tree, 'host-accept.mjs')).href)
    await refuses(() => copy.runAcceptance({ root: SOURCE, repo: REPO, runDir: RUN, files: [entry('node.test.mjs')],
      deadlineMs: Date.now() + 300000 }), refused)
  }
})

await test('a run dir under a system temp root or a repo that is not its realpath refuses before spawn', async () => {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'accept-run-'))
  try {
    await refuses(() => call([entry('node.test.mjs')], { runDir: temp }), refused)
    await refuses(() => call([entry('node.test.mjs')], { repo: REPO + '/' }), refused)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

await test('an aborted signal and a deadline inside the 1000 ms margin propagate unchanged before spawn', async () => {
  await refuses(() => call([entry('node.test.mjs')], { signal: AbortSignal.abort() }), { name: 'AbortError' })
  await refuses(() => call([entry('node.test.mjs')], { deadlineMs: Date.now() + 500 }), pastDeadline, false)
})

await test('the runner never calls process.exit, which would cut off the reporter and the fd 3 write', async () => {
  assert.ok(!readFileSync(join(DEV, 'accept-runner.mjs'), 'utf8').includes('process.exit('))
})

const failed = { message: 'Verifier failed' }
// A child that stays open until killed; onKill decides whether and when it closes.
function fakeChild(onKill) {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), unref() {} })
  child.kill = () => { onKill(child); return true } // delivered, as ChildProcess.kill reports it
  return child
}

await test('a child with exit code 3 or a stdout over 1 MiB is recorded as HOST_ACCEPT_CHILD and the batch continues', async () => {
  writeFileSync(at('exit3.test.mjs'), 'process.exitCode = 3\n')
  writeFileSync(at('flood.test.mjs'), "process.stdout.write('x'.repeat(2 * 1048576))\n")
  const files = [entry('exit3.test.mjs'), entry('flood.test.mjs'), entry('node.test.mjs')]
  const results = await only(files)
  assert.equal(results.length, 3)
  for (const [n, r] of results.slice(0, 2).entries()) {
    assert.deepEqual(r, { path: files[n].path, code: null, events: null, counts: null, stdout: '', error: 'HOST_ACCEPT_CHILD' })
  }
  const pick = ({ code, events, counts }) => ({ code, events, counts })
  const [solo] = await only([entry('node.test.mjs')])
  assert.deepEqual(pick(results[2]), pick(solo))
})

await test('an abort while a slow child runs rejects with no results', async () => {
  writeFileSync(at('slow.test.mjs'), 'await new Promise(ok => setTimeout(ok, 60000))\n')
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 1500)
  try {
    await assert.rejects(call([entry('node.test.mjs'), entry('slow.test.mjs')], { signal: controller.signal }), failed)
  } finally {
    clearTimeout(timer)
  }
})

await test('a run deadline that expires while a child runs rejects', async () => {
  await withSpawn(() => fakeChild(child => setTimeout(() => child.emit('close', null), 300)), async calls => {
    await assert.rejects(call([entry('node.test.mjs')], { deadlineMs: Date.now() + 3000 }), failed)
    assert.equal(calls.length, 1)
  })
})

await test('a child whose cleanup is uncertain rejects with uncertain true', async () => {
  const flooding = () => {
    const child = fakeChild(() => {})
    setImmediate(() => child.stdout.write(Buffer.alloc(1048577)))
    return child
  }
  await withSpawn(flooding, async calls => {
    await assert.rejects(call([entry('node.test.mjs')]), { message: 'Verifier cleanup uncertain', uncertain: true })
    assert.equal(calls.length, 1)
  })
})
await test('an asynchronous spawn error rejects the batch before the next file launches', async () => {
  const erroring = () => {
    const child = fakeChild(c => setImmediate(() => c.emit('close', null)))
    setImmediate(() => child.emit('error', Object.assign(Error('spawn EAGAIN'), { code: 'EAGAIN' })))
    return child
  }
  await withSpawn(erroring, async calls => {
    await assert.rejects(call([entry('node.test.mjs'), entry('env.test.mjs')]), { ...failed, reason: 'spawn' })
    assert.equal(calls.length, 1)
  })
})
await test('a final child that overflows, then is aborted or passes the deadline before it closes, rejects the batch', async () => {
  const flooding = () => {
    const child = fakeChild(c => setTimeout(() => c.emit('close', null, 'SIGKILL'), 200))
    setImmediate(() => child.stdout.write(Buffer.alloc(1048577)))
    return child
  }
  const controller = new AbortController()
  await withSpawn(() => { setTimeout(() => controller.abort(), 50); return flooding() }, async calls => {
    await assert.rejects(call([entry('node.test.mjs')], { signal: controller.signal }), { ...failed, reason: 'abort' })
    assert.equal(calls.length, 1)
  })
  // The run deadline is deadlineMs - 1000: 450 ms out leaves setup room, and the close lands 30 ms after it,
  // inside launch's 500 ms cleanup window.
  const deadlineMs = Date.now() + 1450
  const closingLate = () => {
    const child = fakeChild(c => setTimeout(() => c.emit('close', null, 'SIGKILL'), deadlineMs - 1000 - Date.now() + 30))
    setImmediate(() => child.stdout.write(Buffer.alloc(1048577)))
    return child
  }
  await withSpawn(closingLate, async calls => {
    await assert.rejects(call([entry('node.test.mjs')], { deadlineMs }), { ...failed, reason: 'deadline' })
    assert.equal(calls.length, 1)
  })
})
await test('a run dir reached through a symlink still returns the reporter events', async () => {
  const link = join(BOX, 'run-link')
  symlinkSync(RUN, link)
  const [viaLink] = await call([entry('node.test.mjs')], { runDir: link }), [direct] = await only([entry('node.test.mjs')])
  assert.notEqual(direct.events, null)
  assert.deepEqual(viaLink.events, direct.events)
})
await test('a child killed by an outside signal rejects the batch before the next file launches', async () => {
  const terminated = () => {
    const child = fakeChild(() => {})
    setImmediate(() => child.emit('close', null, 'SIGTERM'))
    return child
  }
  await withSpawn(terminated, async calls => {
    await assert.rejects(call([entry('node.test.mjs'), entry('env.test.mjs')]), { ...failed, reason: 'signal' })
    assert.equal(calls.length, 1)
  })
})
if (summary().fail) process.exitCode = 1
