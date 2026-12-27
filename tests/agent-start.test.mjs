import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'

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
  const prepare = (changes = {}, extra = ['--prepare']) => {
    const flags = Object.entries({ ...options, ...changes }).filter(([, value]) => value !== null).flat()
    return spawnSync(process.execPath, [cli, 'agent', 'start', ...extra, ...flags], {
      cwd: dir, encoding: 'utf8', timeout: 30000,
      env: { ...baseEnv, PATH: bin + delimiter + baseEnv.PATH, FIXTURE_CALLS: calls, FIXTURE_CENSUS: census },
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
    await run({ dir, repo, clone, brief, census, setBrief, setPolicy, prepare, calls })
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

await test('task path hints normalize mentions, markup, punctuation and relative segments', () => fixture(f => {
  for (const hint of ['@protected.md', '_protected.md_', '`scripts/../protected.md`.', '[protected](./protected.md)']) {
    f.setBrief('Reference ' + hint + ' in the summary.', ['src/fixture.mjs'])
    const result = f.prepare()
    assert.equal(result.status, 1, hint)
    assert.match(result.stderr, /approval.*protected\.md/i)
    assert.equal(existsSync(f.clone), false)
  }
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
  const sentinel = join(f.clone, 'interrupted-checkout')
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

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
