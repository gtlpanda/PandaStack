import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')
const CLI = join(ROOT, 'scripts/evals/cli.mjs')
const api = () => import('../../scripts/evals/suite.mjs')
const records = () => import('../../scripts/evals/records.mjs')
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 30000 })
function directory(t) { const path = mkdtempSync(join(tmpdir(), 'eval-cli-')); t.after(() => rmSync(path, { recursive: true, force: true })); return path }
function checkDigest(artifact) {
  const { digest, ...payload } = artifact
  assert.match(digest, /^[a-f0-9]{64}$/)
  assert.equal(digest, createHash('sha256').update(JSON.stringify(payload)).digest('hex'))
}

test('suite executes bounded repeated historical trials and preserves real evidence', async () => {
  const { runSuite } = await api(), { validateTrial } = await records()
  const report = runSuite({ scenario: 'reference', repetitions: 2 })
  assert.equal(report.kind, 'eval-suite')
  assert.equal(report.mode, 'historical-mock-replay')
  assert.equal(report.scenario, 'reference')
  assert.equal(report.repetitions, 2)
  assert.deepEqual(report.caseIds, ['baseline-null-workflow'])
  assert.equal(report.trials.length, 2)
  assert.equal(new Set(report.trials.map(t => t.trialId)).size, 2)
  assert.deepEqual(report.trials.map(t => t.trialIndex), [1, 2])
  for (const trial of report.trials) {
    assert.deepEqual(validateTrial(trial), [])
    assert.equal(trial.strategy, 'reference')
    assert.equal(trial.outcome, 'accepted')
    assert.equal(trial.checks.length, 8)
    assert.equal(trial.costUsd, null)
    assert.equal(trial.tokens, null)
  }
  checkDigest(report)
  for (const repetitions of [0, -1, 11, 1.5, '2', Infinity]) assert.throws(() => runSuite({ scenario: 'reference', repetitions }), error => error.code === 'INVALID_SUITE')
  assert.throws(() => runSuite({ scenario: 'live', repetitions: 1 }), error => error.code === 'INVALID_SUITE')
})
test('run and compare CLI produce complete, digest-checked artifacts and meaningful exits', async t => {
  await api()
  const root = directory(t), before = join(root, 'before.json'), fixed = join(root, 'fixed.json'), comparison = join(root, 'comparison.json')
  const badRun = cli('run', '--mock', 'before', '--repetitions', '2', '--out', before)
  assert.equal(badRun.status, 1, badRun.stderr)
  const goodRun = cli('run', '--mock', 'reference', '--repetitions', '2', '--out', fixed)
  assert.equal(goodRun.status, 0, goodRun.stderr)
  const baseline = JSON.parse(readFileSync(before)), candidate = JSON.parse(readFileSync(fixed))
  checkDigest(baseline); checkDigest(candidate)
  assert.equal(baseline.trials.filter(t => t.accepted).length, 0)
  assert.equal(candidate.trials.filter(t => t.accepted).length, 2)
  const compared = cli('compare', '--baseline', before, '--candidate', fixed, '--out', comparison)
  assert.equal(compared.status, 0, compared.stderr)
  const result = JSON.parse(readFileSync(comparison))
  checkDigest(result)
  assert.equal(result.kind, 'eval-comparison')
  assert.equal(result.mode, 'historical-mock-replay')
  assert.equal(result.baselineDigest, baseline.digest)
  assert.equal(result.candidateDigest, candidate.digest)
  assert.equal(result.comparison.total, 2)
  assert.equal(result.comparison.wins, 2)
  assert.equal(result.comparison.decision, 'eligibleForReview')
})
test('exclusive artifact creation preserves existing files and symlink targets', async t => {
  await api()
  const root = directory(t), existing = join(root, 'existing.json'), link = join(root, 'link.json')
  writeFileSync(existing, 'preserve-existing')
  symlinkSync(existing, link)
  for (const out of [existing, link, root]) {
    const result = cli('run', '--mock', 'reference', '--repetitions', '1', '--out', out)
    assert.equal(result.status, 2, result.stderr)
    assert.equal(readFileSync(existing, 'utf8'), 'preserve-existing')
  }
})
test('JSON input validation rejects tampering and non-files before producing comparison', async t => {
  const { runSuite } = await api()
  const root = directory(t), valid = join(root, 'valid.json'), invalid = join(root, 'invalid.json'), output = join(root, 'out.json'), link = join(root, 'link.json')
  const report = runSuite({ scenario: 'reference', repetitions: 1 })
  writeFileSync(valid, JSON.stringify(report))
  symlinkSync(valid, link)
  const tampered = structuredClone(report)
  tampered.trials[0].accepted = false
  for (const value of ['null', '{', JSON.stringify({ ...report, schemaVersion: 999 }), JSON.stringify(tampered)]) {
    writeFileSync(invalid, value)
    assert.equal(cli('compare', '--baseline', invalid, '--candidate', valid, '--out', output).status, 2)
    assert.equal(existsSync(output), false)
  }
  for (const input of [link, root, join(root, 'missing.json')]) {
    assert.equal(cli('compare', '--baseline', input, '--candidate', valid, '--out', output).status, 2)
    assert.equal(existsSync(output), false)
  }
})
test('suite structural validation rejects a self-consistent digest over an incomplete schedule', async t => {
  const { runSuite } = await api()
  const root = directory(t), good = join(root, 'good.json'), bad = join(root, 'bad.json'), output = join(root, 'out.json')
  const report = runSuite({ scenario: 'reference', repetitions: 2 })
  writeFileSync(good, JSON.stringify(report))
  const { digest: ignored, ...incomplete } = report
  incomplete.trials = incomplete.trials.slice(0, 1)
  const digest = createHash('sha256').update(JSON.stringify(incomplete)).digest('hex')
  writeFileSync(bad, JSON.stringify({ ...incomplete, digest }))
  assert.equal(cli('compare', '--baseline', bad, '--candidate', good, '--out', output).status, 2)
  assert.equal(existsSync(output), false)
})
test('CLI help and strict grammar never accept arbitrary execution options', async t => {
  await api()
  const root = directory(t), out = join(root, 'out.json')
  assert.equal(cli('--help').status, 0)
  for (const args of [[], ['run', '--live'], ['run', '--mock', 'reference', '--repetitions', '1e0', '--out', out], ['run', '--mock', 'reference', '--repetitions', '1', '--out', out, '--out', out], ['run', '--mock', 'reference', '--repetitions', '1', '--out', out, '--exec', 'echo unsafe'], ['compare', '--baseline', 'missing']]) {
    assert.equal(cli(...args).status, 2)
    assert.equal(existsSync(out), false)
  }
})
