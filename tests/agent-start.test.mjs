import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { agentStartMain } from '../scripts/agent-start.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const cli = join(root, 'scripts/pandastack.mjs')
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
    return spawnSync(process.execPath, [cli, 'agent', 'start', ...extra, ...flags], {
      cwd: dir, encoding: 'utf8', timeout: 30000,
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

const claimFile = '.pandastack-prepare.json'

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
  const listing = Array.from({ length: 25000 }, (_, i) => 'module/'.padEnd(90, 'x') + i + '\0').join('')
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

await test('a retry reclaims its stale marked fixture and leaves an active claim intact', () => fixture(f => {
  f.setBrief('Summarize the fixture.', ['src/fixture.mjs'])
  mkdirSync(f.clone, { mode: 0o700 })
  const file = join(f.clone, claimFile)
  const claim = { version: 1, destination: f.clone, source: f.repo, worker: 'builder-a',
    pid: process.pid, childPid: null, nonce: '11111111-1111-4111-8111-111111111111' }
  writeFileSync(file, JSON.stringify(claim), { mode: 0o600 })
  const sentinel = join(f.clone, '.pandastack-checkout')
  writeFileSync(sentinel, 'fixture')
  assert.throws(() => process.kill(2147483647, 0), { code: 'ESRCH' })
  const active = f.prepare()
  assert.equal(active.status, 1, active.stderr)
  assert.ok(existsSync(sentinel))
  writeFileSync(file, JSON.stringify({ ...claim, pid: 2147483647 }))
  const recovered = f.prepare()
  assert.equal(recovered.status, 0, recovered.stderr)
  assert.equal(existsSync(sentinel), false)
  assert.equal(existsSync(file), false)
}))

await test('a dead recovery owner frees the claim while a live recovery keeps it', () => fixture(async f => {
  const { withCloneClaim } = await import('../scripts/agent-start-claim.mjs')
  const options = { destination: f.clone, source: f.repo, worker: 'builder-a' }
  const nonce = '11111111-1111-4111-8111-111111111111'
  const dead = 2147483647
  assert.throws(() => process.kill(dead, 0), { code: 'ESRCH' })
  mkdirSync(f.clone, { mode: 0o700 })
  writeFileSync(join(f.clone, claimFile), JSON.stringify({
    ...options, version: 1, pid: dead, childPid: null, nonce,
  }), { mode: 0o600 })
  const lock = join(f.clone, '.pandastack-reclaim-' + nonce)
  mkdirSync(lock, { mode: 0o700 })
  const ownerNonce = '22222222-2222-4222-8222-222222222222'
  const holder = pid => join(lock, 'owner-' + pid + '-' + ownerNonce)
  writeFileSync(holder(process.pid), '', { mode: 0o600 })
  const stage = ({ stage }) => { mkdirSync(stage); writeFileSync(join(stage, 'fixture'), 'ready') }
  await assert.rejects(withCloneClaim(options, stage), /already being recovered/)
  assert.equal(existsSync(holder(process.pid)), true)
  rmSync(holder(process.pid))
  writeFileSync(holder(dead), '', { mode: 0o600 })
  await withCloneClaim(options, stage)
  assert.equal(readFileSync(join(f.clone, 'fixture'), 'utf8'), 'ready')
  assert.equal(existsSync(lock), false)
}))

await test('an aborted preparation cleans its own marked fixture without launching a child', () => fixture(async f => {
  const { withCloneClaim } = await import('../scripts/agent-start-claim.mjs')
  const controller = new AbortController()
  await assert.rejects(withCloneClaim({
    destination: f.clone, source: f.repo, worker: 'builder-a', signal: controller.signal,
  }, async ({ stage }) => {
    assert.ok(existsSync(join(f.clone, claimFile)))
    mkdirSync(stage)
    writeFileSync(join(stage, 'partial-file'), 'fixture')
    controller.abort()
  }), /interrupted/)
  assert.equal(existsSync(f.clone), false)
}))

await test('publication rejects a filename colliding with the prepare marker on case-insensitive storage', () => fixture(async f => {
  const { withCloneClaim } = await import('../scripts/agent-start-claim.mjs')
  const options = { destination: f.clone, source: f.repo, worker: 'builder-a' }
  await assert.rejects(withCloneClaim(options, ({ stage }) => {
    mkdirSync(stage)
    writeFileSync(join(stage, '.PandaStack-Prepare.json'), 'tracked fixture')
  }), /reserved prepare path/)
  assert.equal(existsSync(f.clone), false)
}))

await test('a partial initial claim write leaves the destination available for retry', () => fixture(async f => {
  const { withCloneClaim } = await import('../scripts/agent-start-claim.mjs')
  const options = { destination: f.clone, source: f.repo, worker: 'builder-a' }
  const original = fs.writeFileSync
  fs.writeFileSync = (file, data, mode) => {
    if (file === join(f.clone, claimFile) || typeof file === 'number') {
      original(file, '{', mode)
      throw Object.assign(new Error('fixture short write'), { code: 'ENOSPC' })
    }
    return original(file, data, mode)
  }
  syncBuiltinESMExports()
  const prepare = ({ stage }) => { mkdirSync(stage); writeFileSync(join(stage, 'file'), 'ready') }
  try {
    await assert.rejects(withCloneClaim(options, prepare), { code: 'ENOSPC' })
    assert.equal(existsSync(f.clone), false)
  } finally {
    fs.writeFileSync = original
    syncBuiltinESMExports()
  }
  await withCloneClaim(options, prepare)
  assert.equal(readFileSync(join(f.clone, 'file'), 'utf8'), 'ready')
}))

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
