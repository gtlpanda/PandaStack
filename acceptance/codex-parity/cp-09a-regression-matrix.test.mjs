// CP-09a acceptance: autobuild and bughunt on Codex, before their launches move onto the shared
// launcher (spec/contracts/codex-parity-cp-09.md). It pins what every Codex step receives today and
// how each stage failure ends, so the migration in CP-09e and CP-09f cannot change either without an
// explicit amendment here. Wiring proof with a stand-in codex; no real provider, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const { project, run } = await import(pathToFileURL(resolve(ROOT, 'graphs/autobuild/tool/test-fixtures/project.mjs')))
const { isolation } = await import(pathToFileURL(resolve(ROOT, 'graphs/hunt/skills/bughunt/evidence.mjs')))
const HERE = join(ROOT, 'acceptance/codex-parity')
const REVIEW_STATUS = join(ROOT, 'graphs/hunt/skills/bughunt/review-status.mjs')
// The repair stages need a reproduction, which runs only under Linux namespace isolation (evidence.mjs).
const NO_REPRO = !isolation().pidns && 'reproductions need Linux namespace isolation (bughunt evidence.mjs)'
const MODELS = { AUTOBUILD_MODEL: 'gpt-x-main', AUTOBUILD_SUBAGENT_MODEL: 'gpt-x-sub', AUTOBUILD_PROBE_MODEL: 'gpt-x-probe' }
const BUILD = { build: 'F-1', files: { 'src/feature.js': 'export function feature() { return -1; }\n' } }

// One autobuild run against the recording codex, with a Claude tripwire in place of claude.
function matrixRun({ script, hunt = true, mode = 'clean', failRole = '', limits = {}, files = null } = {}) {
  const root = project(['F-1'], limits)
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  if (files) { for (const [name, body] of Object.entries(files)) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), body) } git('add', '.'); git('commit', '-qm', 'fixture files') }
  git('branch', 'main')
  const file = join(root, 'autobuild.json')
  // Effort and concurrency are set here, not read from this machine's agent-config.json.
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), bughuntBase: 'main', maxConcurrentSubagents: 3, codex: { reasoningEffort: 'low' } }))
  git('commit', '-qam', 'config')
  const record = join(root, '.harness-script.json.cp09'), tripwire = join(root, '.harness-script.json.claude')
  const result = run(root, script, {
    ...MODELS, AUTOBUILD_BACKEND: 'codex', AUTOBUILD_BUGHUNT: hunt ? '1' : '0', FAKE_HUNT_MODE: mode,
    AUTOBUILD_CODEX_BIN: join(HERE, 'cp-09a-recording-codex.mjs'), AUTOBUILD_CLAUDE_BIN: join(HERE, 'cp-09a-claude-tripwire.mjs'),
    CP09_RECORD: record, CP09_CLAUDE_TRIPWIRE: tripwire, CP09_FAIL_ROLE: failRole,
    // A parent thread and a parent provider pin must not reach a Codex step.
    CODEX_THREAD_ID: 'parent-thread', PANDASTACK_PROVIDER: 'claude',
  })
  const launches = existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  const status = JSON.parse(execFileSync(process.execPath, [REVIEW_STATUS, 'status', '--repo', root, '--head', 'HEAD', '--base', 'main'], { encoding: 'utf8' }))
  return { ...result, root, launches, status, claudeLaunched: existsSync(tripwire) }
}
const shape = args => args.map(arg => isAbsolute(arg) ? '<path>' : arg)
const roles = launches => [...new Set(launches.map(launch => launch.role))].sort()

const COMMON = ['exec', '--json', '--color', 'never', '--sandbox']
const SESSION = (sandbox, model, effort) => [...COMMON, sandbox, '-c', 'approval_policy="never"', '--model', model,
  '-c', `model_reasoning_effort="${effort}"`, '-c', 'agents.default_subagent_model="gpt-x-sub"',
  '-c', 'agents.max_concurrent_threads_per_session=3', '-']
const LEAF = sandbox => [...COMMON, sandbox, '--skip-git-repo-check', '-c', 'approval_policy="never"', '--model', 'gpt-x-sub',
  '-c', 'model_reasoning_effort="low"', '--output-schema', '<path>', '--output-last-message', '<path>', '-']
// Today's command line per step. None passes --ignore-user-config: the Codex review gate is a user
// hook in ~/.codex/hooks.json, and that flag stops user hooks from running (D128 decision 3).
const EXPECTED = {
  builder: SESSION('workspace-write', 'gpt-x-main', 'low'),
  review: SESSION('workspace-write', 'gpt-x-main', 'low'),
  probe: SESSION('read-only', 'gpt-x-probe', 'high'),
  'impact-mapper': LEAF('read-only'),
  hunter: LEAF('read-only'),
  skeptic: LEAF('read-only'),
  reproducer: LEAF('workspace-write'),
}

// One run that reaches every step the fixtures can reach on any machine: a usage limit (so a probe),
// a build, the final review, and a hunt whose finding is confirmed but not reproduced (so a skeptic
// and a reproducer). Shared by the next two tests. Order, from graphs/autobuild/tool/lib/loop.mjs: once
// every feature passes, the final review (`reviewIfDue({ final: true })`) runs and must commit before
// `runBughunt` starts, so the review launch always precedes the hunt that ends this run with exit 12.
// CI: autobuild.json's "Codex parity acceptance" gate step runs acceptance/codex-parity/*.test.mjs, and
// .github/workflows/test.yml runs that gate on every PR.
let full
const fullRun = () => full ??= matrixRun({ mode: 'unresolved', limits: { finalReview: true },
  script: [{ error: "You've hit your usage limit" }, { ok: true }, BUILD, { review: true }] })

const expectedRoles = Object.keys(EXPECTED).filter(role => !NO_REPRO || role !== 'reproducer').sort()
function assertSkippedReproductions({ root, launches, status }) {
  assert.ok(!launches.some(launch => launch.role === 'reproducer'))
  assert.equal(status.hunted, true, JSON.stringify(status))
  assert.equal(status.disposition, 'changes_requested', JSON.stringify(status))
  const ledger = JSON.parse(readFileSync(join(root, '.git', 'bughunt', status.key, 'ledger.json'), 'utf8'))
  assert.ok(ledger.findings.length > 0)
  for (const finding of ledger.findings) {
    assert.equal(finding.verification_status, 'confirmed')
    assert.deepEqual(finding.reproduction_artifact, {
      written: false, skipped: true, reason: 'Required non-root execution isolation is unavailable',
    })
  }
}

test('every Codex step autobuild and its hunt launch gets today\'s exact command line and the configured model', () => {
  const got = fullRun()
  assert.equal(got.code, 12, got.out) // the unresolved finding keeps the hunt short of pass
  // No step outside the pinned set launches, and every pinned step does.
  assert.deepEqual(roles(got.launches), expectedRoles)
  if (NO_REPRO) assertSkippedReproductions(got)
  for (const launch of got.launches) assert.deepEqual(shape(launch.args), EXPECTED[launch.role], `${launch.role} ${launch.label ?? ''}`)
  assert.equal(got.claudeLaunched, false, 'no Claude launch on a Codex run')
})

test('every Codex step is told it runs on Codex and never joins the parent\'s Codex thread', () => {
  const got = fullRun()
  assert.deepEqual(roles(got.launches), expectedRoles)
  if (NO_REPRO) assertSkippedReproductions(got)
  for (const launch of got.launches) {
    const where = `${launch.role} ${launch.label ?? ''}`
    assert.equal(launch.env.PANDASTACK_PROVIDER, 'codex', where)
    assert.equal(launch.env.AUTOBUILD_BACKEND, 'codex', where)
    assert.equal(launch.threadId, false, where)
  }
  // autobuild's own steps, in launch order: the failed build, the probe, the build, the final review.
  const own = got.launches.filter(launch => launch.env.PANDASTACK_HUNT_ROLE === undefined).map(launch => launch.env.AUTOBUILD_ROLE)
  assert.deepEqual(own, ['builder', 'probe', 'builder', 'review'])
  for (const launch of got.launches.filter(launch => launch.env.PANDASTACK_HUNT_ROLE !== undefined)) {
    assert.equal(launch.env.AUTOBUILD_ROLE, 'hunt')
    assert.equal(launch.env.PANDASTACK_HUNT_LABEL, launch.label)
  }
  assert.ok(got.launches.some(launch => /^hunt: [a-z]+$/.test(launch.label ?? '')))
})

// Each analysis stage the fixtures reach, failed in turn. A failed stage must stop the hunt with
// exit 12, record no finished review (so the PR gate stays shut), and never fall back to Claude.
for (const [role, mode] of [['impact-mapper', 'clean'], ['hunter', 'clean'], ['skeptic', 'unresolved'], ['reproducer', 'unresolved']]) {
  test(`a failed ${role} stops the hunt short of a finished review, without Claude`, () => {
    const got = matrixRun({ mode, failRole: role, script: [BUILD] })
    assert.equal(got.code, 12, got.out)
    if (role === 'reproducer' && NO_REPRO) assertSkippedReproductions(got)
    else {
      assert.ok(got.launches.some(launch => launch.role === role), `${role} never launched`)
      assert.match(got.out, /Native hunt .+ failed \(exit 1; normal\)/)
      assert.equal(got.status.hunted, false, JSON.stringify(got.status))
    }
    assert.doesNotMatch(got.out, /every feature passes\. Done/)
    assert.equal(got.claudeLaunched, false)
  })
}

const REPAIR_FILES = {
  'src/feature.js': 'export function feature() { return 0; }\n',
  'package.json': JSON.stringify({ name: 'cp-09a-repair', type: 'module', scripts: { test: 'node --test tests/*.test.mjs' } }),
  'tests/existing.test.mjs': "import { test } from 'node:test'; import assert from 'node:assert/strict'; test('baseline', () => assert.equal(1, 1));\n",
}
for (const role of ['repairer', 'fix-verifier']) {
  test(`a failed ${role} lands no fix and finishes no review, without Claude`, { skip: NO_REPRO }, () => {
    const got = matrixRun({ mode: 'repair', failRole: role, script: [BUILD], files: REPAIR_FILES })
    assert.equal(got.code, 12, got.out)
    assert.ok(got.launches.some(launch => launch.role === role), `${role} never launched`)
    assert.equal(got.status.hunted, false, JSON.stringify(got.status))
    // The built (buggy) code is what stays: no repair reached the branch.
    assert.equal(readFileSync(join(got.root, 'src/feature.js'), 'utf8'), BUILD.files['src/feature.js'])
    const subjects = execFileSync('git', ['-C', got.root, 'log', '--format=%s'], { encoding: 'utf8' })
    assert.doesNotMatch(subjects, /^bughunt: fix F1$/m)
    assert.equal(got.claudeLaunched, false)
  })
}

test('a builder that keeps failing stops at the no-progress limit, without Claude', () => {
  const boom = { error: 'cp-09a fixture: builder failed' }
  const got = matrixRun({ hunt: false, script: [boom, boom, boom] })
  assert.equal(got.code, 2, got.out)
  assert.ok(got.launches.length >= 2, 'the builder really launched (a missing fixture also ends at no progress)')
  assert.ok(got.launches.every(launch => launch.role === 'builder'))
  assert.equal(got.claudeLaunched, false)
})
