// endpoint-decline-after-assigned.test.mjs - a named endpoint declined a finding's test, and the next hunt at that commit left the test to
// another provider. The hunt after that must still name the endpoint. Whole native hunts with a scripted Codex; no model is called and no
// reproduction is run, so this needs no isolation.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'
import { endpointTree } from '../../../tests/endpoint-support.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'

const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'endpoint-decline-')))
process.on('exit', () => rmSync(WORK, { recursive: true, force: true }))
// The runner of a copied tree, whose agent-config.json defines the endpoint `local`.
const TREE = endpointTree(WORK), HUNT = join(TREE, 'graphs/hunt/skills/bughunt')
const { runNativeHunt } = await import(pathToFileURL(join(HUNT, 'native-runner.mjs')))
const { resolveRunEndpoint } = await import(pathToFileURL(join(TREE, 'core/skills/native-runtime/run-endpoint.mjs')))

const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const BUG = { file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM', confidence: 90,
  title: 'add turns null into zero', description: 'Number(null) is 0.', failure_scenario: { trigger: 'add(null, 1)', path: 'Number(a)', observable: 'returns 1' },
  expected_behavior: 'reject null', actual_behavior: 'returns 1', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }] }

function fixture() {
  const repo = join(WORK, 'repo')
  const git = (...argv) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  mkdirSync(repo)
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost')
  writeFileSync(join(repo, 'index.mjs'), 'export const add = (a, b) => a + b;\n'); git('add', '.'); git('commit', '-qm', 'base')
  git('switch', '-qc', 'feature/test')
  writeFileSync(join(repo, 'index.mjs'), 'export const add = (a, b) => Number(a) + Number(b);\n'); git('add', '.'); git('commit', '-qm', 'feature')
  const config = { ...structuredClone(DEFAULTS), root: repo, codexBin: 'scripted-codex', backend: 'codex', maxConcurrentSubagents: 4,
    model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel) }
  return { repo, config }
}

const sample = s => s.type === 'object' ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]))
  : s.type === 'array' ? [] : s.enum ? s.enum[0] : s.type === 'string' ? '' : s.type === 'boolean' ? false : 0

// One discover hunt, prepared by intake.mjs as native-cli.mjs prepares it. `decline` lists the step labels that are declined.
async function hunt(f, { decline = [], ...options } = {}) {
  const prepared = spawnSync(process.execPath, [join(HUNT, 'intake.mjs'), f.repo, '--base', 'main'], { encoding: 'utf8' })
  assert.match(prepared.stdout, /^INTAKE: OK/m, prepared.stdout + prepared.stderr)
  const stateDir = dirname(prepared.stdout.split('\n')[0].trim()), sent = [], logs = []
  const processRunner = async (bin, argv, opts) => {
    writeFileSync(`${opts.logFile}.stderr`, '')
    // The recheck of evidence: no test was written in any of these hunts, so there is nothing to run.
    if (bin !== 'scripted-codex') { writeFileSync(opts.logFile, 'RECHECK: PASS\n'); return 0 }
    const label = opts.env.PANDASTACK_HUNT_LABEL, role = opts.env.PANDASTACK_HUNT_ROLE
    sent.push(label)
    if (decline.includes(label)) {
      writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.failed', error: { message: 'This content was flagged for possible cybersecurity risk.' } }) + '\n')
      return 1
    }
    writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n')
    let result = sample(JSON.parse(readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8')))
    if (role === 'hunter') {
      const lens = label.replace('hunt: ', '')
      result = { lens_token: TOKENS[lens], coverage: [{ area: 'add', status: 'clean', note: 'scripted' }], findings: lens === 'logic' ? [BUG] : [] }
    }
    if (role === 'skeptic') Object.assign(result, { verdict: 'confirmed', introduced_by_change: 'yes', execution_path: 'add(null, 1)', severity: 'MEDIUM' })
    writeFileSync(argv[argv.indexOf('--output-last-message') + 1], JSON.stringify(result))
    return 0
  }
  // isolationProbe only decides whether reproductions are asked for.
  const { code, ledger } = await runNativeHunt({ repo: f.repo, tree: join(stateDir, 'tree'), stateDir, config: f.config, mode: 'discover',
    processRunner, log: line => logs.push(line), isolationProbe: () => ({ pidns: true }), ...options })
  assert.deepEqual([code, ledger?.status, ledger?.findings.map(x => [x.finding_id, x.verification_status])], [0, 'done', [['F1', 'confirmed']]], logs.join('\n'))
  return { ledger, artifact: ledger.findings[0].reproduction_artifact, reproducers: sent.filter(label => label.startsWith('reproduce: ')) }
}

await test('a test the endpoint declined still names the endpoint after a hunt in between left it to another provider', async () => {
  const f = fixture()
  const declined = await hunt(f, { reproduceOn: resolveRunEndpoint('local'), decline: ['reproduce: F1'] })
  assert.deepEqual(declined.reproducers, ['reproduce: F1'])
  assert.deepEqual(declined.artifact, { written: false, declinedBy: 'codex', endpoint: 'local', reason: 'provider declined' })

  const assigned = await hunt(f, { elsewhere: { reproduce: 'claude' } })
  assert.deepEqual([assigned.reproducers, assigned.artifact.assignedTo], [[], 'claude'])
  assert.deepEqual(assigned.ledger.runs.filter(run => run.declined).map(run => [run.declined, run.endpoint]), [[['reproduce: F1'], 'local']], 'the ledger still says who declined it')

  const later = await hunt(f)
  assert.deepEqual([later.reproducers, later.artifact.written], [[], false], 'it is not asked for again')
  assert.equal(later.artifact.endpoint, 'local', `BUGHUNT-F4 the endpoint local declined this test, but the later hunt reports ${JSON.stringify(later.artifact)}`)
})
