// release-native-policy-merge.test.mjs - `release-native.mjs policy-merge` (merge-policy P7b): the release CLI merges a
// policy approval itself, with no leaf. It judges the PR again, claims the one merge marker, runs one fixed `gh pr merge`,
// reads the PR back, and appends the authoritative record. Every refusal comes before the marker and before any merge.
// Run by scripts/test-workflow.mjs. Fixture: release-native-fixture.mjs (a real temp repo, a fake gh that logs its calls).
import assert from 'node:assert/strict'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { fixture, J, MERGE_SHA, MERGED_AT } from './release-native-fixture.mjs'

const policyApproval = (stateDir, head, more = {}) => writeFileSync(join(stateDir, 'approval.json'), J({ pr: 7, head, base: 'dev', by: 'policy', ...more }))
const SHA256 = /^[0-9a-f]{64}$/
const ISO = s => typeof s === 'string' && new Date(s).toISOString() === s

await test('policy-merge merges a policy approval at its head with one fixed gh call, then records it (P7b)', () => fixture(({ head, cli, read, merges, records, stateDir, targets }) => {
  assert.equal(cli('approve', { head, base: 'dev', policy: true }).exit, 0)
  const r = cli('policy-merge', {})
  assert.equal(r.exit, 0, r.error)
  assert.deepEqual(JSON.parse(r.stdout), { status: 'merged', file: 'ledger.json', stateDir, recorded: true })
  const [merge, ...more] = merges()
  assert.equal(more.length, 0, 'one merge call')
  const body = `Merged by the PandaStack merge policy at ${head}.\n\nPandaStack-Merged-By: policy/v1\nPandaStack-Policy-Head: ${head}\n`
  assert.deepEqual(merge.argv, ['pr', 'merge', '7', '--match-head-commit', head, '--squash', '--body', body], 'the method the policy judged, never --admin or --auto')
  assert.equal(merge.marker, true, 'the marker was claimed before gh merged')
  const ledger = read('ledger.json')
  assert.deepEqual([ledger.stage, ledger.status, ledger.pr, ledger.head, ledger.base], ['land', 'merged', 7, head, 'dev'])
  assert.deepEqual(ledger.merge, { outcome: 'MERGED', merge_sha: MERGE_SHA, by_this_attempt: true, detail: 'merged by the merge policy' })
  assert.deepEqual(read('merge.json'), { mergeSha: MERGE_SHA, targets }, 'verify runs as after land')
  const [record, ...others] = records()
  assert.equal(others.length, 0)
  assert.deepEqual(Object.keys(record), ['v', 'pr', 'base', 'head', 'mergeSha', 'method', 'checkedAt', 'mergedAt', 'factsSha256'])
  assert.deepEqual([record.v, record.pr, record.base, record.head, record.mergeSha, record.method, record.mergedAt], [1, 7, 'dev', head, MERGE_SHA, 'squash', MERGED_AT])
  assert.ok(ISO(record.checkedAt) && SHA256.test(record.factsSha256), J(record))
  assert.equal(read('merge-attempt.json').ghMerged, true, 'gh confirmed the merge, kept in the marker')
  assert.deepEqual(read('ledger.json').warnings, [])
}))

await test('policy-merge refuses before the marker and any merge: no approval, a person approval, a moved reading (P7b)', () => fixture(({ head, cli, approval, merges, read, stateDir }) => {
  assert.deepEqual([cli('policy-merge', {}).exit, cli('policy-merge', {}).error], [2, 'NO_APPROVAL'])
  writeFileSync(join(stateDir, 'approval.json'), J({ pr: 7, head, base: 'dev' }))
  assert.deepEqual([cli('policy-merge', {}).exit, cli('policy-merge', {}).error], [2, 'NOT_POLICY_APPROVAL'])
  policyApproval(stateDir, head, { pr: 8 })
  assert.equal(cli('policy-merge', {}).error, 'NO_APPROVAL', 'an approval of another PR')
  // The last reading must still be the ready one for the approved head and base (targets come from it).
  const ready = read('ledger.json')
  for (const ledger of [{ ...ready, stage: 'land' }, { ...ready, status: 'waiting' }, { ...ready, head: 'e'.repeat(40) }, { ...ready, base: 'main' }, { ...ready, pr: 8 }]) {
    writeFileSync(join(stateDir, 'ledger.json'), J(ledger))
    policyApproval(stateDir, head)
    assert.deepEqual([cli('policy-merge', {}).exit, cli('policy-merge', {}).error], [2, 'NOT_READY'], J(ledger))
  }
  rmSync(join(stateDir, 'ledger.json'))
  assert.equal(cli('policy-merge', {}).error, 'NOT_READY', 'no ledger')
  assert.deepEqual([merges(), read('merge-attempt.json'), approval().by], [[], null, 'policy'])
}))

await test('policy-merge judges again: unreadable facts keep the approval (exit 3), a refusal deletes it (exit 2), no marker, no merge (P7b)', () => fixture(({ git, head, cli, approval, merges, read, stateDir, view }) => {
  for (const [answers, error, exit, kept] of [
    [{ 'pr view 7 --json number': null }, 'POLICY_UNREADABLE', 3, true],
    [{ api: null }, 'POLICY_UNREADABLE', 3, true],
    [{ 'pr view 7 --json number': view({ headRefOid: 'f'.repeat(40) }) }, 'POLICY_UNREADABLE', 3, true], // a head not in this clone
    [{ 'pr checks': J([{ name: 'test', bucket: 'fail' }]) }, 'NOT_ELIGIBLE', 2, false],
    [{ 'pr view 7 --json number': view({ url: 'https://github.com/o/fork/pull/7' }) }, 'NOT_ELIGIBLE', 2, false],
    [{ 'pr view 7 --json number': view({ mergeStateStatus: 'BEHIND' }) }, 'NOT_ELIGIBLE', 2, false],
    [{ 'pr view 7 --json number': view({ baseRefName: 'main' }) }, 'HEAD_MISMATCH', 2, false],
  ]) {
    policyApproval(stateDir, head)
    const r = cli('policy-merge', {}, answers)
    assert.deepEqual([r.exit, r.error, r.stdout], [exit, error, ''], J(answers))
    assert.equal(approval() !== null, kept, `${J(answers)}: the approval is ${kept ? 'kept' : 'deleted'}`)
    assert.deepEqual([merges(), read('merge-attempt.json')], [[], null], J(answers))
  }
  // An unfetched base is unreadable too.
  policyApproval(stateDir, head)
  git('update-ref', '-d', 'refs/remotes/origin/dev')
  assert.deepEqual([cli('policy-merge', {}).error, merges(), read('merge-attempt.json')], ['POLICY_UNREADABLE', [], null])
}))

await test('policy-merge merges at most once: a rerun only reads the PR back, and a person attempt refuses it (P7b)', () => fixture(({ head, cli, approval, merges, records, read, stateDir }) => {
  policyApproval(stateDir, head)
  assert.equal(cli('policy-merge', {}).exit, 0)
  const again = cli('policy-merge', {})
  assert.equal(again.exit, 0, again.error)
  assert.equal(JSON.parse(again.stdout).status, 'merged')
  assert.equal(merges().length, 1, 'no second merge')
  assert.equal(read('ledger.json').merge.by_this_attempt, true, 'gh confirmed it in the first run (kept in the marker)')
  assert.equal(JSON.parse(again.stdout).recorded, true)
  assert.equal(records().length, 1, 'recorded once')
  // A merge attempt that land made (a person's) is never followed by a policy merge or a policy read-back.
  writeFileSync(join(stateDir, 'merge-attempt.json'), J({ pr: 7, head, base: 'dev', at: new Date().toISOString() }))
  assert.deepEqual([cli('policy-merge', {}).exit, cli('policy-merge', {}).error], [2, 'MERGE_ALREADY_ATTEMPTED'])
  assert.equal(merges().length, 1)
  assert.ok(approval())
}))

await test('a failed gh merge escalates with no record and is never retried; a later run reads the merge back (P7b)', () => fixture(({ head, cli, merges, records, read, stateDir }) => {
  policyApproval(stateDir, head)
  const open = { 'pr merge': null, 'pr view 7 --json state': J({ state: 'OPEN', mergeCommit: null, headRefOid: head, baseRefName: 'dev' }) }
  const r = cli('policy-merge', {}, open)
  assert.equal(r.exit, 0, r.error)
  assert.deepEqual(JSON.parse(r.stdout), { status: 'escalate', file: 'ledger.json', stateDir, recorded: false })
  assert.match(read('ledger.json').reason, /^gh pr merge did not merge; the merge may or may not have happened: read the pull request before anything else$/)
  assert.deepEqual([read('merge.json'), records(), merges().length, read('merge-attempt.json').ghMerged], [null, [], 1, false])
  // gh reports it merged now (the first call merged after all): merged, not by this attempt, unrecorded, and it says so.
  const later = cli('policy-merge', {})
  assert.equal(JSON.parse(later.stdout).status, 'merged')
  const ledger = read('ledger.json')
  assert.deepEqual([ledger.merge.by_this_attempt, read('merge.json').mergeSha, records(), merges().length], [false, MERGE_SHA, [], 1])
  assert.ok(ledger.warnings.some(w => /^not recorded/.test(w)), J(ledger.warnings))
}))

// gh 2.89.0 exits 0 without merging when its own reading finds the PR merged (someone merged it after the judgment).
await test("gh finding the PR already merged is a merge, but not the policy's: no record (P7b, audit B)", () => fixture(({ head, cli, records, read, stateDir }) => {
  policyApproval(stateDir, head)
  const r = cli('policy-merge', {}, { 'pr merge': { err: '! Pull request o/r#7 was already merged\n' } })
  assert.deepEqual(JSON.parse(r.stdout), { status: 'merged', file: 'ledger.json', stateDir, recorded: false })
  assert.deepEqual([read('ledger.json').merge.by_this_attempt, records(), read('merge-attempt.json').ghMerged], [false, [], false])
}))

await test('gh failing while GitHub reports the PR merged at the head, in the same run: merged, unrecorded, said (P7b, audit C)', () => fixture(({ head, cli, records, read, stateDir }) => {
  policyApproval(stateDir, head)
  const r = cli('policy-merge', {}, { 'pr merge': { err: 'timed out', status: 1 } })
  assert.deepEqual(JSON.parse(r.stdout), { status: 'merged', file: 'ledger.json', stateDir, recorded: false })
  assert.deepEqual([read('ledger.json').merge.by_this_attempt, records()], [false, []])
  assert.ok(read('ledger.json').warnings.some(w => /^not recorded/.test(w)))
}))

await test('a merge gh confirmed but could not read back is recorded by the next run, once (P7b, audit C)', () => fixture(({ head, cli, records, read, stateDir, merges }) => {
  policyApproval(stateDir, head)
  const first = cli('policy-merge', {}, { 'pr view 7 --json state': null })
  assert.deepEqual(JSON.parse(first.stdout), { status: 'escalate', file: 'ledger.json', stateDir, recorded: false })
  assert.match(read('ledger.json').reason, /^the pull request could not be read back; /)
  assert.deepEqual(records(), [])
  for (let run = 0; run < 2; run++) {
    const again = cli('policy-merge', {})
    assert.deepEqual(JSON.parse(again.stdout), { status: 'merged', file: 'ledger.json', stateDir, recorded: true }, `run ${run}`)
    assert.equal(read('ledger.json').merge.by_this_attempt, true)
  }
  assert.deepEqual([records().length, records()[0].mergeSha, merges().length], [1, MERGE_SHA, 1], 'one record, one merge')
}))

await test('a read-back that is not this merge escalates with no record: another base, no merge commit, a queue (P7b, audit C, E)', () => fixture(({ head, cli, records, read, stateDir }) => {
  const ready = read('ledger.json')
  const merged = more => ({ 'pr view 7 --json state': J({ state: 'MERGED', mergeCommit: { oid: MERGE_SHA }, mergedAt: MERGED_AT, headRefOid: head, baseRefName: 'dev', ...more }) })
  for (const [answers, why] of [
    [merged({ baseRefName: 'main' }), 'the pull request merged into another base'],
    [merged({ mergeCommit: null }), 'GitHub gave no merge commit'],
    [merged({ headRefOid: 'e'.repeat(40) }), 'the pull request merged at another head'],
    [{ 'pr view 7 --json state': J({ state: 'OPEN', mergeCommit: null, headRefOid: head, baseRefName: 'dev' }) }, 'gh reported a merge, but the pull request is OPEN'],
  ]) {
    rmSync(join(stateDir, 'merge-attempt.json'), { force: true })
    writeFileSync(join(stateDir, 'ledger.json'), J(ready))
    policyApproval(stateDir, head)
    const r = cli('policy-merge', {}, answers)
    assert.equal(JSON.parse(r.stdout).status, 'escalate', why)
    assert.equal(read('ledger.json').reason.split('; ')[0], why)
    assert.deepEqual([records(), read('merge.json')], [[], null], why)
  }
}))

await test('a policy marker that is not well formed is a merge attempt the policy cannot read back (P7b)', () => fixture(({ head, cli, merges, stateDir }) => {
  for (const marker of [{ by: 'policy', pr: 7, head: [head] }, { by: 'policy', pr: 8, head }, { by: 'policy', pr: 7, head: head.slice(0, 12) }]) {
    writeFileSync(join(stateDir, 'merge-attempt.json'), J(marker))
    assert.deepEqual([cli('policy-merge', {}).exit, cli('policy-merge', {}).error], [2, 'MERGE_ALREADY_ATTEMPTED'], J(marker))
  }
  assert.deepEqual(merges(), [])
}))

await test('policy-merge merges with --merge when that is the method the policy judged (P7b)', () => fixture(({ head, cli, merges, records, stateDir }) => {
  policyApproval(stateDir, head)
  assert.equal(cli('policy-merge', {}).exit, 0)
  assert.equal(merges()[0].argv[5], '--merge')
  assert.equal(records()[0].method, 'merge')
}, { method: 'merge' }))

await test('a record that cannot be appended after the merge is reported, never thrown (P7b)', () => fixture(({ repo, head, cli, read, stateDir }) => {
  policyApproval(stateDir, head)
  writeFileSync(join(repo, '.git', 'pandastack'), 'not a directory\n')
  const r = cli('policy-merge', {})
  assert.equal(r.exit, 0, r.error)
  assert.deepEqual(JSON.parse(r.stdout), { status: 'merged', file: 'ledger.json', stateDir, recorded: false })
  const ledger = read('ledger.json')
  assert.equal(ledger.status, 'merged')
  assert.ok(ledger.warnings.some(w => /merge record/.test(w)), J(ledger.warnings))
  assert.equal(read('merge.json').mergeSha, MERGE_SHA)
}))

await test('policy-merge takes exactly repo and pr (P7b)', () => fixture(({ root, cli, merges }) => {
  for (const args of [{ head: 'a'.repeat(40) }, { policy: true }, { installationRoot: root }]) {
    assert.deepEqual([cli('policy-merge', args).exit, cli('policy-merge', args).error], [1, 'INVALID_ARGS'], J(args))
  }
  assert.deepEqual(merges(), [])
}))

await test('policy-merge merges, records and keeps its state in this checkout, whatever GIT_* it inherited (P7b, P7b1a hunt F1)', () => fixture(({ other, head, cli, records, read, stateDir }) => {
  policyApproval(stateDir, head)
  const r = cli('policy-merge', {}, {}, { GIT_DIR: join(other, '.git'), GIT_COMMON_DIR: join(other, '.git') })
  assert.equal(r.exit, 0, r.error)
  assert.deepEqual([JSON.parse(r.stdout).status, records().length, read('merge.json').mergeSha], ['merged', 1, MERGE_SHA])
  assert.equal(existsSync(join(other, '.git', 'pandastack')), false, 'nothing written in the other checkout')
}))
