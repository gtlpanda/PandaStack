// `pandastack problems` run while a native hunt is still in its hunter phase: result.json is written only when the graph ends,
// so the steps of a healthy running hunt are not known yet. They are not lost work.
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runNativeHunt, runNativeProcess } from '../skills/bughunt/native-runner.mjs'
import { prepareHunt } from '../skills/bughunt/land.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'

const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }

const sample = s => s.type === 'object' ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]))
  : s.type === 'array' ? [] : s.enum ? s.enum[0] : s.type === 'string' ? '' : s.type === 'boolean' ? false : 0

// One discover hunt with a scripted provider that accepts every step. `onStep` runs once the step's log exists, as it does
// from the start of a real step, and before the step has answered.
function hunt({ repo, stateDir, branch }, onStep) {
  const config = { ...structuredClone(DEFAULTS), root: repo, codexBin: 'scripted-codex', backend: 'codex', maxConcurrentSubagents: 4,
    model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel) }
  const processRunner = async (bin, argv, opts) => {
    if (bin !== 'scripted-codex') return runNativeProcess(bin, argv, opts)
    const label = opts.env.PANDASTACK_HUNT_LABEL, role = opts.env.PANDASTACK_HUNT_ROLE
    for (const file of [opts.logFile, `${opts.logFile}.stderr`]) closeSync(openSync(file, 'w'))
    onStep(role, dirname(opts.logFile))
    writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n')
    let result = sample(JSON.parse(readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8')))
    if (role === 'impact-mapper') result.lenses = Object.keys(TOKENS).map(lens => ({ lens, relevant: true, why: 'scripted', focus: [] }))
    if (role === 'hunter') result = { lens_token: TOKENS[label.replace('hunt: ', '')], coverage: [{ area: 'add', status: 'clean', note: 'scripted' }], findings: [] }
    writeFileSync(argv[argv.indexOf('--output-last-message') + 1], JSON.stringify(result))
    return 0
  }
  return runNativeHunt({ repo, tree: join(stateDir, 'tree'), stateDir, config, mode: 'discover', fixBranch: branch, processRunner,
    log: () => {}, isolationProbe: () => ({ pidns: true }) })
}

function fixture(root) {
  const repo = join(root, 'repo')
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
  return { repo, stateDir: prep.stateDir, branch: prep.branch }
}

await test('steps of a hunt that is still running are not ranked as lost work', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-running-hunt-')))
  try {
    const target = fixture(root), papercuts = join(root, 'papercuts')
    mkdirSync(papercuts)
    let hunters = 0, during = null
    // The report runs as the fourth hunter starts: three hunters have already succeeded, and this process still holds the hunt's lock.
    await hunt(target, (role, runDir) => {
      if (role !== 'hunter' || ++hunters !== 4) return
      const report = spawnSync(process.execPath, [join(REPO, 'scripts/pandastack.mjs'), 'problems', '--repo', target.repo, '--json'],
        { encoding: 'utf8', env: { ...process.env, PANDASTACK_PAPERCUT_DIR: papercuts } })
      during = { report, locked: existsSync(join(target.stateDir, 'native.lock')), finished: existsSync(join(runDir, 'result.json')),
        logs: readdirSync(runDir).filter(name => /-hunter\.jsonl$/.test(name)).length }
    })
    assert.ok(during, `the hunt started only ${hunters} hunters`)
    assert.deepEqual([during.locked, during.finished, during.logs], [true, false, 4])
    assert.equal(during.report.status, 0, during.report.stderr)
    const lost = JSON.parse(during.report.stdout).ranked.filter(row => row.kind === 'step-outcome' && row.name === 'Step unknown')
    assert.deepEqual(lost.map(row => `${row.name} in ${row.count} of ${row.total}, ${row.provider} / ${row.step}`), [],
      `steps of a hunt that is still running are ranked as lost work: ${JSON.stringify(lost)}`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
