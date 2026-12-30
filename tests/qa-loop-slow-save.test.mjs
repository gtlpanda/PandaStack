// The QA loop on the real native host and its real checkpoint store, with a fake codex (no model, no network): a save
// still open at the host's deadline finishes while the host closes. qa-loop must see that nothing is held, go on with
// the same invocation without a person, and never pay again for a leaf whose result was saved.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from '../scripts/workflow-harness.mjs'
import { review } from '../acceptance/native-runtime/nr-02-runtime-support.mjs'
import { ROOT, SOURCE, assembleRoleInstructions, makeCase, setReplies, leafEnv, order, readJson, wire } from './dev-native-support.mjs'

const PRELOAD = join(SOURCE, 'tests/fixtures/slow-checkpoint-save.mjs')
writeFileSync(join(ROOT, 'core/skills/verify/verify.sh'), 'echo "VERIFY: PASS"\n')

await test('a save that outlasts the run: qa-loop finishes the same invocation by itself, and the saved leaf is called once', () => {
  const c = makeCase()
  setReplies(c, { checker: wire({ verdict: 'PASS', verify_block: 'VERIFY: PASS', failures: [] }), reviewer: wire(review()), 'qa-auditor': wire(review()) },
    ['checker', 'reviewer', 'qa-auditor'].map(role => ({ role,
      prefix: assembleRoleInstructions({ installationRoot: ROOT, name: role }).instructions + '\n\n' })))
  const file = join(c.dir, 'qa-args.json')
  // The first leaf must finish inside this limit on a loaded machine; the slow save then lasts until it has passed.
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, repo: c.repo, installationRoot: ROOT, codexBin: c.codex, env: leafEnv(c), timeoutMs: 20000 }))
  const r = spawnSync(process.execPath, [join(SOURCE, 'graphs/qa/tool/qa-loop.mjs'), '--args-file', file], { encoding: 'utf8', timeout: 120000,
    env: { PATH: process.env.PATH, HOME: c.dir, SLOW_SAVE_DIR: c.dir, SLOW_SAVE_HOSTS: '1', NODE_OPTIONS: `--import=${JSON.stringify(PRELOAD)}` } })
  assert.equal(readFileSync(join(c.dir, 'hosts'), 'utf8').length, 2, `the host ran twice; qa-loop said ${r.stderr}`)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(order(c), ['checker', 'reviewer', 'qa-auditor'], 'one provider call per leaf over both runs')
  const report = JSON.parse(r.stdout), ledgerDir = join(c.repo, '.git/harness-loop')
  assert.deepEqual([report.status, report.recorded], ['done', true])
  assert.deepEqual(readJson(join(ledgerDir, 'ledger.json')).runs.map(run => run.invocationId), [report.invocationId])
  assert.equal(readdirSync(join(ledgerDir, 'native-runs')).filter(name => !name.endsWith('.json')).length, 1, 'one invocation')
  assert.equal(existsSync(join(ledgerDir, 'native-inflight.json')), false)
})
