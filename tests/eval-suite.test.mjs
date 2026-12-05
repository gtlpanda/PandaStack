import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync, existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from '../scripts/workflow-harness.mjs'
import { runSuite, validateSuite } from '../scripts/evals/suite.mjs'
import { CASE, replay } from '../scripts/evals/replay.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const CLI = join(ROOT, 'scripts/evals/cli.mjs')
const evidence = process.env.AUTOBUILD_EVIDENCE_DIR || join(ROOT, 'logs/evidence')
const cli = (args, env = process.env) => spawnSync(process.execPath, [CLI, ...args], {
  cwd: ROOT, env, encoding: 'utf8', timeout: 30000,
})
function seal(artifact) {
  const { digest: ignored, ...payload } = artifact
  return { ...payload, digest: createHash('sha256').update(JSON.stringify(payload)).digest('hex') }
}
function scratch(fn) {
  mkdirSync(evidence, { recursive: true })
  const root = mkdtempSync(join(evidence, 'ev-03-test-'))
  try { return fn(root) } finally { rmSync(root, { recursive: true, force: true }) }
}
const rejects = artifact => assert.throws(() => validateSuite(artifact), error => error.code === 'INVALID_SUITE')

await test('suite maps each fixed historical intervention without changing measured evidence', () => {
  for (const scenario of ['before', 'partial', 'reference']) {
    const expected = replay({ scenario }), suite = runSuite({ scenario, repetitions: 2 })
    assert.equal(expected.outcome, scenario === 'reference' ? 'accepted' : 'agent_failure')
    assert.deepEqual(suite, seal(suite))
    for (const [i, trial] of suite.trials.entries()) {
      assert.equal(trial.trialIndex, i + 1)
      assert.equal(trial.trialId, `${scenario}-${CASE.id}-${i + 1}`)
      assert.equal(trial.outcome, expected.outcome)
      assert.equal(trial.accepted, expected.accepted)
      assert.deepEqual(trial.checks, expected.checks)
      assert.equal(trial.falseCompletion, false)
      assert.equal(trial.tokens, null)
      assert.equal(trial.costUsd, null)
      assert.ok(Number.isFinite(trial.durationMs) && trial.durationMs >= 0)
      for (const [key, value] of Object.entries(trial.provenance)) assert.equal(value, expected[key])
    }
    assert.notEqual(suite.trials[0].checks, suite.trials[1].checks)
    assert.equal(suite.trials[0].checks.filter(check => check.passed).length,
      scenario === 'before' ? 5 : scenario === 'partial' ? 7 : 8)
  }
})

await test('suite rejects unsupported execution inputs and supports the full bounded schedule', () => {
  for (const options of [undefined, null, [], {}, { scenario: 'boundary', repetitions: 1 },
    { scenario: 'reference', repetitions: 1, repo: '/unused' },
    ...[0, -1, 11, NaN, Infinity, 1.1, '1'].map(repetitions => ({ scenario: 'reference', repetitions }))]) {
    assert.throws(() => runSuite(options), error => error.code === 'INVALID_SUITE')
  }
  const report = runSuite({ scenario: 'before', repetitions: 10 })
  assert.equal(report.trials.length, 10)
  assert.deepEqual(report.trials.map(t => t.trialIndex), Array.from({ length: 10 }, (_, i) => i + 1))
  assert.equal(new Set(report.trials.map(t => t.trialId)).size, 10)
})

await test('self-digested malformed schedules and records fail closed', () => {
  const report = runSuite({ scenario: 'reference', repetitions: 2 })
  for (const mutate of [
    r => { r.kind = 'eval-comparison' }, r => { r.mode = 'live' }, r => { r.schemaVersion = 2 },
    r => { r.extra = true }, r => { r.repetitions = 3 }, r => { r.caseIds.push(CASE.id) },
    r => { r.caseIds[0] = 'invented-history' }, r => { r.trials.pop() },
    r => { r.trials[1] = structuredClone(r.trials[0]) }, r => { r.trials[0].trialId = 'wrong' },
    r => { r.trials[0].trialIndex = 3 }, r => { r.trials[0].strategy = 'before' },
    r => { r.trials[0].caseId = 'invented-history' }, r => { r.trials[0].accepted = false },
    r => { r.trials[0].provenance.startingRevision = 'a'.repeat(40) },
    r => { r.trials[0].provenance.referenceRevision = 'b'.repeat(40) },
    r => { delete r.trials[0].costUsd }, r => { r.trials[0].checks[0].passed = false },
    r => { delete r.trials[0] },
  ]) {
    const bad = structuredClone(report); mutate(bad); rejects(seal(bad))
  }
  rejects({ ...report, digest: '0'.repeat(64) })
  for (const bad of [null, [], 1, {}, { ...report, digest: report.digest + '\n' }]) rejects(bad)
  const reordered = seal({ ...report, trials: [...report.trials].reverse() })
  assert.deepEqual(validateSuite(reordered), reordered)
})

await test('CLI retains all infrastructure failures and compares data without executing it', () => scratch(root => {
  const failed = join(root, 'failed.json'), out = join(root, 'compared.json')
  const env = { ...process.env, PATH: join(root, 'no-executables') }
  const run = cli(['run', '--mock', 'reference', '--repetitions', '3', '--out', failed], env)
  assert.equal(run.status, 2, run.stderr)
  const artifact = JSON.parse(readFileSync(failed))
  assert.equal(artifact.trials.length, 3)
  assert.ok(artifact.trials.every(t => t.outcome === 'environment_error' && t.provenance.beforeDigest === null))
  assert.deepEqual(artifact, seal(artifact))
  const comparison = cli(['compare', '--baseline', failed, '--candidate', failed, '--out', out], env)
  assert.equal(comparison.status, 2, comparison.stderr)
  const result = JSON.parse(readFileSync(out))
  assert.equal(result.comparison.decision, 'inconclusive')
  assert.equal(result.comparison.total, 3)
  assert.equal(result.comparison.candidate.outcomes.environment_error, 3)
}))

await test('CLI roundtrip distinguishes improvement, paired loss and no accepted candidate', () => scratch(root => {
  const paths = Object.fromEntries(['before', 'partial', 'reference'].map(name => [name, join(root, `${name}.json`)]))
  for (const [scenario, out] of Object.entries(paths)) {
    assert.equal(cli(['run', '--out', out, '--repetitions', '2', '--mock', scenario]).status, scenario === 'reference' ? 0 : 1)
  }
  for (const [baseline, candidate, exit, decision] of [
    ['before', 'reference', 0, 'eligibleForReview'], ['reference', 'partial', 1, 'reject'],
    ['before', 'partial', 2, 'inconclusive'],
  ]) {
    const out = join(root, `${baseline}-${candidate}.json`)
    // Removing Git from PATH proves compare does not rerun historical source.
    assert.equal(cli(['compare', '--baseline', paths[baseline], '--candidate', paths[candidate], '--out', out],
      { ...process.env, PATH: join(root, 'no-executables') }).status, exit)
    const result = JSON.parse(readFileSync(out))
    assert.equal(result.comparison.decision, decision)
    assert.equal(result.comparison.metrics.costRatio, null)
    assert.equal(result.baselineDigest, JSON.parse(readFileSync(paths[baseline])).digest)
    assert.equal(result.candidateDigest, JSON.parse(readFileSync(paths[candidate])).digest)
    assert.deepEqual(result, seal(result))
  }
}))

await test('CLI bounds JSON bytes and rejects invalid encodings without an output', () => scratch(root => {
  const good = join(root, 'good.json'), bad = join(root, 'bad.json'), out = join(root, 'out.json')
  const report = runSuite({ scenario: 'reference', repetitions: 1 })
  const json = JSON.stringify(report)
  writeFileSync(good, json)
  const args = ['compare', '--baseline', bad, '--candidate', good, '--out', out]
  for (const content of ['{', 'null', JSON.stringify({ ...report, digest: '0'.repeat(64) }),
    Buffer.from([0xff]), json + ' '.repeat(2 * 1024 * 1024 + 1 - Buffer.byteLength(json))]) {
    writeFileSync(bad, content)
    assert.equal(cli(args).status, 2)
    assert.equal(existsSync(out), false)
  }
  writeFileSync(bad, json + ' '.repeat(2 * 1024 * 1024 - Buffer.byteLength(json)))
  assert.equal(cli(args).status, 0)
}))

await test('CLI preserves outputs and never creates missing parents for either command', () => scratch(root => {
  const good = join(root, 'good.json'), existing = join(root, 'existing.json'), link = join(root, 'link'), dangling = join(root, 'dangling')
  writeFileSync(good, JSON.stringify(runSuite({ scenario: 'reference', repetitions: 1 })))
  writeFileSync(existing, 'keep')
  symlinkSync(existing, link); symlinkSync(join(root, 'absent'), dangling)
  for (const prefix of [['run', '--mock', 'reference', '--repetitions', '1'], ['compare', '--baseline', good, '--candidate', good]]) {
    for (const out of [existing, link, dangling, root, join(root, 'missing-parent/out')]) {
      assert.equal(cli([...prefix, '--out', out]).status, 2)
      assert.equal(readFileSync(existing, 'utf8'), 'keep')
    }
  }
  assert.equal(existsSync(join(root, 'absent')), false)
  assert.equal(existsSync(join(root, 'missing-parent')), false)
}))

await test('CLI rejects repeated, missing, extra and nondecimal arguments before writing', () => scratch(root => {
  const out = join(root, 'out.json'), run = ['run', '--mock', 'reference', '--repetitions', '1', '--out', out]
  for (const args of [[], ['--help', 'extra'], [...run, 'extra'], [...run, '--out', out],
    ['run', '--mock', 'reference', '--mock', 'reference', '--out', out],
    ['run', '--exec', 'anything', '--repetitions', '1', '--out', out],
    ...['01', '+1', '1.0', '1e0', '0x1', '1\n', '1\r', '1\u2028', '1\u2029', ' 1', '11', ''].map(n => ['run', '--mock', 'reference', '--repetitions', n, '--out', out]),
    ['compare', '--baseline', 'missing', '--candidate', 'missing', '--out'],
  ]) { assert.equal(cli(args).status, 2); assert.equal(existsSync(out), false) }
  assert.equal(cli(['--help']).status, 0)
}))
