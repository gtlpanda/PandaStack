// A hunt that hit the findings cap leaves its caps behind when the next hunt is prepared. Those caps record no run, so
// provider-report must not count them as one.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { prepareHunt } from '../graphs/hunt/skills/bughunt/land.mjs'
import { emptyLedger, saveRun, writeLedger } from '../core/skills/findings/findings.mjs'

const cli = fileURLToPath(new URL('../scripts/pandastack.mjs', import.meta.url))

function fixture(run) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'provider-report-capped-')))
  const git = (...argv) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  const commit = (text, message) => {
    writeFileSync(join(repo, 'index.mjs'), text)
    git('add', '.')
    git('commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Test')
    git('config', 'user.email', 'test@localhost')
    commit('export const add = (a, b) => a + b;\n', 'base')
    git('switch', '-qc', 'feature/test')
    run({ repo, commit })
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}

function report(repo) {
  const r = spawnSync(process.execPath, [cli, 'provider-report', '--json'], { cwd: repo, encoding: 'utf8', timeout: 15000 })
  assert.equal(r.status, 0, r.stderr)
  return { rows: JSON.parse(r.stdout), diagnostics: r.stderr }
}

await test('a hunt prepared after a capped one adds no unknown ledger to the provider report', () => fixture(({ repo, commit }) => {
  const prepare = stamp => {
    const prep = prepareHunt({ repo, target: 'feature/test', base: 'main', stamp })
    assert.ok(prep.stateDir, JSON.stringify(prep))
    return prep
  }
  const head = commit('export const add = (a, b) => Number(a) + Number(b);\n', 'feature')
  const first = prepare('first')
  // What a Claude workflow hunt leaves in its state directory.
  writeFileSync(join(first.stateDir, 'run.js'), '')
  writeFileSync(join(first.stateDir, 'input.json'), '{}')
  const capped = { status: 'done', findings: [], coverage: [{ lens: 'logic', status: 'covered' }], capped: true }
  writeLedger(join(first.stateDir, 'ledger.json'),
    saveRun(emptyLedger(first.key), { target: { head, label: 'feature/test' } }, capped, '2026-01-01T00:00:00.000Z'))
  const finished = [{ provider: 'claude', step: 'logic', completed: 1, declined: 0, ended: 0, unknown: 0 }]
  assert.deepEqual(report(repo).rows, finished, 'the finished capped hunt is reported')

  // The next hunt is prepared at a new head and has not saved a run yet.
  commit('export const add = (a, b) => Number(a) + Number(b) + 0;\n', 'next')
  const second = prepare('second')
  assert.equal(second.stateDir, first.stateDir)
  assert.ok(existsSync(join(second.stateDir, 'ledger-second.json')), 'the capped hunt is set aside')

  const { rows, diagnostics } = report(repo)
  assert.deepEqual(rows.filter(r => r.step === 'logic'), finished, 'the capped hunt is still reported once')
  assert.deepEqual(rows.filter(r => r.step === 'ledger'), [],
    `the caps carried to the next hunt are counted as a ledger with an unknown outcome:\n${diagnostics}`)
  assert.equal(diagnostics.includes(`unknown "bughunt/${second.key}/ledger.json"`), false,
    `the caps carried to the next hunt are listed as unknown:\n${diagnostics}`)

  // A third hunt sets those caps aside in turn: that copy records no run either.
  commit('export const add = (a, b) => Number(a) + Number(b) + 0 + 0;\n', 'third')
  assert.ok(existsSync(join(prepare('third').stateDir, 'ledger-third.json')), 'the caps are set aside too')
  assert.deepEqual(report(repo).rows, finished, 'still one finished hunt and nothing unknown')

  // Any other ledger with no run is still an unknown outcome.
  for (const other of [{}, { cappedHeads: [] }, { cappedHeads: [head], status: 'escalate' }, { cappedHeads: 'x' }]) {
    writeFileSync(join(first.stateDir, 'ledger.json'), JSON.stringify({ ...emptyLedger(first.key), ...other }))
    assert.equal(report(repo).rows.find(r => r.step === 'ledger')?.unknown, 1, JSON.stringify(other))
  }
}))

if (summary().fail) process.exitCode = 1
