// checkouts-declined-covered.test.mjs - a step one provider declined is no longer open once a later hunt finished at the same commit.
// A throwaway repository, the real intake and the real last command of a hunt: no model is called.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'
import { readLedger, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { cleanAfterHunt } from '../skills/bughunt/checkouts.mjs'

delete process.env.PANDASTACK_CLEAN_HUNT_TREE
const SKILL = fileURLToPath(new URL('../skills/bughunt/', import.meta.url))

async function fixture(work) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'checkouts-declined-')), repo = join(root, 'repo')
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  try {
    mkdirSync(repo); git('init', '-qb', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'f@example.invalid')
    writeFileSync(join(repo, 'index.mjs'), 'export const a = 1\n'); git('add', '.'); git('commit', '-qm', 'base')
    git('switch', '-qc', 'one'); writeFileSync(join(repo, 'index.mjs'), 'export const a = 2\n'); git('commit', '-qam', 'one'); git('switch', '-q', 'main')
    const intake = () => {
      const run = spawnSync(process.execPath, [join(SKILL, 'intake.mjs'), repo, '--branch', 'one', '--base', 'main'], { encoding: 'utf8' })
      assert.equal(run.status, 0, run.stdout + run.stderr)
      const state = dirname(run.stdout.split('\n')[0])
      return { state, tree: join(state, 'tree'), doc: JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')) }
    }
    const save = (h, result) => {
      const file = join(h.state, 'ledger.json'), full = { findings: [], startedAt: h.doc.at, head: h.doc.target.head, ...result }
      writeFileSync(join(h.state, 'result.json'), JSON.stringify(full))
      const ledger = saveRun(readLedger(file, h.doc.key), h.doc, full, new Date().toISOString())
      writeLedger(file, ledger)
      return ledger
    }
    const clean = async h => { const log = []; await cleanAfterHunt(h.state, { log: line => log.push(line) }); return log }
    return await work({ intake, save, clean })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('a finished hunt at the same commit takes the checkout away, also after another provider declined a step there', () => fixture(async f => {
  // The first provider declines the impact map, which ends its hunt: until someone hunts this commit, the checkout stays.
  const declined = f.intake()
  f.save(declined, { status: 'escalate', reason: 'declined', declined: ['impact map'] })
  assert.deepEqual(await f.clean(declined), [`note: kept the hunt's checkout ${declined.tree}: declined-step-open`])

  // Another provider then hunts the same commit from the start and covers every lens, so no step is left to anyone.
  const finished = f.intake(), lenses = finished.doc.lenses.routed
  assert.equal(finished.doc.target.head, declined.doc.target.head)
  const ledger = f.save(finished, {
    status: 'done', routing: { lenses, reasons: {} },
    coverage: lenses.map(lens => ({ lens, status: 'covered', areas: 1, note: '' })),
    history: [{ node: 'impact' }, ...lenses.map(lens => ({ node: 'hunt', lens }))],
  })
  assert.deepEqual(ledger.runs.map(run => [run.status, run.full ?? null]), [['escalate', null], ['done', true]])

  const log = await f.clean(finished), expected = [`note: removed the hunt's checkout ${finished.tree}; its report and ledger stay`]
  assert.deepEqual([log, existsSync(finished.tree)], [expected, false],
    `BUGHUNT-F1 a finished hunt leaves its checkout because of an earlier declined run at the same commit: ${JSON.stringify(log)}`)
}))
