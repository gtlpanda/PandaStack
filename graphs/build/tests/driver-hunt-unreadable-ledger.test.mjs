// driver-hunt-unreadable-ledger.test.mjs — a /build-app run whose bug hunt meets an earlier hunt's
// ledger.json that cannot be set aside (not JSON, or its capped heads cannot be told). The run must
// stop with a final status that names the ledger to check, never die, and leave the ledger where it was.
// The real driver runs against a throwaway git repo and the fake `claude` (fixtures/fake-claude.mjs).
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { test, summary } from '../../../scripts/workflow-harness.mjs'
import { nameKey } from '../../hunt/skills/bughunt/intake.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const DRIVER = join(here, '..', 'skills', 'build-app', 'driver', 'driver.mjs')
const FAKE = join(here, 'fixtures', 'fake-claude.mjs')
const APP = 'toy'
const INT = `integration/${APP}`
const BACKLOG = {
  version: 1, app: APP, integrationBranch: INT, requirements: ['R1'],
  slices: [{ id: 'S1', title: 'slice 1', goal: 'build 1', requirements: ['R1'], depends_on: [], acceptance: [{ id: 'S1-AC1', criterion: 'S1 works', fails_when: 'S1 breaks' }] }],
}

// A repo whose only slice has already landed, so the run goes straight to the final QA and the hunt.
function landedRepo(home) {
  const root = join(home, 'repo')
  mkdirSync(join(root, 'docs'), { recursive: true })
  const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  writeFileSync(join(root, 'README.md'), 'toy\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  git('switch', '-q', '-c', INT)
  writeFileSync(join(root, 'docs', 'backlog.json'), JSON.stringify(BACKLOG, null, 2))
  git('add', '-A')
  git('commit', '-q', '-m', 'blueprint: design and backlog for toy')
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'S1.js'), 'export const S1 = 1\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'S1: C1: build S1')
  return root
}

for (const [why, text] of [
  ['a truncated ledger.json', '{'],
  ['capped heads that are not a list', JSON.stringify({ version: 1, key: 'k', findings: [], coverage: [], runs: [], cappedHeads: 'x' })],
  ['a finished capped run with no head', JSON.stringify({ runs: [{ status: 'done', capped: true }] })],
]) await test(`a build whose earlier hunt left ${why} ends with a final status, never a crash`, () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'build-app-ledger-')))
  try {
    const root = landedRepo(home)
    const huntState = join(root, '.git', 'bughunt', nameKey('', INT))
    mkdirSync(huntState, { recursive: true })
    writeFileSync(join(huntState, 'ledger.json'), text)

    const scriptFile = join(home, 'script.json')
    writeFileSync(scriptFile, JSON.stringify([{ qa: 'done' }, { hunt: 'done', findings: [] }]))
    const r = spawnSync(process.execPath, [DRIVER, 'run', '--repo', root, '--app', APP, '--no-pr'], {
      encoding: 'utf8', timeout: 60_000,
      env: {
        ...process.env, PANDASTACK_PROVIDER: 'claude', HARNESS_BUILD_CLAUDE_BIN: FAKE, FAKE_CLAUDE_SCRIPT: scriptFile,
        HARNESS_BUILD_VERIFY: 'echo "VERIFY: PASS"', HARNESS_BUILD_MAX_SLEEP_MS: '50', PANDASTACK_NOTIFY: '', HARNESS_BUILD_BUGHUNT: '1',
      },
    })
    const out = r.stdout + r.stderr
    const state = join(root, '.git', 'harness-build', APP)
    // The run got as far as the hunt: anything that stops it earlier is another problem.
    assert.ok(existsSync(join(state, 'logs', 'driver.log')), out)
    assert.match(readFileSync(join(state, 'logs', 'driver.log'), 'utf8'), /The QA graph ran once over the whole branch/, out)

    const status = JSON.parse(readFileSync(join(state, 'status.json'), 'utf8'))
    assert.ok(!['running', 'waiting'].includes(status.state) && status.exitCode === r.status,
      `the driver died on an unreadable hunt ledger without a final status (exit ${r.status}, status.json still says "${status.state}": ${status.message})\n${out}`)
    assert.deepEqual([status.state, r.status], ['braked', 3], out)
    assert.match(status.message, /bughunt\/[\w.-]+\/ledger\.json/, 'it names the ledger to check')
    assert.equal(readFileSync(join(huntState, 'ledger.json'), 'utf8'), text, 'the ledger stays where it was')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

await test('the native Codex hunt stops before any model call and names the ledger to check', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'build-app-ledger-')))
  try {
    const root = landedRepo(home), huntState = join(root, '.git', 'bughunt', nameKey('', INT))
    mkdirSync(huntState, { recursive: true })
    writeFileSync(join(huntState, 'ledger.json'), JSON.stringify({ runs: [{ status: 'done', capped: true }] }))
    const cli = join(here, '..', '..', 'hunt', 'skills', 'bughunt', 'native-cli.mjs')
    const r = spawnSync(process.execPath, [cli, '--repo', root, '--base', 'main', '--mode', 'fix', '--codex-bin', join(home, 'no-codex')], { encoding: 'utf8', timeout: 60_000 })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /hunt preparation: ledger: .*bughunt\/[\w.-]+\/ledger\.json's capped heads cannot be told/, r.stdout + r.stderr)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

if (summary().fail > 0) process.exitCode = 1
