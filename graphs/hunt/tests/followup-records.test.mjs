import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { acceptFollowup, acceptMain, findingFingerprint, readFollowups } from '../skills/bughunt/followups.mjs'
import { gitEnv } from '../skills/bughunt/git-env.mjs'
import { emptyLedger, writeLedger } from '../../../core/skills/findings/findings.mjs'

const head = 'a'.repeat(40)
const finding = {
  finding_id: 'F1', head, file_path: 'src/example.js', line_range: [1, 2],
  bug_category: 'logic', severity: 'MEDIUM', verification_status: 'confirmed',
  fix_status: 'none', history: [], test_results: [], confidence: 79,
  title: 'Ignores a valid value', description: 'The value is dropped',
  failure_scenario: { trigger: 'submit zero', path: 'parser', observable: 'zero disappears' },
  expected_behavior: 'retain zero', actual_behavior: 'discard zero',
  evidence: [{ file: 'src/example.js', line: 1, quote: 'if (!value) return' }],
  sources: ['hunter:logic'],
}

test('finding identity includes exact location and wording', () => {
  for (const edit of [{ file_path: 'src/other.js' }, { line_range: [2, 3] },
    { title: 'Different title' }, { description: 'Different wording' }, { finding_id: 'F2' }]) {
    assert.notEqual(findingFingerprint({ ...finding, ...edit }), findingFingerprint(finding))
  }
})

test('record belongs to the open PR head and retains the first reason', t => {
  const repo = mkdtempSync(join(tmpdir(), 'followup-records-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  assert.equal(spawnSync('git', ['init', '-q', repo], { env: gitEnv() }).status, 0)
  const common = join(repo, '.git')
  const target = { pr: 17, head }
  const write = f => writeLedger(join(common, 'bughunt/pr-17/ledger.json'), {
    ...emptyLedger('pr-17'), target, findings: [f], status: 'done',
    runs: [{ head, status: 'done' }],
  })
  write(finding)
  const args = {
    repo, number: '17', id: 'F1', why: 'A maintenance ticket covers it',
    tracked: 'https://github.com/example/repo/issues/42',
    readPr: () => ({ number: 17, state: 'OPEN', headRefOid: head }),
  }

  for (const edit of [{ number: '../17' }, { id: 'F0' }, { why: '\n' }, { tracked: 'javascript:alert(1)' },
    { readPr: () => ({ number: 17, state: 'OPEN', headRefOid: 'b'.repeat(40) }) },
    { readPr: () => ({ number: 17, state: 'CLOSED', headRefOid: head }) }]) {
    assert.throws(() => acceptFollowup({ ...args, ...edit }))
  }
  for (const edit of [{ severity: 'HIGH' }, { verification_status: 'contested' },
    { sources: ['hunter:logic', 'hunter:security'] }, { stale: true }]) {
    write({ ...finding, ...edit })
    assert.throws(() => acceptFollowup(args))
  }
  assert.deepEqual(readFollowups(common), [])
  write(finding)
  const cli = ['F1', '--pr', args.number, '--why', args.why, '--tracked', args.tracked]
  const disabled = spawnSync(process.execPath, [fileURLToPath(new URL('../../../scripts/pandastack.mjs', import.meta.url)),
    'accept', ...cli], { cwd: repo, encoding: 'utf8' })
  assert.equal(disabled.status, 2)
  assert.match(disabled.stderr, /disabled until the review guard/)
  assert.deepEqual(readFollowups(common), [])
  t.mock.method(console, 'log', () => {})
  assert.equal(acceptMain(cli, { enabled: true, repo, loadPr: args.readPr }), 0)
  const [record] = readFollowups(common)
  assert.equal(record.head, head)
  assert.equal(record.fingerprint, findingFingerprint(finding))
  assert.deepEqual(acceptFollowup({ ...args, why: 'A replacement reason' }), record)
  assert.deepEqual(readFollowups(common), [record])
})
