// endpoint-locked-folder.test.mjs - a named endpoint can change the mode of the folder it writes its test in. That costs its finding
// the test and nothing else: the next hunt of the branch (intake.mjs graph-input) still starts.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, mergeFindings, writeLedger } from '../../../core/skills/findings/findings.mjs'

const INTAKE = join(REPO, 'graphs/hunt/skills/bughunt/intake.mjs')
const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'endpoint-locked-folder-')))
// A locked folder cannot be removed, wherever the hunt left it.
function unlock(dir) {
  chmodSync(dir, 0o700)
  for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) unlock(join(dir, entry.name))
}
process.on('exit', () => { unlock(WORK); rmSync(WORK, { recursive: true, force: true }) })
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const run = (...argv) => spawnSync(process.execPath, argv, { encoding: 'utf8' })

// The state directory after a hunt whose endpoint wrote a test for F1 and then set its folder to `mode`: no check could take the test,
// so the finding stays confirmed without one and there is no evidence record.
function stateAfterHunt(mode) {
  const repo = mkdtempSync(join(WORK, 'repo-'))
  const git = (...argv) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  const commit = (text, message) => { put(join(repo, 'index.mjs'), text); git('add', '.'); git('commit', '-qm', message) }
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost')
  commit('export const add = (a, b) => a + b\n', 'base')
  git('switch', '-qc', 'feature')
  commit('export const add = (a, b) => Number(a) + Number(b)\n', 'feature')
  const head = git('rev-parse', 'HEAD')

  const made = run(INTAKE, repo)
  assert.equal(made.status, 0, made.stdout + made.stderr)
  const state = dirname(made.stdout.split('\n')[0]), { key } = JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8'))

  const bug = { file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM', confidence: 90, title: 'add turns text into numbers',
    description: 'add turns text into numbers', failure_scenario: { trigger: "add('1', '2')", path: 'index.mjs:1', observable: 'returns 3' },
    expected_behavior: "returns '12'", actual_behavior: 'returns 3', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }] }
  const testFile = 'tests/repro.test.mjs', [finding] = mergeFindings([], [bug], head).findings
  Object.assign(finding, { verification_status: 'confirmed',
    reproduction_artifact: { written: false, endpoint: 'local', reason: 'the endpoint local failed (its test cannot be used)' } })
  assert.equal(finding.finding_id, 'F1')
  writeLedger(join(state, 'ledger.json'), { ...emptyLedger(key), findings: [finding] })
  put(join(state, 'endpoint-tests/F1'), '00000000-0000-4000-8000-000000000001')
  put(join(state, 'repro/F1/repro.json'), JSON.stringify({ test_file: testFile }))
  put(join(state, 'repro/F1/files', testFile), "import { test } from 'node:test'\ntest('t', () => { throw new Error('scripted') })\n")
  chmodSync(join(state, 'repro/F1'), mode)
  return state
}

for (const mode of [0o555, 0o000]) {
  const name = mode.toString(8).padStart(3, '0')
  await test(`an endpoint that leaves its folder with mode ${name} does not stop the next hunt of the branch`, () => {
    const next = run(INTAKE, 'graph-input', stateAfterHunt(mode))
    assert.equal(next.status, 0, `BUGHUNT-F8 a folder that an endpoint left with mode ${name} stops every later hunt at its start:\n${next.stdout}${next.stderr}`)
  })
}
