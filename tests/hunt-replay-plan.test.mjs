// Exercise historical replay admission and paired scoring with synthetic records.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { safeGit } from '../graphs/hunt/skills/bughunt/git-env.mjs'
import { planReplay, replayArgs } from '../scripts/evals/hunt-replay-plan.mjs'
import { replayDecision } from '../scripts/evals/hunt-replay-decision.mjs'

const args = ['--old', '.', '--new', '.', '--items', 'items.json', '--out', 'result',
  '--provider', 'codex', '--model', 'test-model', '--effort', 'high']

test('validates the plan options before acting', () => {
  assert.equal(replayArgs(args).run, false)
  assert.equal(replayArgs(args).maxSteps, 40)
  assert.equal(replayArgs([...args, '--run', '--target', 'opened:lib/read.js']).run, true)
  for (const bad of [null, 2, '', [], {}]) assert.throws(() => replayArgs(bad), /options|required/)
  assert.throws(() => replayArgs([...args, '--target', 'declines']), /declines is not a supported target/)
  assert.throws(() => replayArgs([...args, '--effort', 'low']), /duplicate --effort/)
  assert.throws(() => replayArgs([...args, '--max-steps', '1.5']), /positive integer/)
})

test('checks actual branch history, duplicate work and the two-arm limit', t => {
  const repo = mkdtempSync(join(tmpdir(), 'hunt-plan-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...argv) => {
    const result = safeGit(repo, argv)
    assert.equal(result.ok, true, result.error)
    return result.stdout.trim()
  }
  git('init', '-q')
  git('-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '--allow-empty', '-qm', 'base')
  const mergeBase = git('rev-parse', 'HEAD')
  git('-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '--allow-empty', '-qm', 'head')
  const head = git('rev-parse', 'HEAD')
  const key = 'branch-example'
  const dir = join(repo, '.git', 'bughunt', key)
  mkdirSync(dir, { recursive: true })
  const ledger = { version: 1, key, target: { kind: 'branch', label: 'example', head, mergeBase },
    findings: Array.from({ length: 21 }, (_, index) => ({
      finding_id: 'F' + (index + 1), file_path: 'index.js', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM',
      confidence: 90, title: 'Count missing', description: 'A sum is empty', failure_scenario: { trigger: 'Add one', path: 'sum', observable: 'The result is zero' },
      expected_behavior: 'One', actual_behavior: 'Zero', evidence: [{ file: 'index.js', line: 1, quote: 'The count starts at zero' }],
      verification_status: 'reproduced', fix_status: 'none', head, history: [], test_results: []
    })),
    coverage: [], status: 'done', runs: [{ head, status: 'done' }] }
  const save = (file, value) => writeFileSync(join(dir, file), JSON.stringify(value))
  save('ledger.json', ledger)
  const items = ledger.findings.map(f => ({ repo, hunt: key + '/ledger.json', finding: f.finding_id }))
  const opts = { ...replayArgs(args), old: repo, new: repo, out: join(repo, '..', 'tested-result') }
  assert.equal(planReplay(opts, items.slice(0, 20)).steps, 40)
  assert.throws(() => planReplay(opts, items), /42 model steps exceeds the limit of 40/)
  assert.throws(() => planReplay(opts, [items[0], items[0]]), /duplicate finding/)
  for (const bad of [null, 1, '', {}, [null], [{ ...items[0], finding: [] }]]) {
    assert.throws(() => planReplay(opts, bad), /items|finding/)
  }
  save('ledger-earlier.json', { ...ledger, runs: [{ head: mergeBase, declined: ['reproduce: F21'] }] })
  let plan = planReplay(opts, items)
  assert.equal(plan.steps, 0)
  assert.match(plan.items[0].skip, /recorded decline/)
  rmSync(join(dir, 'ledger-earlier.json'))
  save('ledger-earlier.json', null)
  plan = planReplay(opts, items.slice(0, 1))
  assert.match(plan.items[0].skip, /uncertain refusal history/)
})

test('scores only finished, non-declined pairs using an exact sign test', () => {
  const arm = (settled, opened) => ({ finished: true, declined: false, settled, opened, tokens: 5 })
  const pairs = Array.from({ length: 15 }, (_, i) => ({ old: arm(true, i < 7), new: arm(true, false) }))
  const result = replayDecision(pairs, 'opened:evidence.mjs')
  assert.equal(result.decision, 'eligibleForReview')
  assert.equal(result.p, 0.015625)
  assert.equal(replayDecision(pairs.slice(0, 14), 'opened:evidence.mjs').decision, 'inconclusive')
  assert.equal(replayDecision(pairs, null).decision, 'inconclusive')
  pairs[0].new.settled = false
  assert.equal(replayDecision(pairs, 'opened:evidence.mjs').decision, 'reject')
  pairs[0].new.declined = true
  const held = replayDecision(pairs, 'opened:evidence.mjs')
  assert.equal(held.decision, 'inconclusive')
  assert.equal(held.losses, 0)
  pairs[0].new.declined = false
  pairs[0].new.settled = true
  pairs[1].old.opened = false
  pairs[2].old.opened = false
  assert.equal(replayDecision(pairs, 'opened:evidence.mjs').p, 0.0625)
  assert.equal(replayDecision(pairs, 'opened:evidence.mjs').decision, 'inconclusive')
})
