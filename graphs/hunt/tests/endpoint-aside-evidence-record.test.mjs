// endpoint-aside-evidence-record.test.mjs - a named endpoint's test is set aside before the next hunt (intake.mjs graph-input).
// The evidence record of that test must not block the repair of its finding: evidence.mjs fix has to judge the repair itself.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, mergeFindings, writeLedger } from '../../../core/skills/findings/findings.mjs'

const INTAKE = join(REPO, 'graphs/hunt/skills/bughunt/intake.mjs'), EVIDENCE = join(REPO, 'graphs/hunt/skills/bughunt/evidence.mjs')
const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'endpoint-aside-record-')))
process.on('exit', () => rmSync(WORK, { recursive: true, force: true }))
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const run = (...argv) => spawnSync(process.execPath, argv, { encoding: 'utf8' })

await test('a finding whose endpoint test was set aside can still be repaired: the fix check judges the repair', () => {
  const repo = join(WORK, 'repo')
  const git = (...argv) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  const commit = (text, message) => { put(join(repo, 'index.mjs'), text); git('add', '.'); git('commit', '-qm', message) }
  mkdirSync(repo)
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost')
  commit('export const add = (a, b) => a + b\n', 'base')
  git('switch', '-qc', 'feature')
  commit('export const add = (a, b) => Number(a) + Number(b)\n', 'feature')
  const head = git('rev-parse', 'HEAD')

  const made = run(INTAKE, repo)
  assert.equal(made.status, 0, made.stdout + made.stderr)
  const state = dirname(made.stdout.split('\n')[0]), { key } = JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8'))

  // What a hunt with --reproduce-on leaves when the endpoint's test fails at the merge-base too: the finding stays confirmed.
  const bug = { file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM', confidence: 90, title: 'add turns text into numbers',
    description: 'add turns text into numbers', failure_scenario: { trigger: "add('1', '2')", path: 'index.mjs:1', observable: 'returns 3' },
    expected_behavior: "returns '12'", actual_behavior: 'returns 3', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }] }
  const testFile = 'tests/repro.test.mjs', [finding] = mergeFindings([], [bug], head).findings
  Object.assign(finding, { verification_status: 'confirmed', reproduction_artifact: { written: true, endpoint: 'local', test_file: testFile, verdict: 'PREEXISTING' } })
  assert.deepEqual([finding.finding_id, finding.head], ['F1', head])
  writeLedger(join(state, 'ledger.json'), { ...emptyLedger(key), findings: [finding] })
  put(join(state, 'endpoint-tests/F1'), 'local')
  put(join(state, 'repro/F1/repro.json'), JSON.stringify({ test_file: testFile }))
  put(join(state, 'repro/F1/files', testFile), "import { test } from 'node:test'\ntest('t', () => { throw new Error('scripted') })\n")
  put(join(state, 'evidence/F1.json'), JSON.stringify({ finding_id: 'F1', head, verdict: 'PREEXISTING', reason: 'fails with its marker at the merge-base too',
    test_file: testFile, at: '2026-01-01T00:00:00.000Z', runs: [] }))

  // The next hunt, on Claude, starts at the same head; its reproducer writes no test, and the approved finding goes to repair.
  const input = run(INTAKE, 'graph-input', state)
  assert.equal(input.status, 0, input.stdout + input.stderr)
  git('worktree', 'add', '-q', '--detach', join(state, 'fix'), head)

  // An untouched worktree is the cheapest repair to judge: the check gets to it only once it has let the finding through.
  const checked = run(EVIDENCE, 'fix', state, 'F1')
  assert.match(checked.stdout, /^FIX F1: the repair changed nothing$/m,
    `BUGHUNT-F1 the evidence record of a test that was set aside blocks every repair of its finding:\n${checked.stdout}${checked.stderr}`)
})
