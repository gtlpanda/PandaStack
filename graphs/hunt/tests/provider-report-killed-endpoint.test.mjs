// A hunt whose reproducer runs on a named endpoint, killed before it writes result.json, after that step failed and with nothing declined.
// provider-report still counts the step as the endpoint's, not as one Codex ran.
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { endpointTree, providerOverrides } from '../../../tests/endpoint-support.mjs'
import { prepareHunt } from '../skills/bughunt/land.mjs'

const KILLED_HUNT = 'killed-hunt'
const BUG = { file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM', confidence: 90, title: 'add turns text into numbers', description: 'add turns text into numbers',
  failure_scenario: { trigger: "add('1', '2')", path: 'index.mjs:1', observable: 'returns 3' }, expected_behavior: "returns '12'", actual_behavior: 'returns 3',
  evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }] }
const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const FAILED = JSON.stringify({ type: 'turn.failed', error: { message: 'stream disconnected before completion: error sending request' } })

const sample = s => s.type === 'object' ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]))
  : s.type === 'array' ? [] : s.enum ? s.enum[0] : s.type === 'string' ? '' : s.type === 'boolean' ? false : 0

function answer(role, label, schema) {
  const result = sample(schema)
  if (role === 'hunter') {
    const lens = label.replace('hunt: ', '')
    return { lens_token: TOKENS[lens], coverage: [{ area: 'add', status: 'clean', note: 'scripted' }], findings: lens === 'logic' ? [BUG] : [] }
  }
  if (role === 'skeptic') return { ...result, verdict: 'confirmed', introduced_by_change: 'yes', execution_path: "add('1', '2')", severity: 'MEDIUM' }
  return result
}

// Run by the test below in a process of its own, with the code of the tree that defines the endpoint `local`. The provider is
// scripted: the reproducer's step fails on its own, which is no decline, and SIGKILL lands before the hunt ends.
async function killedHunt({ tree, repo, stateDir, branch, sent }) {
  const load = path => import(pathToFileURL(join(tree, path)).href)
  const { runNativeHunt, runNativeProcess } = await load('graphs/hunt/skills/bughunt/native-runner.mjs')
  const { DEFAULTS, codexModel } = await load('graphs/autobuild/tool/lib/config.mjs')
  const { resolveRunEndpoint } = await load('core/skills/native-runtime/run-endpoint.mjs')
  const config = { ...structuredClone(DEFAULTS), root: repo, codexBin: 'scripted-codex', backend: 'codex', maxConcurrentSubagents: 4,
    model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel) }
  const processRunner = async (bin, argv, opts) => {
    if (bin !== 'scripted-codex') return runNativeProcess(bin, argv, opts)
    const label = opts.env.PANDASTACK_HUNT_LABEL, role = opts.env.PANDASTACK_HUNT_ROLE
    writeFileSync(`${opts.logFile}.stderr`, '')
    if (role === 'reproducer') {
      writeFileSync(opts.logFile, FAILED + '\n')
      writeFileSync(sent, JSON.stringify(argv))
      process.kill(process.pid, 'SIGKILL')
      return new Promise(() => {})
    }
    writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n')
    const schema = JSON.parse(readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8'))
    writeFileSync(argv[argv.indexOf('--output-last-message') + 1], JSON.stringify(answer(role, label, schema)))
    return 0
  }
  const result = await runNativeHunt({ repo, tree: join(stateDir, 'tree'), stateDir, config, mode: 'discover', fixBranch: branch, processRunner,
    reproduceOn: resolveRunEndpoint('local'), log: console.log, isolationProbe: () => ({ pidns: true }) })
  console.log(`the hunt ended without a reproducer step (exit ${result.code})`)
}

function fixture(dir) {
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  const git = (...argv) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost')
  writeFileSync(join(repo, 'index.mjs'), 'export const add = (a, b) => a + b;\n'); git('add', '.'); git('commit', '-qm', 'base')
  git('switch', '-qc', 'feature/test')
  writeFileSync(join(repo, 'index.mjs'), 'export const add = (a, b) => Number(a) + Number(b);\n'); git('add', '.'); git('commit', '-qm', 'feature')
  const prep = prepareHunt({ repo, target: 'feature/test', base: 'main', stamp: 'test' })
  assert.ok(prep.stateDir, JSON.stringify(prep))
  return { tree: endpointTree(dir), repo, stateDir: prep.stateDir, branch: prep.branch, sent: join(dir, 'sent.json') }
}

if (process.argv[2] === KILLED_HUNT) await killedHunt(JSON.parse(process.argv[3]))
else await test('the step of an endpoint in a hunt that was then killed is not counted as one Codex ran', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'killed-endpoint-')))
  try {
    const target = fixture(dir)
    const killed = spawnSync(process.execPath, [fileURLToPath(import.meta.url), KILLED_HUNT, JSON.stringify(target)], { encoding: 'utf8', timeout: 60_000 })
    assert.equal(killed.signal, 'SIGKILL', killed.stdout + killed.stderr)
    // What the report has to go on: the step went to the endpoint, and the hunt saved no result.
    assert.deepEqual(providerOverrides(JSON.parse(readFileSync(target.sent, 'utf8'))), ['model_provider="pandastack-local"'], 'the reproducer did not go to the endpoint')
    const [run] = readdirSync(join(target.stateDir, 'native'))
    assert.equal(existsSync(join(target.stateDir, 'native', run, 'result.json')), false, 'the killed hunt saved a result')

    const report = spawnSync(process.execPath, [join(REPO, 'scripts/pandastack.mjs'), 'provider-report', '--repo', target.repo, '--json'], { encoding: 'utf8' })
    assert.equal(report.status, 0, report.stderr)
    const steps = JSON.parse(report.stdout).map(row => row.step).filter(step => step.startsWith('reproducer'))
    assert.deepEqual(steps, ['reproducer on endpoint local'], `BUGHUNT-F5 the endpoint's step is counted as Codex's: ${JSON.stringify(steps)}`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
