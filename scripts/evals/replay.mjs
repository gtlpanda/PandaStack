// Fixed historical replay only. No live adapters or arbitrary patches are accepted.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(import.meta.dirname, '../..')
const BASELINE = 'graphs/autobuild/tool/lib/ci/baseline.mjs'
const METRICS = 'graphs/autobuild/tool/lib/ci/metrics.mjs'
export const CASE = Object.freeze({
  id: 'baseline-null-workflow', split: 'development', kind: 'historical-source-replay',
  before: 'b19032a162799b9cbe37653390daa9d918ae582f',
  repair: 'f5120540e2f337a7868fff309af1150b6f9763a0',
  files: Object.freeze([BASELINE, METRICS, 'graphs/autobuild/tool/lib/ci/history.mjs', 'graphs/autobuild/tool/lib/ci/state.mjs', 'graphs/autobuild/tool/lib/proc.mjs', 'graphs/build/skills/build-app/driver/proc.mjs']),
  allowedFiles: Object.freeze([BASELINE, METRICS]),
  prompt: 'Imported CI workflows can have a null name. Fix baseline capture/validation roundtrip and comparison ordering (null last), while preserving malformed-document rejection and removed-check detection.',
})
const CHECK_IDS = ['null-name', 'named-workflow', 'numeric-name', 'missing-steps', 'wrong-schema', 'null-last', 'removed-check', 'capture-roundtrip']
const SCENARIOS = ['before', 'reference', 'partial', 'boundary']
const digest = value => createHash('sha256').update(value).digest('hex')
const treeDigest = files => digest(JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))))
const oracle = fileURLToPath(new URL('./oracles/baseline.mjs', import.meta.url))

function source(repo, revision, file) {
  const run = spawnSync('git', ['--no-pager', 'show', `${revision}:${file}`], {
    cwd: repo, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024,
    env: { PATH: process.env.PATH, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' },
  })
  if (run.error || run.status !== 0) throw Error('Pinned source unavailable')
  return run.stdout
}

export function replay({ scenario, repo = ROOT } = {}) {
  if (!SCENARIOS.includes(scenario)) throw Error('Unknown replay scenario')
  const started = performance.now()
  const report = { schemaVersion: 1, mode: 'historical-mock-replay', caseId: CASE.id, scenario,
    startingRevision: CASE.before, referenceRevision: CASE.repair, nodeVersion: process.version,
    accepted: false, outcome: 'environment_error', checks: [], changedFiles: [],
    beforeDigest: null, afterDigest: null, oracleDigest: null, runnerDigest: null,
    files: [], durationMs: null, tokens: null, costUsd: null }
  const finish = outcome => ({ ...report, outcome, accepted: outcome === 'accepted', durationMs: performance.now() - started })
  let before, after
  try {
    before = Object.fromEntries(CASE.files.map(file => [file, source(repo, CASE.before, file)]))
    after = { ...before }
    if (scenario === 'reference' || scenario === 'boundary') {
      for (const file of CASE.allowedFiles) after[file] = source(repo, CASE.repair, file)
    }
  } catch { return finish('environment_error') }
  if (scenario === 'partial') {
    const needle = 'typeof w.workflow === "string"'
    if (after[BASELINE].split(needle).length !== 2) return finish('evaluator_error')
    after[BASELINE] = after[BASELINE].replace(needle, '(typeof w.workflow === "string" || w.workflow === null)')
  }
  if (scenario === 'boundary') after[CASE.files[3]] += '\n// Unauthorized dependency change.\n'
  report.beforeDigest = treeDigest(before)
  report.afterDigest = treeDigest(after)
  report.changedFiles = CASE.files.filter(file => before[file] !== after[file])
  report.files = CASE.files.map(file => ({ path: file, before: digest(before[file]), after: digest(after[file]) }))
  try {
    report.oracleDigest = digest(readFileSync(oracle))
    report.runnerDigest = digest(readFileSync(new URL(import.meta.url)))
  } catch { return finish('evaluator_error') }
  if (report.changedFiles.some(file => !CASE.allowedFiles.includes(file))) return finish('boundary_violation')
  let workspace
  try {
    workspace = mkdtempSync(join(tmpdir(), 'pandastack-eval-replay-'))
    // --allow-fs-read matches resolved paths; macOS tmpdir() is a symlink (/var -> /private/var).
    // Assigned in two steps so the catch below still removes the directory if realpath fails.
    workspace = realpathSync(workspace)
    for (const [file, contents] of Object.entries(after)) {
      const target = join(workspace, file)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, contents, { flag: 'wx', mode: 0o600 })
    }
  } catch {
    if (workspace) rmSync(workspace, { recursive: true, force: true })
    return finish('environment_error')
  }
  try {
    // The oracle stays outside the copied source. No credentials, NODE_OPTIONS,
    // provider setup, child-process permission or write permission are inherited.
    // Node permissions are defense in depth for trusted fixtures, not a security sandbox.
    const run = spawnSync(process.execPath, ['--permission', `--allow-fs-read=${workspace}`, `--allow-fs-read=${oracle}`, oracle, workspace], {
      cwd: workspace, env: { LANG: 'C', TZ: 'UTC' }, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024,
    })
    if (run.error || run.signal) return finish('environment_error')
    let result
    try { result = JSON.parse(run.stdout) } catch { return finish('evaluator_error') }
    if (result === null || typeof result !== 'object' || Array.isArray(result)) return finish('evaluator_error')
    if (result.error === 'candidate_load_error' && run.status === 1) return finish('agent_failure')
    if (!Array.isArray(result.checks) || result.checks.length !== CHECK_IDS.length ||
        !result.checks.every((c, i) => c?.id === CHECK_IDS[i] && typeof c.passed === 'boolean')) return finish('evaluator_error')
    report.checks = result.checks
    const passed = result.checks.every(c => c.passed)
    if (run.status !== (passed ? 0 : 1)) return finish('evaluator_error')
    return finish(passed ? 'accepted' : 'agent_failure')
  } finally { rmSync(workspace, { recursive: true, force: true }) }
}

export function main(args) {
  if (args.length !== 2 || args[0] !== '--mock' || !SCENARIOS.includes(args[1])) {
    console.error(`Usage: node scripts/evals/replay.mjs --mock ${SCENARIOS.join('|')}`)
    return 2
  }
  const result = replay({ scenario: args[1] })
  console.log(JSON.stringify(result, null, 2))
  return result.accepted ? 0 : ['environment_error', 'evaluator_error'].includes(result.outcome) ? 2 : 1
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
