// A hunt killed after a decline leaves that decline in ledger.json and in the step's own log, and never writes result.json.
// provider-report still counts the one declined step once.
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runNativeHunt, runNativeProcess } from '../skills/bughunt/native-runner.mjs'
import { prepareHunt } from '../skills/bughunt/land.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'

const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const DECLINED = JSON.stringify({ type: 'turn.failed', error: { message: 'This content was flagged for possible cybersecurity risk.' } })
const KILLED_HUNT = 'killed-hunt'

const sample = s => s.type === 'object' ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]))
  : s.type === 'array' ? [] : s.enum ? s.enum[0] : s.type === 'string' ? '' : s.type === 'boolean' ? false : 0

// One discover hunt with a scripted provider. `onStep` runs before each step; `decline` lists the labels it declines.
function hunt({ repo, stateDir, branch }, { decline = [], onStep = () => {} } = {}) {
  const config = { ...structuredClone(DEFAULTS), root: repo, codexBin: 'scripted-codex', backend: 'codex', maxConcurrentSubagents: 4,
    model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel) }
  const processRunner = async (bin, argv, opts) => {
    if (bin !== 'scripted-codex') return runNativeProcess(bin, argv, opts)
    const label = opts.env.PANDASTACK_HUNT_LABEL, role = opts.env.PANDASTACK_HUNT_ROLE
    onStep(label)
    writeFileSync(`${opts.logFile}.stderr`, '')
    if (decline.includes(label)) { writeFileSync(opts.logFile, DECLINED + '\n'); return 1 }
    writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n')
    let result = sample(JSON.parse(readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8')))
    if (role === 'impact-mapper') result.lenses = [{ lens: 'security', relevant: true, why: 'scripted', focus: [] }]
    if (role === 'hunter') result = { lens_token: TOKENS[label.replace('hunt: ', '')], coverage: [{ area: 'add', status: 'clean', note: 'scripted' }], findings: [] }
    writeFileSync(argv[argv.indexOf('--output-last-message') + 1], JSON.stringify(result))
    return 0
  }
  return runNativeHunt({ repo, tree: join(stateDir, 'tree'), stateDir, config, mode: 'discover', fixBranch: branch, processRunner,
    log: () => {}, isolationProbe: () => ({ pidns: true }) })
}

// Run by the test below in a process of its own: the security hunter is declined, and SIGKILL lands as the next hunter starts.
// The clock is fixed well before the second hunt, as two hunts by hand are never within the same second.
async function killedHunt(target) {
  const RealDate = Date, at = RealDate.parse('2026-01-01T00:00:00.000Z')
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [at])) }
    static now() { return at }
  }
  let declined = false
  await hunt(target, { decline: ['hunt: security'], onStep: label => {
    if (declined && label.startsWith('hunt: ')) process.kill(process.pid, 'SIGKILL')
    if (label === 'hunt: security') declined = true
  } })
}

function fixture() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'killed-hunt-')))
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
  return { repo, stateDir: prep.stateDir, branch: prep.branch }
}

if (process.argv[2] === KILLED_HUNT) await killedHunt(JSON.parse(process.argv[3]))
else await test('a step declined in a hunt that was then killed is counted once after a later hunt', async () => {
  const target = fixture()
  try {
    const killed = spawnSync(process.execPath, [fileURLToPath(import.meta.url), KILLED_HUNT, JSON.stringify(target)], { encoding: 'utf8', timeout: 60_000 })
    assert.equal(killed.signal, 'SIGKILL', killed.stdout + killed.stderr)
    // What a person does before the next hunt: clear the locks the killed process left.
    for (const lock of [join(target.repo, '.git/native-hunt.lock'), join(target.stateDir, 'native.lock')]) rmSync(lock, { recursive: true })
    const later = await hunt(target)

    const report = spawnSync(process.execPath, [join(REPO, 'scripts/pandastack.mjs'), 'provider-report', '--repo', target.repo, '--json'], { encoding: 'utf8' })
    assert.equal(report.status, 0, report.stderr)
    const declines = JSON.parse(report.stdout).filter(row => row.declined)
    assert.equal(declines.reduce((sum, row) => sum + row.declined, 0), 1,
      `BUGHUNT-F3 one declined step is not counted once (later hunt exit ${later.code}): ${JSON.stringify(declines)}`)
  } finally { rmSync(target.repo, { recursive: true, force: true }) }
})
