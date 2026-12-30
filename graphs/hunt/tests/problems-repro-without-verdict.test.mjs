// A reproduction whose evidence run ends without a verdict was still an attempt. `pandastack problems` counts it as unknown
// and names it under the record gaps, also when the hunt saved its graph result.
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runNativeHunt, runNativeProcess } from '../skills/bughunt/native-runner.mjs'
import { prepareHunt } from '../skills/bughunt/land.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'

const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const bug = (bug_category, title, trigger, quote) => ({ file_path: 'index.mjs', line_range: [1, 1], bug_category, severity: 'MEDIUM', confidence: 90,
  title, description: title, failure_scenario: { trigger, path: quote, observable: title }, expected_behavior: 'reject it', actual_behavior: 'accepts it',
  evidence: [{ file: 'index.mjs', line: 1, quote }] })
const BUGS = { logic: [bug('logic', 'add turns null into zero', 'add(null, 1)', 'Number(a)')],
  regression: [bug('regression', 'joining two words was dropped entirely', 'add("x", "y")', 'Number(b)')] }

const sample = s => s.type === 'object' ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]))
  : s.type === 'array' ? [] : s.enum ? s.enum[0] : s.type === 'string' ? '' : s.type === 'boolean' ? false : 0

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

// One discover hunt with a scripted provider that confirms both bugs and writes a test for each. The evidence command of F1
// ends ERROR. The one of F2 is then stopped at the hunt's deadline (exit 124), before it printed a verdict.
async function hunt({ repo, stateDir, branch }) {
  const config = { ...structuredClone(DEFAULTS), root: repo, codexBin: 'scripted-codex', backend: 'codex', maxConcurrentSubagents: 4,
    model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel) }
  const evidence = []
  let firstEnded
  const first = new Promise(resolve => { firstEnded = resolve })
  const processRunner = async (bin, argv, opts) => {
    if (bin !== 'scripted-codex') {
      if (argv[1] !== 'repro') return runNativeProcess(bin, argv, opts)
      const id = argv[3]
      writeFileSync(`${opts.logFile}.stderr`, '')
      if (id === 'F1') {
        writeFileSync(opts.logFile, 'EVIDENCE F1: the test timed out at the head\nEVIDENCE: ERROR F1\n')
        evidence.push(id)
        firstEnded()
        return 0
      }
      await first
      writeFileSync(opts.logFile, `EVIDENCE ${id} runner: node --test\n`)
      evidence.push(id)
      return 124
    }
    const label = opts.env.PANDASTACK_HUNT_LABEL, role = opts.env.PANDASTACK_HUNT_ROLE
    writeFileSync(`${opts.logFile}.stderr`, '')
    writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n')
    let result = sample(JSON.parse(readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8')))
    if (role === 'impact-mapper') result.lenses = Object.keys(TOKENS).map(lens => ({ lens, relevant: true, why: 'scripted', focus: [] }))
    if (role === 'hunter') {
      const lens = label.replace('hunt: ', '')
      result = { lens_token: TOKENS[lens], coverage: [{ area: 'add', status: BUGS[lens] ? 'finding' : 'clean', note: 'scripted' }], findings: BUGS[lens] ?? [] }
    }
    if (role === 'skeptic') Object.assign(result, { verdict: 'confirmed', introduced_by_change: 'yes', execution_path: 'add(null, 1)', severity: 'MEDIUM' })
    if (role === 'reproducer') Object.assign(result, { written: true, test_file: 'tests/add.test.mjs', how_it_fails: 'scripted' })
    writeFileSync(argv[argv.indexOf('--output-last-message') + 1], JSON.stringify(result))
    return 0
  }
  await runNativeHunt({ repo, tree: join(stateDir, 'tree'), stateDir, config, mode: 'discover', fixBranch: branch, processRunner,
    log: () => {}, isolationProbe: () => ({ pidns: true }) })
  return evidence
}

await test('a written reproduction without a verdict is counted as unknown when the hunt saved its result', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-no-verdict-')))
  try {
    const target = fixture(root), papercuts = join(root, 'papercuts')
    mkdirSync(papercuts)
    assert.deepEqual(await hunt(target), ['F1', 'F2'], 'the evidence command must run for both findings')
    const [run, ...others] = readdirSync(join(target.stateDir, 'native'))
    assert.deepEqual(others, [])
    const saved = JSON.parse(readFileSync(join(target.stateDir, 'native', run, 'result.json'), 'utf8'))
    assert.deepEqual(saved.findings.map(f => [f.finding_id, f.reproduction_artifact?.written]), [['F1', true], ['F2', true]])

    const report = spawnSync(process.execPath, [join(REPO, 'scripts/pandastack.mjs'), 'problems', '--repo', target.repo, '--json'],
      { encoding: 'utf8', env: { ...process.env, PANDASTACK_PAPERCUT_DIR: papercuts } })
    assert.equal(report.status, 0, report.stderr)
    const { ranked, tooFewToTell, diagnostics } = JSON.parse(report.stdout)
    const rows = [...ranked, ...tooFewToTell].filter(row => row.kind === 'reproduction-error')
    assert.deepEqual(rows.map(row => [row.name, row.count, row.total, row.unknown]), [['Reproduction ended ERROR', 1, 1, 1]],
      `BUGHUNT-F8 the reproduction of F2 ended without a verdict and is not counted as unknown: ${JSON.stringify(rows)}`)
    assert.ok(diagnostics.some(gap => /unknown reproduction verdict/.test(gap.message)),
      `BUGHUNT-F8 the reproduction of F2 without a verdict is not among the record gaps: ${JSON.stringify(diagnostics)}`)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
