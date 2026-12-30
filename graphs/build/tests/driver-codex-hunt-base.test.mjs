// driver-codex-hunt-base.test.mjs: a Codex build whose final hunt Codex declined goes on once another provider's
// hunt passed at that commit, whatever state the local copy of the base branch is in. origin/main is the base the
// hunt was made against; a local main that is behind it, or was never created, changes nothing about that review.
// End to end against a throwaway git repo and the frozen fake codex. No network, no real codex, no claude.
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger as emptyHunt, saveRun, writeLedger as writeLedgerOfHunt } from '../../../core/skills/findings/findings.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const DRIVER = join(here, '..', 'skills', 'build-app', 'driver', 'driver.mjs')
const FAKE_CODEX = join(here, '..', '..', '..', 'acceptance', 'codex-parity', 'cp-02f-fake-codex.cjs')
const FAKE_QA = join(here, 'fixtures', 'fake-qa-loop.mjs')
const APP = 'toy'
const INT = `integration/${APP}`
const BACKLOG = {
  version: 1, app: APP, integrationBranch: INT, requirements: ['R1'],
  slices: [{ id: 'S1', title: 'slice 1', goal: 'build 1', requirements: ['R1'], acceptance: [{ id: 'S1-AC1', criterion: 'S1 works', fails_when: 'S1 breaks' }], depends_on: [] }],
}

// origin/HEAD is origin/main, one commit ahead of `behind`; integration/toy is branched from origin/main.
function repo(dir) {
  const root = join(dir, 'repo'), remote = join(dir, 'remote.git')
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', stdio: 'pipe' }).trim()
  const commit = (path, text, subject) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); git('add', '-A'); git('commit', '-q', '-m', subject) }
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  execFileSync('git', ['init', '-q', '-b', 'main', root])
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  commit('README.md', 'toy\n', 'init')
  const behind = git('rev-parse', 'HEAD')
  commit('src/base.js', 'export const base = 1\n', 'merged on origin')
  git('remote', 'add', 'origin', remote)
  git('push', '-q', 'origin', 'main')
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  git('switch', '-q', '-c', INT)
  commit('docs/backlog.json', JSON.stringify(BACKLOG, null, 2), 'blueprint: design and backlog for toy')
  return { root, git, behind }
}

// The fake codex: S1 builds, and every other prompt (a step of the real hunt CLI) is declined.
function fakeCodex(dir) {
  const fake = join(dir, 'fake-codex'), codex = join(dir, 'codex')
  mkdirSync(fake)
  writeFileSync(codex, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CODEX}" "$@"\n`)
  chmodSync(codex, 0o755)
  writeFileSync(join(fake, 'script.json'), JSON.stringify({
    roles: [{ role: 'S1', prefix: 'UNATTENDED BUILD (PandaStack /build-app, Codex). Slice S1:' }, { role: 'hunt', prefix: '' }],
    replies: {
      S1: { json: JSON.stringify({ status: 'done', reason: 'done', questions: [] }), writes: { 'src/S1.js': 'export const S1 = 1\n', 'tests/S1.test.js': 'test S1\n' } },
      hunt: { refuse: true },
    },
  }))
  return { fake, codex }
}

function drive(dir, root, { fake, codex }) {
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true })
  const env = {
    ...process.env, HOME: home, HARNESS_BUILD_CODEX_BIN: codex, FAKE_CODEX_DIR: fake,
    HARNESS_BUILD_VERIFY: 'echo "VERIFY: PASS"', HARNESS_BUILD_MAX_SLEEP_MS: '50', PANDASTACK_NOTIFY: '',
    HARNESS_BUILD_QA_LOOP: FAKE_QA, FAKE_QA_LOG: join(dir, 'qa.log'), HARNESS_BUILD_BUGHUNT: '1', HARNESS_BUILD_HUNT_CLI: '',
  }
  delete env.AUTOBUILD_CODEX_BIN
  const r = spawnSync(process.execPath, [DRIVER, 'run', '--repo', root, '--app', APP, '--no-pr', '--backend', 'codex'], { encoding: 'utf8', env, timeout: 40_000 })
  const file = join(root, '.git', 'harness-build', APP, 'status.json')
  return { code: r.status, out: r.stdout + r.stderr, message: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).message : '' }
}

// Another provider's finished hunt with no findings, at the commit and range the intake recorded.
function passingHunt(root) {
  const hunts = join(root, '.git', 'bughunt')
  const [state] = readdirSync(hunts).map(name => join(hunts, name)).filter(d => existsSync(join(d, 'intake.json')))
  const intake = JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')), file = join(state, 'ledger.json')
  if (existsSync(file)) writeFileSync(join(state, 'ledger-codex.json'), readFileSync(file, 'utf8'))
  const coverage = intake.lenses.routed.map(lens => ({ lens, status: 'covered', areas: 1, note: '' }))
  writeLedgerOfHunt(file, saveRun(emptyHunt(intake.key), intake, { status: 'done', mode: 'discover', head: intake.target.head, findings: [], coverage }, '2026-01-01T00:00:00.000Z'))
  return intake.target
}

await test('after Codex declined a hunt step, another provider\'s passing hunt counts when local main is behind origin/main or missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'build-codex-base-'))
  try {
    const { root, git, behind } = repo(dir)
    const codex = fakeCodex(dir)
    const declined = drive(dir, root, codex)
    assert.equal(declined.code, 3, `the declined hunt brakes the build: ${declined.out}\n${declined.message}`)
    const target = passingHunt(root)
    assert.deepEqual([target.head, target.mergeBase], [git('rev-parse', INT), git('rev-parse', 'origin/main')], 'the passing hunt covers the integration head from origin/main')

    // With local main level with origin/main the build goes on, so below only the local branch differs.
    const level = drive(dir, root, codex)
    assert.equal(level.code, 0, `local main level with origin/main: ${level.out}\n${level.message}`)

    git('branch', '-q', '-f', 'main', behind)
    const stale = drive(dir, root, codex)
    git('branch', '-q', '-D', 'main')
    const missing = drive(dir, root, codex)
    assert.equal(git('rev-parse', INT), target.head, 'the integration head is still the hunted commit')
    assert.deepEqual({ behind: stale.code, missing: missing.code }, { behind: 0, missing: 0 },
      `BUGHUNT-F1 a passing hunt at the integration head is ignored because of the local base branch (exit codes: behind origin ${stale.code}, missing ${missing.code})\nbehind: ${stale.message}\nmissing: ${missing.message}`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
