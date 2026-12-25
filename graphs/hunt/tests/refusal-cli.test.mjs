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
const helper = join(REPO, 'graphs/hunt/skills/bughunt')
const cli = join(REPO, 'scripts/pandastack.mjs')
const action = 'refusal resolve abcdef --reason reviewed'
const commands = ['pandastack ' + action, 'node scripts/pandastack.mjs ' + action,
  'node --no-warnings ./graphs/hunt/skills/bughunt/refusal-cli.mjs resolve abcdef --reason reviewed',
  'env FOO=1 /opt/bin/pandastack ' + action, 'bash -lc "node /repo/scripts/pandastack.mjs ' + action + '"',
  'cd /tmp && command pandastack refusal "resolve" abcdef --reason why', 'eval "pandastack ' + action + '"',
  'node -e "import(\'./refusal-resolution.mjs\').then(m => m.resolveIncident())"',
  'printf "pandastack ' + action + '" | sh']

await test('owner mutation is denied across direct, wrapped and helper calls before Git checks', () => {
  for (const command of commands) assert.match(gateDecision(command, REPO) ?? '', /owner/i, command)
  for (const command of ['pandastack refusal list', 'node scripts/pandastack.mjs refusal show abcdef',
    'node refusal-cli.mjs show abcdef', 'echo "pandastack refusal resolve"', 'node --test graphs/hunt/tests/refusal-resolution.test.mjs']) {
    assert.equal(gateDecision(command, REPO), null, command)
  }
})

await test('Claude and Codex Bash PreToolUse entrypoints emit owner denial for resolution', () => {
  for (const env of [{ CLAUDECODE: '1' }, { CODEX_THREAD_ID: 'fixture' }]) {
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: commands[4] }, cwd: REPO })
    const result = spawnSync(process.execPath, [join(helper, 'gate.mjs')], { input, encoding: 'utf8', env: { ...process.env, ...env } })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'deny')
  }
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
    const row = ok('resolve', id, '--reason', 'Reviewed locally')
    assert.equal(row.state, 'resolved_with_limitation')
    assert.equal(row.decision.reason, 'Reviewed locally')
    assert.deepEqual(ok('show', id), row)
    assert.deepEqual(ok('list'), [row])
    assert.notEqual(run('resolve', id, '--reason', 'again').status, 0)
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
