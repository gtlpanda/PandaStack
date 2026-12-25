import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { closeFollowup, closureOf, receiptId } from '../skills/bughunt/followup-closure.mjs'
import { readFollowups, followupFilename } from '../skills/bughunt/followups.mjs'
import { publishOwnerRecord } from '../skills/bughunt/plan-approval.mjs'
import { gitEnv } from '../skills/bughunt/git-env.mjs'

test('closure is owner-gated, unambiguous and permanently keeps the acceptance', t => {
  const repo = mkdtempSync(join(tmpdir(), 'followup-closure-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  assert.equal(spawnSync('git', ['init', '-q', repo], { env: gitEnv() }).status, 0)
  const common = join(repo, '.git')
  const panda = fileURLToPath(new URL('../../../scripts/pandastack.mjs', import.meta.url))
  const invoke = (...args) => spawnSync(process.execPath, [panda, 'followups', ...args],
    { cwd: repo, encoding: 'utf8', env: gitEnv() })
  const dir = join(common, 'pandastack/followups')
  mkdirSync(dir, { recursive: true })
  const record = { pr: 2, head: 'a'.repeat(40), fingerprint: 'c'.repeat(64), id: 'F1', severity: 'MEDIUM',
    acceptedAt: '2026-12-24T00:00:00.000Z', why: 'Deferred', tracked: 'https://example.org/issues/1' }
  for (const entry of [record, { ...record, pr: 3 }]) publishOwnerRecord(dir, followupFilename(entry), entry)
  const records = readFollowups(common)
  assert.throws(() => closeFollowup(common, 'F1', 'Fixed'), /ambiguous/)
  assert.throws(() => closeFollowup(common, receiptId(record), ''), /reason/)
  const refused = invoke('close', receiptId(record), '--why', 'Fixed')
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /disabled until the review guard/)
  assert.equal(closureOf(common, record), null)
  const closed = closeFollowup(common, receiptId(record).slice(0, 12), 'Fixed in issue #1')
  assert.deepEqual(closeFollowup(common, receiptId(record), 'Rewrite history'), closed)
  assert.deepEqual(closureOf(common, record), closed)
  assert.deepEqual(readFollowups(common), records)
  const open = invoke()
  assert.equal(open.status, 0, open.stderr)
  assert.doesNotMatch(open.stdout, /PR #2/)
  assert.match(open.stdout, /PR #3/)
  const history = invoke('--all')
  assert.equal(history.status, 0, history.stderr)
  assert.match(history.stdout, /PR #2.*closed.*Fixed in issue #1/)
})
