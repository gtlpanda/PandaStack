import assert from 'node:assert/strict'
import childProcess, { execFileSync, spawnSync, execFile } from 'node:child_process'
import * as fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { REPO, test, summary } from '../scripts/workflow-harness.mjs'
import { SAFE_GIT } from '../graphs/autobuild/tool/lib/proc.mjs'

const cli = join(REPO, 'scripts/review-burden.mjs')
const withoutGit = env => Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')))
const git = (cwd, ...args) => execFileSync('git', [...SAFE_GIT, ...args], {
  cwd, env: withoutGit(process.env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).slice(0, -1)
const id = n => '00000000-0000-4000-8000-' + n.toString(16).padStart(12, '0')
const [task, attempt, retry] = [id(1), id(2), id(3)]
const mode = info => info.mode & 0o7777
const snapshot = dir => fs.readdirSync(dir).sort().map(name => {
  const path = join(dir, name), info = fs.lstatSync(path)
  const data = info.isSymbolicLink() ? fs.readlinkSync(path) : info.isDirectory() ? snapshot(path) : fs.readFileSync(path)
  return [name, mode(info), data]
})
const commitArgs = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-qm', 'initial']
const childOptions = (cwd, env = {}) => ({ cwd, encoding: 'utf8', env: { ...withoutGit(process.env), ...env } })
const run = (cwd, args, env) => spawnSync(process.execPath, [cli, ...args], childOptions(cwd, env))
const injected = (cwd, code, args) => spawnSync(process.execPath, ['--input-type=module', '-e',
  'process.argv = [process.execPath, ' + JSON.stringify(cli) + ', ...process.argv.slice(1)]; ' +
    code + '; await import(' + JSON.stringify(pathToFileURL(cli).href) + ')', ...args], childOptions(cwd))

function ok(result) {
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.match(result.stdout, /^[^\n]+\n$/)
  const receipt = JSON.parse(result.stdout)
  assert.deepEqual(Object.keys(receipt).sort(), ['atMs', 'sequence', 'status'])
  assert.ok(Number.isSafeInteger(receipt.atMs) && receipt.atMs >= 0)
  return receipt
}
function error(result, code, status = 1) {
  assert.equal(result.status, status, result.stderr)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, code + '\n')
}
const journal = cwd => join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'pandastack-review')
// Host-only cases use fixture() and require a writable os.tmpdir().
// The default runner always executes them, including under CI.
async function fixture(work) {
  const base = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'review-burden-'))
  try {
    const cwd = join(base, 'main \n')
    fs.mkdirSync(cwd)
    git(cwd, 'init', '-q')
    const dir = journal(cwd)
    let action = 100
    const args = (verb, ...fields) => [verb, id(++action), ...fields]
    const act = (...fields) => ok(run(cwd, args(...fields)))
    const register = (t = task, a = attempt, workflow = 'dev', backend = 'codex') =>
      act('register', t, a, workflow, backend)
    const reject = (argv, code = 'INVALID_STATE') => {
      const before = snapshot(dir)
      error(run(cwd, argv), code)
      assert.deepEqual(snapshot(dir), before)
    }
    await work({ base, cwd, dir, args, act, register, reject })
  } finally { fs.rmSync(base, { recursive: true, force: true }) }
}

await test('AC13 fixture Git environment drops every GIT_ key without changing its input', () => {
  const original = { GIT_DIR: 'fixture', GIT_WORK_TREE: 'tree', GIT_CONFIG_COUNT: '1', PATH: 'bin' }
  const input = { ...original }
  assert.deepEqual(withoutGit(input), { PATH: 'bin' })
  assert.deepEqual(input, original)
})

async function observeFixtureGit(work) {
  const calls = new Set()
  const savedExec = childProcess.execFileSync
  const probe = 'GIT_PANDASTACK_FIXTURE_PROBE', previous = process.env[probe]
  process.env[probe] = 'inherited'
  childProcess.execFileSync = (file, argv, options) => {
    assert.equal(file, 'git')
    assert.deepEqual(argv.slice(0, SAFE_GIT.length), SAFE_GIT)
    assert.ok(options?.env && options.env !== process.env, 'fixture Git requires an explicit child environment')
    assert.equal(options.env.PATH, process.env.PATH)
    assert.ok(Object.keys(options.env).every(key => !key.startsWith('GIT_')))
    calls.add(JSON.stringify([options.cwd, ...argv.slice(SAFE_GIT.length)]))
    return savedExec(file, argv, options)
  }
  syncBuiltinESMExports()
  try { await work(calls) }
  finally {
    if (previous === undefined) delete process.env[probe]
    else process.env[probe] = previous
    childProcess.execFileSync = savedExec
    syncBuiltinESMExports()
  }
}

await test('AC1 standalone help lists the five command forms without Git', () => fixture(({ base, dir }) => {
  const before = snapshot(base)
  checkHelp(base)
  assert.deepEqual(snapshot(base), before)
  assert.equal(fs.existsSync(dir), false)
}))

await test('CLI help and rejected operands need no Git', () => {
  checkHelp(REPO)
  error(run(REPO, ['close', 'invalid'], { PATH: '' }), 'INVALID_INPUT', 2)
})

function checkHelp(base) {
  const result = run(base, ['--help'], { PATH: base })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  const [heading, ...forms] = result.stdout.trimEnd().split('\n')
  assert.match(heading, /^Usage: node \S*review-burden\.mjs COMMAND \[OPERANDS\]$/)
  assert.deepEqual(forms.map(line => line.trim()), [
    'register ACTION TASK ATTEMPT WORKFLOW BACKEND', 'start ACTION TASK ATTEMPT', 'stop ACTION TASK ATTEMPT',
    'correct ACTION TASK ATTEMPT REASON', 'close ACTION TASK ATTEMPT COUNT', '--help',
  ])
}

await test('AC2 rejects malformed and removed operands before accessing the journal', () => fixture(({ cwd, dir, args, register }) => {
  const upper = id(0xabc).toUpperCase()
  const invalid = [
    [], ['private-unknown-verb'], ['--help', 'private-extra'], ['register'], args('start', task),
    ...['summary', 'report', 'task', 'attempt', 'duration', 'cost', 'approve', 'constructor'].map(verb => [verb]),
    args('task', task, 'dev'), args('attempt', task, attempt, 'codex'), args('duration', task, attempt, '0'),
    args('cost', task, attempt, '0'), args('approve', task, attempt),
    ['register', '../private-action', task, attempt, 'dev', 'codex'],
    args('start', task + '\n', attempt), args('stop', task, upper),
    args('register', task, attempt, 'private-workflow', 'codex'),
    args('register', task, attempt, 'dev', 'private-backend'),
    args('correct', task, attempt, 'private free text'),
    args('close', task, attempt, '0', 'private-outcome'),
    ...['-1', '1.5', '9007199254740992', '1\n'].map(count => args('close', task, attempt, count)),
  ]
  for (const populated of [false, true]) {
    if (populated) register()
    const before = populated ? snapshot(dir) : null
    for (const argv of invalid) {
      error(run(cwd, argv), 'INVALID_INPUT', 2)
      if (populated) assert.deepEqual(snapshot(dir), before)
      else assert.equal(fs.existsSync(dir), false)
    }
  }
}))

await test('AC3 registers one event per attempt and checks task workflow and references', () => fixture(({ cwd, dir, args, register, reject }) => {
  const lifecycle = [['start'], ['stop'], ['correct', 'docs'], ['close', '0']]
  for (const [verb, ...fields] of lifecycle) {
    error(run(cwd, args(verb, task, attempt, ...fields)), 'NOT_FOUND')
    assert.equal(fs.existsSync(dir), false)
  }
  for (const [index, workflow] of ['dev', 'bughunt', 'autobuild', 'build-app', 'session'].entries()) {
    const t = index ? id(10 + index) : task, backend = index % 2 ? 'claude' : 'codex'
    const { status, sequence } = register(t, attempt, workflow, backend)
    assert.deepEqual([status, sequence, snapshot(dir).length], ['created', index + 1, index + 1])
    const event = JSON.parse(fs.readFileSync(join(dir, sequence + '.json'), 'utf8'))
    assert.deepEqual(event.intent.slice(2), [t, attempt, workflow, backend])
  }
  reject(args('register', task, attempt, 'dev', 'claude'))
  reject(args('register', task, retry, 'bughunt', 'codex'))
  assert.equal(register(task, retry, 'dev', 'claude').sequence, 6)
  for (const [verb, ...fields] of lifecycle) {
    reject(args(verb, id(99), attempt, ...fields), 'NOT_FOUND')
    reject(args(verb, task, id(99), ...fields), 'NOT_FOUND')
  }
}))

await test('AC4 persists exclusive timer ownership and enforces clock order', () => fixture(({ cwd, dir, register, args }) => {
  register()
  register(task, retry, 'dev', 'claude')
  const timed = (ms, verb, a = attempt, ...fields) => injected(cwd, 'Date.now = () => ' + ms, args(verb, task, a, ...fields))
  const rejects = (...fields) => {
    const before = snapshot(dir)
    error(timed(...fields), 'INVALID_STATE')
    assert.deepEqual(snapshot(dir), before)
  }
  rejects(9, 'stop')
  ok(timed(10, 'start'))
  for (const fields of [[11, 'start'], [11, 'start', retry], [12, 'stop', retry], [9, 'stop']]) rejects(...fields)
  ok(timed(13, 'close', retry, '0'))
  rejects(13, 'start')
  assert.equal(ok(timed(10, 'stop')).atMs, 10)
  rejects(9, 'start')
  ok(timed(20, 'start'))
  ok(timed(30, 'stop'))
}))

await test('AC5 reconciles corrections per attempt and makes close terminal', () => fixture(({ register, act, args, reject }) => {
  register()
  register(task, retry)
  act('start', task, attempt)
  reject(args('close', task, attempt, '0'))
  act('stop', task, attempt)
  for (const reason of ['behavior', 'tests', 'scope', 'docs', 'other']) act('correct', task, attempt, reason)
  reject(args('close', task, attempt, '4'))
  reject(args('close', task, retry, '5'))
  act('close', task, retry, '0')
  act('close', task, attempt, '5')
  for (const [verb, ...fields] of [['start'], ['stop'], ['correct', 'docs'], ['close', '5']]) {
    reject(args(verb, task, attempt, ...fields))
  }
}))

await test('AC6 replays normalized intents after close and detects conflicts before state checks', () => fixture(({ cwd, dir, register, args, reject }) => {
  register()
  const correction = args('correct', task, attempt, 'tests')
  const close = args('close', task, attempt, '01')
  const corrected = ok(run(cwd, correction))
  assert.deepEqual([corrected.status, corrected.sequence], ['created', 2])
  const original = snapshot(dir)
  assert.deepEqual(ok(run(cwd, correction)), { ...corrected, status: 'replayed' })
  assert.deepEqual(snapshot(dir), original)
  const closed = ok(run(cwd, close))
  assert.deepEqual([closed.status, closed.sequence], ['created', 3])
  const before = snapshot(dir)
  assert.deepEqual(ok(run(cwd, correction)), { ...corrected, status: 'replayed' })
  assert.deepEqual(ok(run(cwd, [...close.slice(0, -1), '1'])), { ...closed, status: 'replayed' })
  reject([...correction.slice(0, -1), 'docs'], 'CONFLICT')
  reject([correction[0], correction[1], id(99), ...correction.slice(3)], 'CONFLICT')
  assert.deepEqual(snapshot(dir), before)
}))

await test('AC7 validates exact v1 records and replays the entire prefix before any action', () => fixture(({ cwd, dir, args, reject }) => {
  const intents = [args('register', task, attempt, 'build-app', 'claude'), args('correct', task, attempt, 'docs'),
    args('close', task, attempt, '01'), args('register', task, retry, 'build-app', 'codex'),
    args('start', task, retry), args('stop', task, retry)]
  const events = intents.map((argv, index) => {
    const result = injected(cwd, 'Date.now = () => ' + index, argv)
    const { sequence, atMs, status } = ok(result)
    assert.deepEqual([sequence, atMs, status], [index + 1, index, 'created'])
    const intent = argv.slice()
    if (argv[0] === 'close') intent[4] = 1
    const bytes = fs.readFileSync(join(dir, sequence + '.json'), 'utf8')
    assert.ok(bytes.endsWith('\n'))
    const event = JSON.parse(bytes)
    assert.deepEqual(event, { schemaVersion: 1, sequence, atMs, source: 'reviewer-attested', intent })
    return event
  })
  const temp = join(dir, '.tmp-' + id(99))
  fs.writeFileSync(temp, '{partial', { mode: 0o600 })
  const first = intents[0], before = snapshot(dir)
  assert.deepEqual(ok(run(cwd, first)), { status: 'replayed', sequence: 1, atMs: 0 })
  assert.deepEqual(snapshot(dir), before)

  const event = events[2], path = join(dir, '3.json'), unknown = join(dir, '03.json')
  const broken = [
    '{broken', { ...event, extra: true }, { ...event, schemaVersion: 2 }, { ...event, source: 'other' },
    { ...event, atMs: '2' }, { ...event, atMs: -1 }, { ...event, atMs: 9007199254740992 },
    { ...event, sequence: 2 }, { ...event, intent: [...event.intent.slice(0, -1), '1'] },
    { ...event, intent: [event.intent[0], first[1], ...event.intent.slice(2)] },
    { ...event, intent: [...event.intent.slice(0, -1), 0] },
  ]
  const fresh = args('register', id(77), attempt, 'dev', 'codex')
  const rejectBoth = () => {
    reject(fresh, 'CORRUPT_STORE')
    reject(first, 'CORRUPT_STORE')
  }
  const original = fs.readFileSync(path)
  for (const value of broken) {
    fs.writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value) + '\n')
    rejectBoth()
  }
  fs.writeFileSync(path, original)
  fs.writeFileSync(unknown, original, { mode: 0o600 })
  rejectBoth()
  fs.unlinkSync(unknown)
  fs.unlinkSync(path)
  rejectBoth()
}))

await test('AC8 and AC13 isolate worktree journals and the Git processes that set up and inspect them', () => observeFixtureGit(calls => fixture(({ base, cwd }) => {
  git(cwd, ...commitArgs)
  const linked = join(base, 'linked'), redirect = join(base, 'redirect'), noGit = join(base, 'no-git')
  git(cwd, 'worktree', 'add', '-qb', 'linked', linked)
  for (const root of [redirect, noGit]) {
    fs.mkdirSync(root)
    git(root, 'init', '-q')
  }
  const redirectGit = git(redirect, 'rev-parse', '--absolute-git-dir')
  const redirectBefore = snapshot(redirectGit)
  const roots = [cwd, linked], dirs = roots.map(journal)
  assert.notEqual(dirs[0], dirs[1])
  const managedDirs = roots.map(root => git(root, 'rev-parse', '--path-format=absolute', '--git-path', 'pandastack-runs'))
  for (const managed of new Set(managedDirs)) {
    fs.mkdirSync(managed)
    fs.writeFileSync(join(managed, 'fixture'), 'managed bytes\n')
  }
  const adjacentState = () => [managedDirs.map(snapshot), roots.map(root => git(root, 'status', '--porcelain'))]
  const adjacentBefore = adjacentState()
  let mainJournalBeforeLinkedWrite
  for (const [index, root] of roots.entries()) {
    const dir = dirs[index], taskId = id(index + 1)
    assert.equal(fs.existsSync(dir), false)
    const env = index ? { GIT_DIR: redirectGit } : undefined
    const receipt = ok(run(root, ['register', id(100), taskId, attempt, 'session', 'codex'], env))
    assert.deepEqual([receipt.status, receipt.sequence], ['created', 1])
    assert.equal(fs.existsSync(dir), true)
    assert.deepEqual(fs.readdirSync(dir), ['1.json'])
    const event = join(dir, '1.json'), metadata = [fs.lstatSync(dir), fs.lstatSync(event)]
    assert.deepEqual(metadata.map(info => [info.uid, mode(info)]), [[process.getuid(), 0o700], [process.getuid(), 0o600]])
    assert.equal(JSON.parse(fs.readFileSync(event)).intent[2], taskId)
    if (index === 0) mainJournalBeforeLinkedWrite = snapshot(dir)
  }
  assert.deepEqual(snapshot(dirs[0]), mainJournalBeforeLinkedWrite, 'linked write must preserve the main journal')
  assert.deepEqual(adjacentState(), adjacentBefore)
  assert.deepEqual(snapshot(redirectGit), redirectBefore)
  assert.equal(fs.existsSync(join(redirectGit, 'pandastack-review')), false)
  const argv = ['register', id(900), task, attempt, 'dev', 'codex']
  const before = snapshot(base)
  error(run(base, argv), 'GIT_UNAVAILABLE')
  error(run(noGit, argv, { PATH: base }), 'GIT_UNAVAILABLE')
  assert.deepEqual(snapshot(base), before)

  git(noGit, 'config', 'core.worktree', base)
  assert.equal(git(noGit, 'rev-parse', '--show-toplevel'), base)
  const mismatchedBefore = snapshot(base)
  error(run(noGit, argv), 'GIT_UNAVAILABLE')
  assert.deepEqual(snapshot(base), mismatchedBefore)

  const expectedGitCalls = [
    ...[cwd, redirect, noGit].map(root => [root, 'init', '-q']),
    [cwd, ...commitArgs], [cwd, 'worktree', 'add', '-qb', 'linked', linked],
    ...[...roots, redirect].map(root => [root, 'rev-parse', '--absolute-git-dir']),
    ...roots.map(root => [root, 'rev-parse', '--path-format=absolute', '--git-path', 'pandastack-runs']),
    ...roots.map(root => [root, 'status', '--porcelain']),
    [noGit, 'config', 'core.worktree', base], [noGit, 'rev-parse', '--show-toplevel'],
  ]
  for (const call of expectedGitCalls) {
    assert.ok(calls.has(JSON.stringify(call)), `fixture Git call missing from audit: ${call.slice(1).join(' ')}`)
  }
})))

await test('F1 rejects group access, sticky and setuid on the journal directory', () => fixture(({ dir, args, reject }) => {
  fs.mkdirSync(dir)
  const argv = args('register', task, attempt, 'dev', 'codex')
  for (const unsafe of [0o750, 0o1700, 0o4700]) {
    fs.chmodSync(dir, unsafe)
    assert.equal(mode(fs.lstatSync(dir)), unsafe)
    reject(argv, 'UNSAFE_STORAGE')
  }
}))

// macOS can inherit a group the caller does not belong to (wheel in /private/tmp).
function setgidSkipReason() {
  const probe = fs.mkdtempSync(join(tmpdir(), 'review-burden-setgid-'))
  try {
    fs.chmodSync(probe, 0o2700)
    const info = fs.lstatSync(probe)
    return mode(info) === 0o700 && `${tmpdir()} strips setgid on directories with gid ${info.gid}`
  } finally {
    fs.rmdirSync(probe)
  }
}

function testSetgid(work) {
  const name = 'F1 allows setgid only on a private journal directory'
  let skip
  try {
    skip = setgidSkipReason()
  } catch (error) {
    // The harness catches callback failures, but cannot catch errors building its options.
    return test(name, () => { throw error })
  }
  return test(name, { skip }, () => fixture(work))
}

await testSetgid(({ dir, args, register, reject }) => {
  fs.mkdirSync(dir)
  fs.chmodSync(dir, 0o2700)
  assert.equal(mode(fs.lstatSync(dir)), 0o2700)
  register()
  const event = join(dir, '1.json')
  assert.equal(mode(fs.lstatSync(event)), 0o600)
  fs.chmodSync(event, 0o2600)
  assert.equal(mode(fs.lstatSync(event)), 0o2600)
  reject(args('start', task, attempt), 'UNSAFE_STORAGE')
})

await test('AC9 rejects symlinks and unsafe permissions without repairing or writing', () => fixture(({ base, cwd, dir, args, register }) => {
  const argv = args('register', id(4), attempt, 'dev', 'codex')
  const unsafe = root => {
    const before = snapshot(base)
    error(run(root, argv), 'UNSAFE_STORAGE')
    assert.deepEqual(snapshot(base), before)
  }
  const target = join(base, 'target'), event = join(dir, '1.json'), outside = join(target, '1.json')
  fs.mkdirSync(target)
  fs.writeFileSync(outside, 'private bytes', { mode: 0o600 })
  fs.symlinkSync(target, dir)
  unsafe(cwd)
  fs.unlinkSync(dir)
  register()
  const bytes = fs.readFileSync(event)
  fs.unlinkSync(event)
  fs.symlinkSync(outside, event)
  unsafe(cwd)
  fs.unlinkSync(event)
  fs.writeFileSync(event, bytes, { mode: 0o600 })
  for (const [path, broad, safe] of [[dir, 0o755, 0o700], [event, 0o644, 0o600]]) {
    fs.chmodSync(path, broad)
    unsafe(cwd)
    fs.chmodSync(path, safe)
  }
  const temp = join(dir, '.tmp-' + id(99))
  fs.symlinkSync(outside, temp)
  unsafe(cwd)
  fs.unlinkSync(temp)
  fs.writeFileSync(temp, 'partial', { mode: 0o644 })
  fs.chmodSync(temp, 0o644)
  unsafe(cwd)
  fs.unlinkSync(temp)

  const marker = join(cwd, '.git'), moved = join(base, 'metadata')
  fs.renameSync(marker, moved)
  fs.symlinkSync(moved, marker)
  unsafe(cwd)
  fs.unlinkSync(marker)
  fs.symlinkSync(join(base, 'missing'), marker)
  unsafe(cwd)

  const pointer = join(base, 'pointer'), parent = join(base, 'parent'), actual = join(base, 'actual')
  fs.mkdirSync(pointer)
  fs.mkdirSync(parent)
  git(pointer, 'init', '-q', '--separate-git-dir', join(parent, 'metadata'))
  fs.renameSync(parent, actual)
  fs.symlinkSync(actual, parent)
  unsafe(pointer)
}))

await test('AC10 concurrent writers recheck actions and state without overwriting the prefix', () => fixture(async ({ cwd, dir, args, register }) => {
  register()
  const before = snapshot(dir), execute = promisify(execFile)
  const submit = argv => execute(process.execPath, [cli, ...argv], childOptions(cwd)).then(
    result => ({ ...result, status: 0 }), failure => ({ ...failure, status: failure.code }))
  const distinct = [4, 5, 6, 7].map(n => args('register', id(n), attempt, 'session', 'codex'))
  const receipts = (await Promise.all(distinct.map(submit))).map(ok)
  assert.deepEqual(receipts.map(result => result.sequence).sort((a, b) => a - b), [2, 3, 4, 5])
  for (const [index, { status, sequence }] of receipts.entries()) {
    assert.equal(status, 'created')
    assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, sequence + '.json'))).intent, distinct[index])
  }
  const distinctPrefix = snapshot(dir)
  const shared = args('register', id(8), attempt, 'dev', 'codex')
  const same = (await Promise.all([submit(shared), submit(shared)])).map(ok).sort((a, b) => a.status.localeCompare(b.status))
  assert.deepEqual(same, [{ status: 'created', sequence: 6, atMs: same[0].atMs }, { ...same[0], status: 'replayed' }])

  const conflict = args('register', id(9), attempt, 'dev', 'codex')
  const duplicate = args('register', id(10), attempt, 'dev', 'codex')
  const races = [
    [conflict, [...conflict.slice(0, -1), 'claude'], 'CONFLICT'],
    [duplicate, args('register', id(10), attempt, 'dev', 'claude'), 'INVALID_STATE'],
  ]
  for (const [index, [left, right, code]] of races.entries()) {
    const [winner, loser] = (await Promise.all([submit(left), submit(right)])).sort((a, b) => a.status - b.status)
    const { status, sequence } = ok(winner)
    assert.deepEqual([status, sequence], ['created', 7 + index])
    error(loser, code)
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), Array.from({ length: 8 }, (_, i) => (i + 1) + '.json'))
  assert.deepEqual(snapshot(dir).slice(0, 1), before)
  assert.deepEqual(snapshot(dir).slice(0, 5), distinctPrefix)
}))

await test('AC10 failed link leaves the committed prefix intact and allows an exact retry', () => fixture(({ cwd, dir, args, register }) => {
  register()
  const before = snapshot(dir), argv = args('correct', task, attempt, 'docs')
  error(injected(cwd, "const { default: fs } = await import('node:fs');" +
    "const { syncBuiltinESMExports } = await import('node:module');" +
    "fs.linkSync = () => { throw Object.assign(new Error('private sentinel'), { code: 'EIO' }) };" +
    "syncBuiltinESMExports()", argv), 'IO_ERROR')
  assert.deepEqual(snapshot(dir), before)
  const result = ok(run(cwd, argv))
  assert.deepEqual([result.status, result.sequence, fs.readdirSync(dir).sort()], ['created', 2, ['1.json', '2.json']])
  assert.deepEqual(snapshot(dir).slice(0, 1), before)
}))

await test('AC12 the managed-runs example records a complete bughunt attempt', () => fixture(({ cwd, dir }) => {
  const docs = fs.readFileSync(join(REPO, 'docs/managed-runs.md'), 'utf8')
  const section = docs.match(/^## Opt-in review burden journal\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1]
  assert.ok(section, 'managed-runs.md must document the review journal')
  for (const rule of [/lowercase UUIDv4/, /normalized operands/, /`CONFLICT`/, /Stop it with the same task and attempt IDs\s+before starting another timer/,
    /retry its action ID/, /`pandastack-review` \(0700\)/, /absolute\s+Git directory/, /\(0600\)/,
    /local reviewer attestations/, /verification gates are outside the journal's scope/]) {
    assert.match(section, rule)
  }
  for (const name of ['dev', 'bughunt', 'autobuild', 'build-app', 'session', 'claude', 'codex',
    'behavior', 'tests', 'scope', 'docs', 'other']) {
    assert.ok(section.includes('`' + name + '`'), 'undocumented value ' + name)
  }
  const example = section.match(/```sh\n([\s\S]*?)\n```/)?.[1]
  assert.ok(example, 'the review journal section must include a shell example')
  const placeholder = '/absolute/path/to/PandaStack/scripts/review-burden.mjs'
  assert.ok(example.includes(placeholder))
  const result = spawnSync('sh', ['-e', '-c', 'script=$1\n' + example.replace(placeholder, '"$script"'), 'sh', cli], childOptions(cwd))
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  const events = snapshot(dir).map(([, , bytes]) => JSON.parse(bytes))
  assert.deepEqual(events.map(({ intent }) => intent[0]), ['register', 'start', 'stop', 'correct', 'close'])
  assert.equal(events[0].intent[4], 'bughunt')
  assert.equal(events.at(-1).intent[4], 1)
}))

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { pass, fail, skipped } = summary()
  console.log('Review burden: ' + pass + ' passed, ' + fail + ' failed, ' + skipped + ' skipped')
  process.exitCode = fail ? 1 : 0
}
