// The verifiers' side of native-declined-steps.test.mjs: a declined grouping, validation, final check and replacement check, in whole native audits on the fake `codex`.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { declinedAudit, reportOf } from './native-fake-audit.mjs'
import { readJsonFile } from './ledger-fixtures.mjs'

const BY = 'declined by codex'
const gapsOf = dir => readJsonFile(dir, 'declined.json').gaps
const entries = dir => readJsonFile(dir, 'decisions.json').entries
const linux = { skip: NO_LINUX_STORES }

await test('a declined grouping: each candidate gets its ordinary validator, one per candidate, and never the declined prompt or a part of it', linux, async () => {
  const { first, second, plain } = await declinedAudit('d-cons', '^synth-cons$', { compare: true })
  assert.deepEqual(gapsOf(first.dir), ['consolidate'])
  const input = dir => JSON.parse(readFileSync(join(dir, 'stages', readJsonFile(dir, 'decisions.json').entries.find(e => e.decided_in).decided_in, 'input.json'), 'utf8'))
  // The same stage input as in an audit whose grouping ran and merged nothing, apart from where the run lies: the validator step, untouched by the decline.
  const bare = dir => JSON.parse(JSON.stringify(input(dir)).replaceAll(dir, '<run>'))
  assert.deepEqual(bare(first.dir), bare(plain.dir))
  assert.ok(!JSON.stringify(input(first.dir)).includes('You group the candidates'))
  for (const run of [first, second]) assert.deepEqual(run.sent.filter(l => /^v/.test(l)).sort(), ['v01', 'v02', 'v03', 'v04'])
  assert.ok(!second.sent.includes('synth-cons'))
})

await test('a declined validator: its candidate stays unvalidated and no second verifier gets it; the others are decided and verified', linux, async () => {
  const { first, second } = await declinedAudit('d-validate', '^v01$')
  const lost = entries(first.dir).find(e => e.n === 1)
  assert.deepEqual([lost.state, lost.unresolved, lost.attempts.map(a => a.kind)], ['unvalidated', BY, ['declined']])
  assert.deepEqual(gapsOf(first.dir), [`validate:${lost.fingerprint}`])
  assert.ok(!first.sent.includes('v01-t2'))
  assert.equal(entries(first.dir).filter(e => e.state === 'decided').length, 3)
  assert.ok(reportOf(first.dir).includes(`the validation of candidate \`${lost.fingerprint}\``))
  const again = entries(second.dir).find(e => e.fingerprint === lost.fingerprint)
  assert.deepEqual([again.state, again.unresolved, again.attempts], ['unvalidated', BY, []])
})

await test('every validator of a round declined: the round is not sent again, and the run ends with its report', linux, async () => {
  const { first, second } = await declinedAudit('d-validators', '^v')
  assert.deepEqual(first.sent.filter(l => l.startsWith('v')).sort(), ['v01', 'v02', 'v03', 'v04'])
  assert.ok(!second.sent.some(l => /^[vr]\d/.test(l)))
})

await test('a declined final check: the record is removed, no second verifier gets it, and the other records stay', linux, async () => {
  const { first, second } = await declinedAudit('d-verify', '^r02$')
  const lost = entries(first.dir).find(e => e.n === 2)
  assert.deepEqual([lost.phase5.state, lost.phase5.reason, lost.phase5.attempts.map(a => a.kind)], ['removed', BY, ['declined']])
  assert.ok(!first.sent.includes('r02-t2'))
  const kept = readJsonFile(first.dir, 'findings.json').map(f => f.fingerprint)
  assert.ok(kept.length > 0 && !kept.includes(lost.fingerprint))
  const again = entries(second.dir).find(e => e.fingerprint === lost.fingerprint)
  assert.deepEqual([again.phase5.state, again.phase5.reason, again.phase5.attempts], ['removed', BY, []])
})

await test('every final check declined: the round is not sent again and no lead is kept', linux, async () => {
  const { first, second } = await declinedAudit('d-verifiers', '^r\\d')
  assert.equal(first.sent.filter(l => /^r\d/.test(l)).length, new Set(first.sent.filter(l => /^r\d/.test(l))).size)
  assert.ok(readJsonFile(first.dir, 'findings.json').every(f => f.verdict === 'rejected'))
  assert.ok(!second.sent.some(l => /^r\d/.test(l)))
})
