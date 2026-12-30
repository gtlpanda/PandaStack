// provider-report counts a declined hunter under its lens, also when no other hunter of that run finished.
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runNativeHunt, runNativeProcess } from '../skills/bughunt/native-runner.mjs'
import { prepareHunt } from '../skills/bughunt/land.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'

function fixture() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'declined-lens-')))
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
  const config = { ...structuredClone(DEFAULTS), root: repo, codexBin: 'scripted-codex', backend: 'codex', maxConcurrentSubagents: 4,
    model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel) }
  return { repo, prep, config, close: () => rmSync(repo, { recursive: true, force: true }) }
}

const sample = s => s.type === 'object' ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]))
  : s.type === 'array' ? [] : s.enum ? s.enum[0] : s.type === 'string' ? '' : s.type === 'boolean' ? false : 0

// The scripted provider maps the change, declines the security hunter, and is out of quota for every other step.
async function hunt(f) {
  const sent = []
  const processRunner = async (bin, argv, opts) => {
    if (bin !== 'scripted-codex') return runNativeProcess(bin, argv, opts)
    const label = opts.env.PANDASTACK_HUNT_LABEL
    sent.push(label)
    writeFileSync(`${opts.logFile}.stderr`, '')
    if (label !== 'impact map') {
      const message = label === 'hunt: security' ? 'This content was flagged for possible cybersecurity risk.' : 'usage limit reached'
      writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.failed', error: { message } }) + '\n')
      return 1
    }
    writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n')
    const result = sample(JSON.parse(readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8')))
    result.lenses = [{ lens: 'security', relevant: true, why: 'scripted', focus: [] }]
    writeFileSync(argv[argv.indexOf('--output-last-message') + 1], JSON.stringify(result))
    return 0
  }
  const run = await runNativeHunt({ repo: f.repo, tree: join(f.prep.stateDir, 'tree'), stateDir: f.prep.stateDir, config: f.config,
    mode: 'discover', fixBranch: f.prep.branch, processRunner, elsewhere: {}, log: () => {}, isolationProbe: () => ({ pidns: true }) })
  return { ...run, sent }
}

await test('a declined hunter is counted under its lens when the other hunters hit a usage limit', async () => {
  const f = fixture()
  try {
    const { sent, ledger } = await hunt(f)
    assert.deepEqual(sent.slice(0, 2), ['impact map', 'hunt: security'])
    assert.ok(sent.includes('hunt: logic'), sent.join(', '))
    assert.deepEqual(ledger.runs.at(-1).declined, ['hunt: security'])
    const r = spawnSync(process.execPath, [join(REPO, 'scripts/pandastack.mjs'), 'provider-report', '--repo', f.repo, '--json'], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const declined = JSON.parse(r.stdout).filter(line => line.declined).map(line => [line.provider, line.step, line.declined])
    assert.deepEqual(declined, [['codex', 'security', 1]],
      `BUGHUNT-F4 provider-report does not count the declined security hunter under its lens: ${JSON.stringify(declined)}`)
  } finally { f.close() }
})
