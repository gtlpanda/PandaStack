// An endpoint where nothing listens was never asked anything, also when codex.sessionTimeoutMinutes ends the step before the hunt's own
// time does. Whole hunts through runNativeHunt of a copied tree whose agent-config.json defines the endpoint; no model is called.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'
import { endpointTree } from '../../../tests/endpoint-support.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'

const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'endpoint-short-session-')))
process.on('exit', () => rmSync(WORK, { recursive: true, force: true }))
const TREE = endpointTree(WORK), SKILL = join(TREE, 'graphs/hunt/skills/bughunt')
const { runNativeHunt, runNativeProcess } = await import(pathToFileURL(join(SKILL, 'native-runner.mjs')))
const { resolveRunEndpoint } = await import(pathToFileURL(join(TREE, 'core/skills/native-runtime/run-endpoint.mjs')))

const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const BUG = { file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM', confidence: 90,
  title: 'add turns null into zero', description: 'Number(null) is 0.', failure_scenario: { trigger: 'add(null, 1)', path: 'Number(a)', observable: 'returns 1' },
  expected_behavior: 'reject null', actual_behavior: 'returns 1', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }] }
const sample = s => s.type === 'object' ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]))
  : s.type === 'array' ? [] : s.enum ? s.enum[0] : s.type === 'string' ? '' : s.type === 'boolean' ? false : 0

// The time a step takes is added to the clock, not waited for.
const realNow = Date.now
let skew = 0

// Codex when nothing listens at its endpoint: it reports a connection error every two seconds and never ends by itself.
// The step is ended the way runNativeProcess ends it: stop first, then the time limit.
function reconnects({ logFile, timeoutMs, stopped }) {
  const began = Date.now()
  writeFileSync(logFile, '')
  for (let second = 1; ; second++) {
    skew += 1000
    if (second % 2) appendFileSync(logFile, JSON.stringify({ type: 'error', message: 'Reconnecting... waiting for network (Connection failed: error sending request)' }) + '\n')
    if (stopped()) return 130
    if (Date.now() - began >= timeoutMs) return 124
  }
}

function repository() {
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
  return repo
}

// One hunt as native-cli.mjs starts it, with a scripted Codex. `sent` is the labels of the steps it sent.
async function hunt(repo, { down }) {
  const prepared = spawnSync(process.execPath, [join(SKILL, 'intake.mjs'), repo, '--base', 'main'], { encoding: 'utf8' })
  assert.match(prepared.stdout, /^INTAKE: OK/m, prepared.stdout + prepared.stderr)
  const stateDir = dirname(prepared.stdout.split('\n')[0].trim()), sent = [], logs = []
  const processRunner = async (bin, argv, opts) => {
    if (bin !== 'scripted-codex') return runNativeProcess(bin, argv, opts)
    const label = opts.env.PANDASTACK_HUNT_LABEL, role = opts.env.PANDASTACK_HUNT_ROLE, at = name => argv[argv.indexOf(name) + 1]
    sent.push(label)
    writeFileSync(`${opts.logFile}.stderr`, '')
    if (down && role === 'reproducer') return reconnects(opts)
    const result = sample(JSON.parse(readFileSync(at('--output-schema'), 'utf8')))
    if (role === 'hunter') {
      const lens = label.replace('hunt: ', '')
      Object.assign(result, { lens_token: TOKENS[lens], coverage: [{ area: 'add', status: 'clean', note: 'scripted' }], findings: lens === 'logic' ? [BUG] : [] })
    }
    if (role === 'skeptic') Object.assign(result, { verdict: 'confirmed', introduced_by_change: 'yes', execution_path: 'add(null, 1)', severity: 'MEDIUM' })
    writeFileSync(at('--output-last-message'), JSON.stringify(result))
    writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n')
    return 0
  }
  const config = { ...structuredClone(DEFAULTS), root: repo, codexBin: 'scripted-codex', backend: 'codex', maxConcurrentSubagents: 4,
    model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel),
    codex: { reasoningEffort: 'medium', sessionTimeoutMinutes: 3 } }
  const run = await runNativeHunt({ repo, tree: join(stateDir, 'tree'), stateDir, config, mode: 'discover', reproduceOn: resolveRunEndpoint('local'),
    processRunner, log: line => logs.push(line), isolationProbe: () => ({ pidns: true }) })
  return { ...run, sent, out: logs.join('\n') }
}

await test('an endpoint that was down until a short session timeout was not asked, so the finding is sent there once it is up', async () => {
  Date.now = () => realNow() + skew
  try {
    const repo = repository(), first = await hunt(repo, { down: true })
    assert.ok(first.sent.includes('reproduce: F1'), first.out)
    assert.equal(first.ledger.runs.at(-1).unproven, undefined,
      `BUGHUNT-F2 an endpoint that was never reached is recorded as asked: ${JSON.stringify(first.ledger.runs.at(-1).unproven)}; ${first.ledger.findings[0]?.reproduction_artifact?.reason}`)
    const second = await hunt(repo, { down: false })
    assert.ok(second.sent.length, second.out)
    assert.ok(second.sent.includes('reproduce: F1'), `BUGHUNT-F2 the endpoint is up and the finding is not sent there: ${second.out}`)
  } finally { Date.now = realNow }
})
