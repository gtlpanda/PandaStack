import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import { test as workflowTest, REPO } from '../../../scripts/workflow-harness.mjs'
import { safeGit } from '../skills/bughunt/git-env.mjs'
import { gateDecision } from '../skills/bughunt/gate.mjs'
import { publishNativeRefusal, nativeArtifactHash } from '../skills/bughunt/native-status.mjs'

const test = import.meta.main ? nodeTest : workflowTest
const cli = join(REPO, 'scripts/pandastack.mjs')

await test('shell text about refusal commands is independent of PR checks', () => {
  for (const command of ['cat refusal-cli.mjs', 'node scripts/pandastack.mjs refusal list',
    'cat refusal-resolution.mjs && echo resolveIncident']) assert.equal(gateDecision(command, REPO), null)
})

await test('command help describes the limits of owner confirmation', () => {
  const r = spawnSync(process.execPath, [cli, 'refusal', '--help'], { encoding: 'utf8' })
  assert.equal(r.status, 0)
  assert.match(r.stdout, /terminal automation/i)
  assert.match(r.stdout, /same.user/i)
})

await test('owner CLI lists, shows and records a decision only in the named disposable repository', () => {
  const repo = mkdtempSync(join(realpathSync(tmpdir()), 'owner-cli-'))
  try {
    assert.ok(safeGit(repo, ['init', '-q']).ok)
    const common = join(repo, '.git')
    const run = (...args) => spawnSync(process.execPath, [cli, 'refusal', ...args, '--repo', repo],
      { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_DIR: join(repo, 'missing') } })
    const ok = (...args) => {
      const r = run(...args)
      assert.equal(r.status, 0, r.stderr)
      return JSON.parse(r.stdout)
    }
    assert.deepEqual(ok('list'), [])
    publishNativeRefusal({ common, runDir: join(common, 'bughunt/topic/native/run'),
      intake: { target: { kind: 'branch', label: 'topic', base: 'main', head: 'a'.repeat(40) } },
      leaf: { role: 'hunter', id: '001-hunter', label: 'fixture' },
      protocol: { path: 'bughunt/topic/native/run/001-hunter.jsonl', sha256: 'b'.repeat(64), bytes: 1, event: 'error', line: 1 } })
    const file = join(common, 'native-hunt-refusal.json'), original = readFileSync(file)
    const digest = nativeArtifactHash(original), id = digest.slice(0, 12)
    const rows = ok('list')
    assert.deepEqual(rows.map(r => [r.digest, r.state]), [[digest, 'active']])
    assert.equal(ok('show', id).target.label, 'topic')
    for (const args of [['resolve', id], ['resolve', id, '--reason', ' '], ['show', id, '--reason', 'text'],
      ['list', '--repo', repo], ['resolve', id, '--reason', 'first', '--reason', 'other'], ['resolve', id, '--force', 'true']]) {
      assert.notEqual(run(...args).status, 0)
    }
    assert.equal(ok('show', id).decision, null)
    const denied = run('resolve', id, '--reason', 'Reviewed locally')
    assert.notEqual(denied.status, 0)
    assert.match(denied.stderr, /terminal|agent/)
    assert.equal(ok('show', id).decision, null)
    assert.deepEqual(readFileSync(file), original)
  } finally { rmSync(repo, { recursive: true, force: true }) }
})

await test('repository lookup follows symlinks before traversing parent directories', async () => {
  const { mkdirSync, symlinkSync, writeFileSync } = await import('node:fs')
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'repo-choice-'))
  try {
    const intended = join(root, 'intended'), child = join(intended, 'child')
    mkdirSync(child, { recursive: true })
    for (const repo of [root, intended]) assert.ok(safeGit(repo, ['init', '-q']).ok)
    symlinkSync(child, join(root, 'alias'))
    writeFileSync(join(root, '.git', 'native-hunt-refusal.json'), '{}')
    for (const path of ['alias/..', root + '/alias/..']) {
      const result = spawnSync(process.execPath, [cli, 'refusal', 'list', '--repo', path], { cwd: root, encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(JSON.parse(result.stdout), [])
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
