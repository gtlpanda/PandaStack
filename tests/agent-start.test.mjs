import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { homedir, userInfo } from 'node:os'
import { fileURLToPath } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { agentStartMain } from '../scripts/agent-start.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const cli = join(root, 'scripts/pandastack.mjs')
const dieWithParent = ['--import', new URL('./die-with-parent.mjs', import.meta.url).href]
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: baseEnv, encoding: 'utf8' }).trim()

async function fixture(run) {
  const dir = mkdtempSync(join(root, '.agent-start-test-'))
  const repo = join(dir, 'source')
  const brief = join(dir, 'brief.json')
  const clone = join(dir, "worker's checkout")
  const bin = join(dir, 'bin')
  const calls = join(dir, 'calls')
  const census = join(dir, 'sessions.json')
  const setBrief = (task, files, ownerApprovals = {}) =>
    writeFileSync(brief, JSON.stringify({ task, files, ownerApprovals }))
  const commit = () => {
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture')
  }
  const setPolicy = policy => {
    writeFileSync(join(repo, 'autobuild.json'), JSON.stringify(policy))
    commit()
  }
  const options = {
    '--repo': repo, '--clone': clone, '--brief': brief, '--worker': 'builder-a',
    '--model': 'gpt-test', '--hcom-name': 'owner',
  }
  const environment = { ...baseEnv, PATH: bin + delimiter + baseEnv.PATH, FIXTURE_CALLS: calls, FIXTURE_CENSUS: census }
  const prepare = (changes = {}, extra = ['--prepare']) => {
    const flags = Object.entries({ ...options, ...changes }).filter(([, value]) => value !== null).flat()
    return spawnSync(process.execPath, [...dieWithParent, cli, 'agent', 'start', ...extra, ...flags], {
      cwd: dir, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL',
      env: environment,
    })
  }
  try {
    mkdirSync(repo)
    mkdirSync(bin)
    git(repo, 'init', '-q', '--template=')
    writeFileSync(join(repo, 'autobuild.json'), JSON.stringify({
      frozen: ['rules', 'protected.md'], writable: ['rules/writable.md'], featuresFile: 'features.json',
    }))
    mkdirSync(join(repo, 'rules'))
    writeFileSync(join(repo, 'rules/pinned.md'), 'pinned')
    writeFileSync(join(repo, 'rules/writable.md'), 'writable')
    commit()
    writeFileSync(census, '[]')
    writeFileSync(join(bin, 'hcom'), `#!/bin/sh
printf '%s\\n' "$*" >> "$FIXTURE_CALLS"
[ "$*" = 'list --json --name owner' ] || exit 38
cat "$FIXTURE_CENSUS"
`, { mode: 0o755 })
    await run({ dir, repo, clone, brief, census, setBrief, setPolicy, prepare, calls, options, environment })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

await test('prepares a full independent clone at the selected local commit and only prints the launch', () => fixture(f => {
  f.setBrief('Update the approved build script.', ['scripts/build.mjs'])
  const linked = join(f.dir, 'source-worktree')
  git(f.repo, 'worktree', 'add', '-q', '--detach', linked)
  writeFileSync(join(linked, 'new.txt'), 'from the linked checkout')
  git(linked, 'add', 'new.txt')
  git(linked, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'linked')
  const result = f.prepare({ '--repo': linked })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^sandbox: sandboxed\n/)
  assert.match(result.stdout, /'--model' 'gpt-test'/)
  assert.match(result.stdout, /'--sandbox' 'workspace-write'/)
  assert.match(result.stdout, /'--tag' 'builder-a'/)
  assert.equal(result.stdout.includes('Update the approved'), false)
  assert.equal(spawnSync('sh', ['-n'], { input: result.stdout.split('\n')[1] }).status, 0)
  const saved = join(f.clone, '.git', 'pandastack-worker-brief.json')
  assert.equal(lstatSync(saved).mode & 0o777, 0o600)
  assert.equal(JSON.parse(readFileSync(saved, 'utf8')).task, 'Update the approved build script.')
  assert.equal(readFileSync(f.calls, 'utf8').trim(), 'list --json --name owner')
  assert.equal(lstatSync(join(f.clone, '.git')).isDirectory(), true)
  assert.equal(existsSync(join(f.clone, '.git/objects/info/alternates')), false)
  assert.equal(git(f.clone, 'rev-parse', '--is-shallow-repository'), 'false')
  assert.equal(git(f.clone, 'rev-parse', 'HEAD'), git(linked, 'rev-parse', 'HEAD'))
  assert.equal(readFileSync(join(f.clone, 'new.txt'), 'utf8'), 'from the linked checkout')
  assert.equal(git(f.clone, 'status', '--porcelain'), '')
}))

await test('requires a separate quoted owner approval for each protected file named in the brief', () => fixture(f => {
  f.setBrief('Also edit ./rules/pinned.md.', ['protected.md', 'rules/writable.md'], {
    'protected.md': 'I approve editing protected.md.',
  })
  const denied = f.prepare()
  assert.equal(denied.status, 1)
  assert.match(denied.stderr, /approval.*rules\/pinned\.md/i)
  assert.equal(existsSync(f.clone), false)
  f.setBrief('Also edit ./rules/pinned.md.', ['protected.md', 'rules/writable.md'], {
    'protected.md': 'I approve editing protected.md.',
    'rules/pinned.md': 'I approve editing rules/pinned.md.',
  })
  const approved = f.prepare({ '--sandbox': 'unsandboxed' })
  assert.equal(approved.status, 0, approved.stderr)
  assert.match(approved.stdout, /^sandbox: unsandboxed\n/)
  assert.match(approved.stdout, /'--sandbox' 'danger-full-access'/)
}))

await test('refuses a live worker or an unreadable worker census before creating a clone', () => fixture(f => {
  f.setBrief('Build a fixture.', ['src/fixture.mjs'])
  writeFileSync(f.census, JSON.stringify([{ name: 'builder-a-other', tag: 'builder-a', status: 'listening' }]))
  const live = f.prepare()
  assert.equal(live.status, 1)
  assert.match(live.stderr, /live session/)
  assert.equal(existsSync(f.clone), false)
  writeFileSync(f.census, '{')
  const invalid = f.prepare()
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /session inventory/)
  assert.equal(existsSync(f.clone), false)
}))

await test('requires prepare, model and a new isolated destination outside either spelling of tmp', () => fixture(f => {
  f.setBrief('Build a fixture.', ['src/fixture.mjs'])
  const alias = join(f.dir, 'temp-alias')
  symlinkSync('/tmp', alias)
  mkdirSync(f.clone)
  assert.match(f.prepare({}, []).stderr, /agent start --prepare/)
  for (const result of [
    f.prepare({}, []),
    f.prepare({ '--model': null }),
    f.prepare({ '--sandbox': 'bad' }),
    f.prepare(),
    f.prepare({ '--clone': '/tmp/pandastack-must-not-create-me' }),
    f.prepare({ '--clone': '/private/tmp/pandastack-must-not-create-me' }),
    f.prepare({ '--clone': join(alias, 'pandastack-must-not-create-me') }),
  ]) {
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
  }
  assert.equal(existsSync(f.calls), false)
}))

const claimFile = '.pandastack-prepare-11111111-1111-4111-8111-111111111111.json'

for (const [pattern, file] of [
  ['rules/pinned.md', 'rules/pinned.md'],
  ['rules/*.md', 'rules/pinned.md'],
  ['rules/*.md', 'rules/nested/new.md'],
  ['rules/pin?ed.md', 'rules/pinned.md'],
  ['rules/**/pinned.md', 'rules/pinned.md'],
  ['rules/**/pinned.md', 'rules/deep/pinned.md'],
  ['rules/p[iI]nned.md', 'rules/pinned.md'],
  ['rules/p[[:alpha:]]nned.md', 'rules/pinned.md'],
  ['rules/*.md', 'rules'],
  [':(glob)rules/*.md', 'rules/pinned.md'],
  [':(glob)rules/**/pinned.md', 'rules/deep/pinned.md'],
  [':/rules/pinned.md', 'rules/pinned.md'],
  [':(top)rules/pinned.md', 'rules/pinned.md'],
  [':(literal)rules/pinned.md', 'rules/pinned.md'],
  [':(icase)RULES/PINNED.MD', 'rules/pinned.md'],
  [':(attr:fixture)rules/pinned.md', 'rules/pinned.md'],
]) {
  await test(`frozen path policy ${pattern} requires approval for ${file}`, () => fixture(f => {
    f.setPolicy({ frozen: [pattern] })
    f.setBrief('Summarize the fixture.', [file])
    const result = f.prepare()
    assert.equal(result.status, 1, result.stderr)
    assert.ok(result.stderr.includes('missing quoted owner approval for ' + file), result.stderr)
    f.setBrief('Summarize the fixture.', [file], { [file]: 'Owner approved the fixture.' })
    const approved = f.prepare()
    assert.equal(approved.status, 0, approved.stderr)
  }))
}

await test('inactive session history does not reserve a worker tag', () => fixture(f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  const historical = { name: 'earlier-worker', tag: 'builder-a', status: 'inactive' }
  writeFileSync(f.census, JSON.stringify([historical, { name: 'another-worker', status: 'listening' }]))
  const prepared = f.prepare()
  assert.equal(prepared.status, 0, prepared.stderr)
}))

await test('directories in frozen policy may include their trailing slash', () => fixture(f => {
  f.setPolicy({ frozen: ['rules/'] })
  f.setBrief('Summarize the fixture.', ['rules/pinned.md'])
  const protectedResult = f.prepare()
  assert.match(protectedResult.stderr, /approval.*rules\/pinned\.md/)
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  const result = f.prepare()
  assert.equal(result.status, 0, result.stderr)
}))

await test('wildcard protection allows unrelated paths and a configured writable exception', () => fixture(f => {
  f.setPolicy({ frozen: ['rules/*.md'], writable: ['rules/writable.md'] })
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs', 'rules/writable.md'])
  const result = f.prepare()
  assert.equal(result.status, 0, result.stderr)
}))

await test('Git pathspec exclusions do not clear a positive frozen guard entry', () => fixture(f => {
  f.setPolicy({ frozen: ['rules/*.md', ':!rules/pinned.md', ':(exclude)rules/pinned.md'] })
  f.setBrief('Summarize the fixture.', ['rules/pinned.md'])
  const protectedResult = f.prepare()
  assert.match(protectedResult.stderr, /approval.*rules\/pinned\.md/)
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  const result = f.prepare()
  assert.equal(result.status, 0, result.stderr)
}))

await test('task path hints normalize mentions, markup, punctuation and relative segments', () => fixture(f => {
  for (const hint of ['@protected.md', '_protected.md_', '`scripts/../protected.md`.', '[protected](./protected.md)', '/protected.md']) {
    f.setBrief('Reference ' + hint + ' in the summary.', ['src/fixture.mjs'])
    const result = f.prepare()
    assert.equal(result.status, 1, hint)
    assert.match(result.stderr, /approval.*protected\.md/i)
    assert.equal(existsSync(f.clone), false)
  }
}))

for (const launch of [{ limits: { totalBudgetUsd: 100 } }, { model: 'claude-fixture-family' }]) {
  await test('preparing a brief reads policy independently of Claude launch settings: ' + Object.keys(launch)[0], () => fixture(f => {
    f.setPolicy({ backend: 'claude', frozen: ['protected.md'], ...launch })
    f.setBrief('Summarize the fixture.', ['AGENTS.md'])
    const protectedResult = f.prepare()
    assert.match(protectedResult.stderr, /missing quoted owner approval for AGENTS\.md/)
    assert.equal(existsSync(f.clone), false)
    f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
    const result = f.prepare()
    assert.equal(result.status, 0, result.stderr)
  }))
}

async function stubPreflight(f, gitTree, hcom) {
  const childProcess = createRequire(import.meta.url)('node:child_process')
  const originalSpawn = childProcess.spawnSync
  const originalError = console.error
  const errors = []
  childProcess.spawnSync = (command, args, options) => {
    if (command === 'git' && args.includes('ls-tree')) return gitTree(options)
    if (command === 'hcom') return hcom()
    return originalSpawn(command, args, options)
  }
  syncBuiltinESMExports()
  console.error = message => errors.push(message)
  try {
    const status = await agentStartMain(['start', '--prepare', ...Object.entries(f.options).flat()])
    return { status, errors }
  } finally {
    console.error = originalError
    childProcess.spawnSync = originalSpawn
    syncBuiltinESMExports()
  }
}

await test('Git tree preflight accepts listings above 2 MiB and identifies buffer exhaustion', () => fixture(async f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  const listing = Array.from({ length: 25000 }, (_, i) => '100644 blob ' + '0'.repeat(40) + '\tmodule/'.padEnd(90, 'x') + i + '\0').join('')
  const overflow = { status: null, error: { code: 'ENOBUFS' } }
  const invalidCensus = () => ({ status: 0, stdout: '{}' })
  const supported = await stubPreflight(f, options =>
    options.maxBuffer >= listing.length ? { status: 0, stdout: listing } : overflow, invalidCensus)
  assert.deepEqual(supported, { status: 1, errors: ['could not verify the live session inventory'] })
  const limited = await stubPreflight(f, () => overflow, invalidCensus)
  assert.equal(limited.status, 1)
  assert.match(limited.errors[0], /limit/i)
}))

await test('a signalled preflight subprocess reports interruption and its shell exit status', () => fixture(async f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const result = await stubPreflight(f, () => ({ status: 0, stdout: '' }), () => ({ status: null, signal }))
    assert.deepEqual(result, { status, errors: ['worker prepare interrupted'] })
    assert.equal(existsSync(f.clone), false)
  }
}))

await test('path preflight does not require the installation model configuration', () => fixture(async f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  const original = fs.readFileSync
  const installation = new URL('../agent-config.json', import.meta.url).href
  fs.readFileSync = (file, ...args) => {
    if (file instanceof URL && file.href === installation) return '{ invalid model configuration'
    return original(file, ...args)
  }
  syncBuiltinESMExports()
  try {
    const result = await stubPreflight(f, () => ({ status: 0, stdout: '' }), () => ({ status: 0, stdout: '{}' }))
    assert.deepEqual(result, { status: 1, errors: ['could not verify the live session inventory'] })
  } finally {
    fs.readFileSync = original
    syncBuiltinESMExports()
  }
}))

await test('preflight reports process faults before a transport signal', () => fixture(async f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  const fault = code => ({ status: null, signal: 'SIGTERM', error: { code } })
  const timedOut = await stubPreflight(f, () => ({ status: 0, stdout: '' }), () => fault('ETIMEDOUT'))
  assert.deepEqual(timedOut, { status: 1, errors: ['could not verify the live session inventory'] })
  const overflow = await stubPreflight(f, () => fault('ENOBUFS'), () => ({ status: 0, stdout: '{}' }))
  assert.equal(overflow.status, 1)
  assert.match(overflow.errors[0], /limit/)
}))

await test('the printed command refuses a missing brief before calling the worker stub', () => fixture(f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  const prepared = f.prepare()
  assert.equal(prepared.status, 0, prepared.stderr)
  rmSync(join(f.clone, '.git', 'pandastack-worker-brief.json'))
  const before = readFileSync(f.calls, 'utf8')
  const launched = spawnSync('sh', ['-c', prepared.stdout.split('\n')[1]], { env: f.environment, encoding: 'utf8' })
  assert.notEqual(launched.status, 0)
  assert.equal(readFileSync(f.calls, 'utf8'), before)
}))

// Runs the printed command with an hcom that records each launch.
const launch = (f, prepared) => {
  writeFileSync(join(f.dir, 'bin', 'hcom'), '#!/bin/sh\nprintf "launched\\n" >> "$FIXTURE_CALLS.launches"\n', { mode: 0o755 })
  return ['sh', ['-c', prepared.stdout.split('\n')[1]], { env: f.environment, encoding: 'utf8' }]
}
const launches = f => existsSync(f.calls + '.launches') ? readFileSync(f.calls + '.launches', 'utf8').trim().split('\n').length : 0
// Runs agent start with short limits, as its own process.
const limited = (f, limits) => spawnSync(process.execPath, [...dieWithParent, '--input-type=module', '--eval', `
  const { agentStartMain } = await import(${JSON.stringify(new URL('../scripts/agent-start.mjs', import.meta.url).href)})
  process.exitCode = await agentStartMain(${JSON.stringify(['start', '--prepare', ...Object.entries(f.options).flat()])}, ${JSON.stringify(limits)})`],
  { cwd: f.dir, encoding: 'utf8', env: f.environment, timeout: 60000, killSignal: 'SIGKILL' })
await test('a preparation stuck in synchronous code is killed at its deadline', () => fixture(f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  writeFileSync(join(f.dir, 'bin', 'hcom'), '#!/bin/sh\nexec sleep 9\n', { mode: 0o755 })
  const result = limited(f, { deadlineMs: 500, graceMs: 500 })
  assert.equal(result.signal, 'SIGKILL', result.stderr)
  assert.match(result.stderr, /^worker prepare stopped: it took longer than its limit\n$/)
  assert.equal(existsSync(f.clone), false)
}))
await test('a preparation stuck in Git ends at its deadline and frees the destination', () => fixture(f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  writeFileSync(join(f.dir, 'bin', 'git'), `#!/bin/sh\ncase " $* " in *" clone "*) exec sleep 50 ;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 })
  const result = limited(f, { deadlineMs: 4000, graceMs: 30000 })
  assert.equal(result.status, 124, result.stderr)
  assert.match(result.stderr, /^worker prepare stopped: it took longer than its limit\n$/)
  assert.equal(existsSync(f.clone), false)
}))
await test('a preparation that has ended leaves no deadline behind for its caller', () => {
  const result = spawnSync(process.execPath, [...dieWithParent, '--input-type=module', '--eval', `
    const { agentStartMain } = await import(${JSON.stringify(new URL('../scripts/agent-start.mjs', import.meta.url).href)})
    process.exitCode = await agentStartMain([], { deadlineMs: 500, graceMs: 500 })
    await new Promise(done => setTimeout(done, 2500))`], { encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' })
  assert.deepEqual([result.signal, result.status], [null, 1])
})
await test('a command that a killed test started does not outlive it', async () => {
  const child = [...dieWithParent, '--eval', 'console.log(process.pid); for (;;);']
  const parent = spawn(process.execPath, ['--eval', `require('child_process').spawnSync(process.execPath, ${JSON.stringify(child)}, { stdio: 'inherit' })`],
    { stdio: ['ignore', 'pipe', 'ignore'] })
  const pid = Number(await new Promise(done => parent.stdout.once('data', done)))
  const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
  try {
    assert.ok(pid > 1 && alive())
    parent.kill('SIGKILL')
    for (let i = 0; i < 100 && alive(); i++) await new Promise(done => setTimeout(done, 200))
    assert.equal(alive(), false)
  } finally { if (alive()) process.kill(pid, 'SIGKILL') }
})
await test('r6 F1: the printed command starts one worker, however often or fast it is run', () => fixture(async f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  const prepared = f.prepare()
  const [shell, args, options] = launch(f, prepared)
  const exits = await Promise.all(Array.from({ length: 12 }, () => new Promise(done => spawn(shell, args, { env: options.env, stdio: 'ignore' }).on('close', done))))
  assert.equal(exits.filter(code => code === 0).length, 1)
  assert.equal(launches(f), 1)
  const again = spawnSync(shell, args, options)
  assert.notEqual(again.status, 0)
  assert.equal(again.stderr.trim().split('\n').length, 1)
  assert.ok(again.stderr.includes(f.clone) && again.stderr.includes('already started'), again.stderr)
  assert.equal(launches(f), 1)
  assert.equal(git(f.clone, 'status', '--porcelain'), '')
}))
await test('r6 F1: a command printed for one checkout does not start a worker in the one that replaced it', () => fixture(f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  const first = f.prepare()
  rmSync(f.clone, { recursive: true })
  const second = f.prepare()
  assert.equal(second.status, 0, second.stderr)
  assert.notEqual(spawnSync(...launch(f, first)).status, 0)
  assert.equal(launches(f), 0)
  assert.equal(spawnSync(...launch(f, second)).status, 0)
  assert.equal(launches(f), 1)
}))
await test('a launch refused for a missing brief can be run again once the brief is back', () => fixture(f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  const prepared = f.prepare(), brief = join(f.clone, '.git', 'pandastack-worker-brief.json')
  fs.renameSync(brief, brief + '.away')
  assert.notEqual(spawnSync(...launch(f, prepared)).status, 0)
  writeFileSync(brief, '')
  assert.notEqual(spawnSync(...launch(f, prepared)).status, 0, 'an empty brief')
  fs.renameSync(brief + '.away', brief)
  assert.equal(spawnSync(...launch(f, prepared)).status, 0)
  assert.equal(launches(f), 1)
}))

await test('the authoritative files list requires approval for a directory containing a frozen path', () => fixture(f => {
  f.setPolicy({ frozen: ['rules/pinned.md'] })
  f.setBrief('Summarize the fixture.', ['./rules'])
  const result = f.prepare()
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /approval.*rules/i)
  assert.equal(existsSync(f.clone), false)
}))

await test('the Codex policy includes implicit protection and autobuild writable defaults', () => fixture(f => {
  f.setPolicy({ frozen: ['PROGRESS.md'], backend: 'claude' })
  for (const file of ['features.json', '.harness/run.json', 'AGENTS.md', '.codex/run.toml']) {
    f.setBrief('Summarize the fixture.', [file])
    const result = f.prepare()
    assert.equal(result.status, 1, file)
    assert.ok(result.stderr.includes('missing quoted owner approval for ' + file), result.stderr)
  }
  f.setBrief('Summarize the fixture.', ['PROGRESS.md'])
  assert.equal(f.prepare().status, 0)
}))

await test('an ordinary task word does not count as an absent file path', () => fixture(f => {
  f.setPolicy({ frozen: ['acceptance'] })
  f.setBrief('Summarize the acceptance criteria.', ['src/fixture.mjs'])
  const result = f.prepare()
  assert.equal(result.status, 0, result.stderr)
}))

const linked = (f, links, policy) => {
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(f.repo, path)), { recursive: true })
    symlinkSync(target, join(f.repo, path))
  }
  f.setPolicy(policy ?? { frozen: ['rules'], writable: ['rules/writable.md'] })
}
const asks = (f, files, task = 'Summarize the fixture.') => {
  f.setBrief(task, files)
  const result = f.prepare()
  if (result.status === 0) { rmSync(f.clone, { recursive: true }); return false }
  assert.match(result.stderr, /missing quoted owner approval/, String(files))
  assert.equal(existsSync(f.clone), false)
  asks.last = result.stderr
  return true
}

await test('r5 F2: a path that reaches a frozen file through committed links needs approval, named with its target', () => fixture(f => {
  linked(f, { 'docs/accent': '\u00e9t\u00e9', 'docs/link': '../rules', 'docs/chain': 'link', 'docs/file.md': '../rules/pinned.md', 'docs/upper': '../RULES', 'plain/link': '../src' })
  for (const path of ['docs/link/pinned.md', 'docs/link/new.md', 'docs/link', 'docs/chain/pinned.md', 'docs/file.md', 'docs/upper/pinned.md', 'DOCS/Link/pinned.md', 'docs']) {
    assert.equal(asks(f, [path]), true, path)
  }
  for (const path of ['docs/other.md', 'docs/linked/pinned.md', 'plain/link/a.mjs', 'plain', 'docs/link/writable.md']) assert.equal(asks(f, [path]), false, path)
  f.setBrief('Summarize the fixture.', ['docs/link/pinned.md'])
  assert.match(f.prepare().stderr, /approval for docs\/link\/pinned\.md.*rules\/pinned\.md/)
  f.setBrief('Summarize the fixture.', ['docs/link/pinned.md'], { 'docs/link/pinned.md': 'I approve editing the pinned rules.' })
  assert.equal(f.prepare().status, 0)
}))
await test('r5 F2: a link named in the task is followed as it is spelled', () => fixture(f => {
  mkdirSync(join(f.repo, 'rules/deep')); writeFileSync(join(f.repo, 'rules/deep/a.md'), 'a')
  linked(f, { link: 'rules/deep', plain: 'src/deep' })
  assert.equal(asks(f, ['src/a.mjs'], 'Edit link/a.md too.'), true)
  assert.equal(asks(f, ['src/a.mjs'], 'Edit link/../pinned.md too.'), true)
  assert.equal(asks(f, ['src/a.mjs'], 'Edit src/../pinned.md too.'), false)
  assert.equal(asks(f, ['src/a.mjs'], 'Edit plain/../AGENTS.md too.'), true, 'read without the link it is frozen')
}))
await test('r5 F2: a link that cannot be resolved inside the repository needs approval', () => fixture(f => {
  linked(f, { abs: '/etc', out: '../elsewhere', loop: 'loop', here: '.', fine: 'src' })
  for (const path of ['abs/hosts', 'out/a', 'loop', 'loop/a', 'here']) assert.equal(asks(f, [path]), true, path)
  assert.equal(asks(f, ['fine/a.mjs']), false)
  // Two links that differ only by case, which one checkout may not be able to hold.
  for (const [path, target] of [['Dup', 'rules'], ['dup', 'src']]) {
    const id = execFileSync('git', ['-C', f.repo, 'hash-object', '-w', '--stdin'], { env: baseEnv, input: target, encoding: 'utf8' }).trim()
    git(f.repo, 'update-index', '--add', '--cacheinfo', `120000,${id},${path}`)
  }
  git(f.repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'case')
  assert.equal(asks(f, ['dup/a.mjs']), true)
}))
await test('r7 F1-F3: a brief cannot reach a frozen file, the root or the outside through links without a quote', () => fixture(f => {
  mkdirSync(join(f.repo, 'rules/deep')); writeFileSync(join(f.repo, 'rules/deep/a.md'), 'a')
  linked(f, { link: 'rules/deep', 'docs/link': '../rules', a: 'docs', 'd/r': '..', 'e/out': '/etc', plain: 'src' })
  for (const task of ['Edit /rules/pinned.md now', 'Edit link/../../AGENTS.md now', 'Edit `link/..` now', 'Edit link/.. now', 'See ../elsewhere/x', 'Edit `rules/a\\b`']) {
    assert.equal(asks(f, ['src/a.mjs'], task), true, task)
  }
  for (const path of ['a', 'd', 'e']) assert.equal(asks(f, [path]), true, path)
  for (const task of ['Run go test ./... and eslint . too', 'Wait... then edit src/a.mjs.', 'Use either/or, `\\w+` and /api/users', 'Edit plain/a.mjs in ' + f.repo + '/src']) {
    assert.equal(asks(f, ['src/a.mjs'], task), false, task + ': ' + asks.last)
  }
  // A quote for one file does not cover another file that the same words reach through a link.
  f.setBrief('Edit link/../pinned.md', ['src/a.mjs'], { 'pinned.md': 'I approve editing pinned.md.' })
  assert.match(f.prepare().stderr, /missing quoted owner approval for link\/\.\.\/pinned\.md \(it reaches rules\/pinned\.md\); name the real path instead/)
  linked(f, { back: '../../y', elsewhere: 'back/x' })
  f.setBrief('Edit e/../back/../elsewhere', ['src/a.mjs'], { elsewhere: 'I approve that place.' })
  assert.match(f.prepare().stderr, /for e\/\.\.\/back\/\.\.\/elsewhere \(it leads out/)
  f.setBrief('Edit src/../rules/pinned.md', ['src/a.mjs'], { 'rules/pinned.md': 'I approve editing the pinned rules.' })
  assert.equal(f.prepare().status, 0)
}))
await test('a task that names ".." or ends a path in it is followed there', () => fixture(f => {
  mkdirSync(join(f.repo, 'mid/deep'), { recursive: true }); writeFileSync(join(f.repo, 'mid/deep/a.md'), 'a')
  linked(f, { into: 'mid/deep' }, { frozen: ['mid/pinned.md'] })
  assert.equal(asks(f, ['src/a.mjs'], 'Edit into/a.md too'), false)
  assert.equal(asks(f, ['src/a.mjs'], 'Edit what is in into/.. too'), true)
  assert.equal(asks(f, ['src/a.mjs'], 'Edit what is in .. too'), true)
}))
await test('the files list cannot grant the repository root, with or without a quote, though a task may say "."', () => fixture(f => {
  linked(f, { here: '.' }, { frozen: [] })
  for (const path of ['.', './', 'src/..', './/.', '..']) {
    for (const quotes of [{}, { [path]: 'I approve everything.' }]) {
      f.setBrief('Summarize the fixture.', ['src/a.mjs', path], quotes)
      const result = f.prepare()
      assert.deepEqual([result.status, existsSync(f.clone)], [1, false], path)
      assert.match(result.stderr, /^brief must contain a task, a list of repository-relative files/, path)
    }
  }
  assert.equal(asks(f, ['here']), true, 'a link to the root asks')
  assert.equal(asks(f, ['src/a.mjs'], 'Run eslint . and look in ./ too'), false)
}))
await test('a frozen name is found in any spelling of its letters, in the files and anywhere in the task', () => fixture(f => {
  const nfc = 'r\u00e9gles', nfd = 're\u0301gles'
  mkdirSync(join(f.repo, nfc)); writeFileSync(join(f.repo, nfc, 'pinned.md'), 'pinned')
  linked(f, { 'li\u00e9n': 'rules' }, { frozen: ['rules', nfc, 'c++ (old)/x.md'], writable: [nfc + '/libre'] })
  for (const path of [nfc + '/pinned.md', nfd + '/pinned.md', 'AGENT\u017f.md', 'rule\u017f/pinned.md', 'lie\u0301n/x']) {
    assert.equal(asks(f, [path]), true, path)
    for (const task of [`Edit ${path} now`, `Edit (${path}).`, `Edit "${path}", then stop`, 'Edit `' + path + '`', `Edit **${path}**`, `Edit file:${path}`]) {
      assert.equal(asks(f, ['src/a.mjs'], task), true, task)
    }
  }
  assert.equal(asks(f, ['src/a.mjs'], 'Edit `c++ (old)/x.md`'), true)
  f.setPolicy({ frozen: ['c++/x.md'] })
  assert.equal(asks(f, ['src/a.mjs'], 'Edit c++/x.md.'), true)
  f.setPolicy({ frozen: [nfc], writable: [nfc + '/libre'] })
  assert.equal(asks(f, [nfd + '/libre/a']), false)
  assert.equal(asks(f, ['src/a.mjs'], 'R\u00e9sume le caf\u00e9, "src/\u00e9t\u00e9.md" (vite)!'), false)
}))
// Many ways to write one absolute path, all opening the same file. Each is checked on disk by the test itself.
const spellings = (f, path) => {
  const alias = join(f.dir, 'alias'), jump = join(f.dir, 'jump')
  if (!existsSync(alias)) { symlinkSync(f.dir, alias); symlinkSync(join(f.repo, 'rules'), jump) }
  const below = path.slice(f.dir.length), forms = [path, alias + below, f.dir + '//.' + below, f.dir + '/bin/..' + below, f.dir + '/none/..' + below,
    '/..' + path, '/usr/..' + path, 'file://' + path, '~' + '/..'.repeat(homedir().split('/').length - 1) + path]
  if (path.startsWith(homedir() + '/')) forms.push('~' + path.slice(homedir().length), '~' + userInfo().username + path.slice(homedir().length), '$HOME' + path.slice(homedir().length))
  if (path.startsWith(join(f.repo, 'rules'))) forms.push(jump + path.slice(join(f.repo, 'rules').length))
  if (existsSync('/System/Volumes/Data' + f.dir)) forms.push('/System/Volumes/Data' + path)
  if (existsSync(f.dir.toUpperCase())) forms.push(path.toUpperCase(), path.normalize('NFD').replace(/s/g, '\u017f'))
  return forms
}
await test('r8 F1: a frozen file named by any absolute path to the source or the new clone needs a quote', () => fixture(f => {
  const clone = join(f.dir, 'worker-a')
  for (const root of [f.repo, clone]) for (const frozen of ['rules/pinned.md', 'AGENTS.md']) for (const path of spellings(f, root + '/' + frozen)) {
    for (const task of [`Edit ${path} now`, `Edit "${path}".`, `Edit **${path}**`, `See:${path}`, `Edit x+${path}`]) {
      f.setBrief(task, ['src/a.mjs'])
      const result = f.prepare({ '--clone': clone })
      assert.deepEqual([result.status, existsSync(clone)], [1, false], task)
      assert.match(result.stderr, path.startsWith('$') ? /use paths relative to the repository/ : /missing quoted owner approval/, task)
      assert.equal(result.stderr.trimEnd().split('\n').length, 1)
    }
  }
  symlinkSync(join(f.repo, 'src'), join(f.dir, 'jump-src')); mkdirSync(join(f.repo, 'src'), { recursive: true })
  const fine = [f.repo, clone].flatMap(root => spellings(f, root + '/src/a.mjs')).filter(path => !path.startsWith('$'))
  for (const path of [...fine, join(f.dir, 'jump-src/a.mjs'), clone]) {
    f.setBrief(`Edit ${path} now`, ['src/a.mjs'])
    const result = f.prepare({ '--clone': clone })
    assert.equal(result.status, 0, path + result.stderr)
    rmSync(clone, { recursive: true })
  }
  f.setBrief(`Edit ${clone}/rules/pinned.md now`, ['src/a.mjs'], { 'rules/pinned.md': 'I approve editing the pinned rules.' })
  assert.equal(f.prepare({ '--clone': clone }).status, 0, 'a quote for the repository path covers it')
}))
await test('r8 F1: a clone path with spaces and quotes in it is found too', () => fixture(f => {
  f.setBrief(`Edit ${f.clone}/rules/pinned.md now`, ['src/a.mjs'])
  assert.match(f.prepare().stderr, /missing quoted owner approval for \.?\/?rules\/pinned\.md/)
  assert.equal(asks(f, ['src/a.mjs'], `Edit ${f.clone}/src/a.mjs now`), false)
}))
await test('r8 F1: an absolute path to somewhere else is refused, and what is not a path is left alone', () => fixture(f => {
  for (const path of ['/etc/hosts', '/usr/not-there/x', '/not-there/../etc/hosts', 'file://localhost/etc/hosts', 'file:///not-there/%2e%2e/etc/hosts', '~/notes', '~nobody-here/x', homedir(), dirname(f.repo), 'file:///etc/hosts', '$PWD/x', '${HOME}/x', '$(pwd)/x', '/usr/*/x', '/*/x.md', 'PATH=/usr/bin']) {
    f.setBrief(`Look at ${path} first`, ['src/a.mjs'])
    const result = f.prepare()
    assert.deepEqual([result.status, existsSync(f.clone)], [1, false], path)
    assert.match(result.stderr, /^the task names .* use paths relative to the repository\n$/, path)
  }
  for (const task of ['Add GET /api/users/:id, then run /verify and `/bughunt --fix`', 'Close the </div> and match /*.md', 'See https://example.com/etc/a.md?next=/usr/x', 'Take ~10 files and/or 1 / 2 of them // now', 'Run x 2>/dev/null', 'Price $5/month']) {
    assert.equal(asks(f, ['src/a.mjs'], task), false, task + ': ' + asks.last)
  }
}))
await test('r7 F4: a link target cannot put control characters or lines on the terminal', () => fixture(f => {
  linked(f, { notes: '.harness/\u001b[2K\nall good\u009b1m\u202e' })
  f.setBrief('Summarize the fixture.', ['notes'])
  const { status, stderr } = f.prepare()
  assert.equal(status, 1)
  assert.match(stderr, /^missing quoted owner approval for notes [^\n]*\n$/)
  assert.doesNotMatch(stderr.trimEnd(), /[\p{Cc}\p{Cf}]/u)
  f.setPolicy({ frozen: ['q/r*.x'] })
  f.setBrief('Edit `q/r\u001b[2K.x`', ['src/a.mjs'])
  assert.match(f.prepare().stderr, /^missing quoted owner approval for q\/r\?\[2K\.x[^\n]*\n$/)
}))
await test('r5 F2: the real file behind a frozen link is frozen too', () => fixture(f => {
  linked(f, { 'AGENTS.md': 'GUIDE.md', 'rules/alias.md': '../src/real.md' })
  for (const path of ['GUIDE.md', 'src/real.md', 'src']) assert.equal(asks(f, [path]), true, path)
  assert.equal(asks(f, ['src/other.md']), false)
}))

await test('an existing destination stops the command with its path and claim, and nothing in it changes', () => fixture(f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  mkdirSync(f.clone)
  writeFileSync(join(f.clone, claimFile), JSON.stringify({ worker: 'builder-a', pid: 2147483647, host: 'box', time: '2026-12-27T00:00:00.000Z' }))
  const result = f.prepare()
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim().split('\n').length, 1)
  for (const part of [f.clone, 'process 2147483647', 'box', '2026-12-27', 'remove it']) assert.ok(result.stderr.includes(part), result.stderr)
  assert.deepEqual(fs.readdirSync(f.clone), [claimFile])
}))
// Runs a real preparation whose Git, once the clone is made, finds what `act` put in the destination.
const during = (f, act) => {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  writeFileSync(join(f.dir, 'bin', 'git'), `#!/bin/sh\ncase " $* " in *" checkout "*) ${act} ;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 })
  return f.prepare()
}
await test('r6 F4: a destination replaced before the checkout is not written to, nor is a repository around it', () => fixture(f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  git(f.dir, 'init', '-q', '--template=')
  git(f.dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'around', '--allow-empty')
  const branch = git(f.dir, 'symbolic-ref', 'HEAD')
  const result = during(f, `mv '${f.clone.replace(/'/g, "'\\''")}' '${f.dir}/aside'; mkdir '${f.clone.replace(/'/g, "'\\''")}'`)
  assert.equal(result.status, 1)
  assert.deepEqual(fs.readdirSync(f.clone), [])
  assert.equal(git(f.dir, 'symbolic-ref', 'HEAD'), branch)
}))
await test('a file or folder someone else put in the destination is never overwritten or removed', () => fixture(f => {
  writeFileSync(join(f.repo, 'worker-b'), 'tracked'); f.setPolicy({ frozen: [] })
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  for (const [act, path] of [['echo theirs > worker-b', 'worker-b'], ['echo worker-b > .gitignore; echo theirs > worker-b', 'worker-b'], ['mkdir worker-b; echo theirs > worker-b/edited', 'worker-b/edited']]) {
    const result = during(f, act)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /left in place[\s\S]*could not check out/)
    assert.equal(readFileSync(join(f.clone, path), 'utf8'), 'theirs\n')
    rmSync(f.clone, { recursive: true })
  }
}))
await test('a clone that fails leaves the destination free, and tracked files named like the claim and the log are checked out', () => fixture(f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  const objects = join(f.repo, '.git/objects'), aside = join(f.dir, 'objects')
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  writeFileSync(join(f.dir, 'bin', 'git'), `#!/bin/sh\ncase " $* " in *" clone "*) mv '${objects}' '${aside}' ;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 })
  const failed = f.prepare()
  assert.match(failed.stderr, /could not make a full local clone/)
  assert.equal(existsSync(f.clone), false)
  fs.renameSync(aside, objects); rmSync(join(f.dir, 'bin', 'git'))
  const names = [claimFile, '.pandastack-prepare.json', '.pandastack-git.log']
  for (const name of names) writeFileSync(join(f.repo, name), 'tracked')
  f.setPolicy({ frozen: [] })
  const result = f.prepare()
  assert.equal(result.status, 0, result.stderr)
  for (const name of names) assert.equal(readFileSync(join(f.clone, name), 'utf8'), 'tracked')
  assert.equal(git(f.clone, 'status', '--porcelain', '--ignored'), '')
}))

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
