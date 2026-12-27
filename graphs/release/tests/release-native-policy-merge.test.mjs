// release-native-policy-merge.test.mjs - `release-native.mjs policy-merge` (merge-policy P7b): the release CLI merges a
// policy approval itself, with no leaf. Rule 1 (P7b1c): it acts only on the tuple the approval was made for (the PR's
// url, number, head, base and the ready reading), read again just before the merge. Rule 2: only the run that claimed
// the merge marker writes the record, once, and only when its own read-back shows its merge; a rerun never records.
// Run by scripts/test-workflow.mjs. Fixture: release-native-fixture.mjs (a real temp repo, a fake gh that logs its calls).
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { fixture, J, LAST, MERGE_SHA, MERGED_AT, PR_URL, READBACK, readySha } from './release-native-fixture.mjs'

// A policy approval bound to the ready reading now in the state directory.
const policyApproval = (stateDir, head, read, more = {}) => writeFileSync(join(stateDir, 'approval.json'),
  J({ pr: 7, head, base: 'dev', by: 'policy', url: PR_URL, readySha: readySha(read('ledger.json')), ...more }))
// The read-back, by url and (as before P7b1c) by number.
const readback = json => ({ [READBACK]: json, 'pr view 7 --json state': json })
const mergedAs = (head, more = {}) => J({ state: 'MERGED', url: PR_URL, mergeCommit: { oid: MERGE_SHA }, mergedAt: MERGED_AT, headRefOid: head, baseRefName: 'dev', ...more })
const SHA256 = /^[0-9a-f]{64}$/
// The one merge claim of PR 7 at head in this clone (merge-record.mjs): auto-merge, policy-merge and land each create it
// immediately before sending a merge; one held already means no merge is sent (S2a hunt r4 F7).
const autoMarker = (repo, head) => join(realpathSync(join(repo, '.git')), 'pandastack', 'merge-claims', '7', `${head}.json`)
const ISO = s => typeof s === 'string' && new Date(s).toISOString() === s

await test('policy-merge merges a policy approval at its head, by url, with one fixed gh call, then records it (P7b)', () => fixture(({ head, cli, read, merges, records, stateDir, targets }) => {
  assert.equal(cli('approve', { head, base: 'dev', policy: true }).exit, 0)
  const bound = readySha(read('ledger.json'))
  const r = cli('policy-merge', {})
  assert.equal(r.exit, 0, r.error)
  assert.deepEqual(JSON.parse(r.stdout), { status: 'merged', file: 'ledger.json', stateDir, recorded: true })
  const [merge, ...more] = merges()
  assert.equal(more.length, 0, 'one merge call')
  const body = `Merged by the PandaStack merge policy at ${head}.\n\nPandaStack-Merged-By: policy/v1\nPandaStack-Policy-Head: ${head}\n`
  assert.deepEqual(merge.argv, ['pr', 'merge', PR_URL, '--match-head-commit', head, '--squash', '--body', body], 'the url, the method the policy judged, never --admin or --auto')
  assert.equal(merge.marker, true, 'the marker was claimed before gh merged')
  const ledger = read('ledger.json')
  assert.deepEqual([ledger.stage, ledger.status, ledger.pr, ledger.head, ledger.base], ['land', 'merged', 7, head, 'dev'])
  assert.deepEqual(ledger.merge, { outcome: 'MERGED', merge_sha: MERGE_SHA, by_this_attempt: true, detail: 'merged by the merge policy' })
  assert.deepEqual(read('merge.json'), { mergeSha: MERGE_SHA, targets }, 'verify runs as after land')
  const [record, ...others] = records()
  assert.equal(others.length, 0)
  assert.deepEqual(Object.keys(record), ['v', 'url', 'pr', 'base', 'head', 'readySha', 'mergeSha', 'method', 'checkedAt', 'mergedAt', 'factsSha256', 'openFindings'])
  assert.deepEqual(record.openFindings, [], 'the open findings it merged with: none for a docs-only PR')
  assert.deepEqual([record.v, record.url, record.pr, record.base, record.head, record.readySha, record.mergeSha, record.method, record.mergedAt],
    [1, PR_URL, 7, 'dev', head, bound, MERGE_SHA, 'squash', MERGED_AT])
  assert.ok(ISO(record.checkedAt) && SHA256.test(record.factsSha256), J(record))
  assert.deepEqual(ledger.warnings, [])
}))

await test('policy-merge refuses before the marker and any merge: no approval, a person approval, a reading not ready (P7b)', () => fixture(({ head, cli, approval, merges, read, stateDir }) => {
  assert.deepEqual([cli('policy-merge', {}).exit, cli('policy-merge', {}).error], [2, 'NO_APPROVAL'])
  writeFileSync(join(stateDir, 'approval.json'), J({ pr: 7, head, base: 'dev' }))
  assert.deepEqual([cli('policy-merge', {}).exit, cli('policy-merge', {}).error], [2, 'NOT_POLICY_APPROVAL'])
  policyApproval(stateDir, head, read, { pr: 8 })
  assert.equal(cli('policy-merge', {}).error, 'NO_APPROVAL', 'an approval of another PR')
  const ready = read('ledger.json')
  for (const ledger of [{ ...ready, stage: 'land' }, { ...ready, status: 'waiting' }, { ...ready, pr: 8 }]) {
    writeFileSync(join(stateDir, 'ledger.json'), J(ledger))
    policyApproval(stateDir, head, read)
    assert.deepEqual([cli('policy-merge', {}).exit, cli('policy-merge', {}).error], [2, 'NOT_READY'], J(ledger))
  }
  rmSync(join(stateDir, 'ledger.json'))
  assert.equal(cli('policy-merge', {}).error, 'NOT_READY', 'no ledger')
  assert.deepEqual([merges(), read('merge-attempt.json'), approval().by], [[], null, 'policy'])
}))

await test('policy-merge acts only on the tuple the approval was made for: any other is BINDING_CHANGED, nothing deleted (P7b1c rule 1)', () => fixture(({ head, cli, approval, calls, merges, read, stateDir }) => {
  const ready = read('ledger.json')
  for (const [ledger, more] of [[{ ...ready, head: 'e'.repeat(40) }, {}], [{ ...ready, base: 'main' }, {}], [{ ...ready, targets: [] }, {}],
    [ready, { url: 'https://github.com/o/r/pull/8' }], [ready, { url: undefined }], [ready, { readySha: undefined }], [ready, { head: 'e'.repeat(40) }]]) {
    writeFileSync(join(stateDir, 'ledger.json'), J(ready))
    policyApproval(stateDir, head, read, more)
    writeFileSync(join(stateDir, 'ledger.json'), J(ledger))
    assert.deepEqual([cli('policy-merge', {}).exit, cli('policy-merge', {}).error], [2, 'BINDING_CHANGED'], J([ledger, more]))
    assert.ok(approval(), 'kept')
  }
  assert.deepEqual(calls(), [], 'refused before asking GitHub anything')
  // The same number in another repository: only the judgment, which matched the PR to this checkout, can tell.
  writeFileSync(join(stateDir, 'ledger.json'), J(ready))
  policyApproval(stateDir, head, read, { url: 'https://github.com/x/y/pull/7' })
  assert.deepEqual([cli('policy-merge', {}).exit, cli('policy-merge', {}).error], [2, 'BINDING_CHANGED'])
  assert.deepEqual([merges(), read('merge-attempt.json')], [[], null])
}))

await test('policy-merge judges again: unreadable facts (exit 3) or a refusal (exit 2) delete nothing, no marker, no merge (P7b, P7b1c)', () => fixture(({ git, head, cli, approval, merges, read, stateDir, view, last }) => {
  for (const [answers, error, exit] of [
    [{ 'pr view 7 --json number': null }, 'POLICY_UNREADABLE', 3],
    [{ api: null }, 'POLICY_UNREADABLE', 3],
    [{ 'pr view 7 --json number': view({ headRefOid: 'f'.repeat(40) }) }, 'POLICY_UNREADABLE', 3], // a head not in this clone
    [{ 'pr checks': J([{ name: 'test', bucket: 'fail' }]) }, 'NOT_ELIGIBLE', 2],
    [{ 'pr view 7 --json number': view({ url: 'https://github.com/o/fork/pull/7' }) }, 'NOT_ELIGIBLE', 2],
    [{ 'pr view 7 --json number': view({ mergeStateStatus: 'BEHIND' }) }, 'NOT_ELIGIBLE', 2],
    [{ 'pr view 7 --json number': view({ baseRefName: 'main' }), [LAST]: last({ base: 'main' }) }, 'HEAD_MISMATCH', 2],
  ]) {
    policyApproval(stateDir, head, read)
    const r = cli('policy-merge', {}, answers)
    assert.deepEqual([r.exit, r.error, r.stdout], [exit, error, ''], J(answers))
    assert.equal(approval()?.by, 'policy', `${J(answers)}: kept`)
    assert.deepEqual([merges(), read('merge-attempt.json')], [[], null], J(answers))
  }
  git('update-ref', '-d', 'refs/remotes/origin/dev')
  assert.deepEqual([cli('policy-merge', {}).error, merges(), read('merge-attempt.json')], ['POLICY_UNREADABLE', [], null], 'an unfetched base')
}))

await test('F1: a base changed just before the merge refuses it; a merge read back on another base escalates loudly, no record (P7b1b hunt F1)', () => fixture(({ head, cli, approval, merges, records, read, stateDir, view, last }) => {
  policyApproval(stateDir, head, read)
  const retargeted = cli('policy-merge', {}, { [LAST]: last({ base: 'main' }) })
  assert.deepEqual([retargeted.exit, retargeted.error, merges(), read('merge-attempt.json'), approval()?.by], [2, 'BINDING_CHANGED', [], null, 'policy'])
  // Retargeted between the last look and the merge: GitHub merged into main. Nothing is recorded, verify cannot run,
  // and the reason names where the merge landed.
  const landed = cli('policy-merge', {}, readback(mergedAs(head, { baseRefName: 'main' })))
  assert.equal(JSON.parse(landed.stdout).status, 'escalate')
  assert.match(read('ledger.json').reason, /^the merge landed on main, not dev, the approved base: a person must act on main now/)
  assert.deepEqual([records(), read('merge.json')], [[], null])
}))

await test('F3: a new ready reading during the judgment refuses the merge (P7b1b hunt F3)', () => fixture(({ head, cli, merges, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  const newer = J({ ...read('ledger.json'), targets: [{ name: 'api', evidence: 'api.yml', health: 'https://example.test/api' }] })
  const r = cli('policy-merge', {}, {}, { FAKE_GH_WRITE: J({ on: 'pr checks', file: join(stateDir, 'ledger.json'), text: newer }) })
  assert.deepEqual([r.exit, r.error, merges(), read('merge-attempt.json')], [2, 'BINDING_CHANGED', [], null])
}))

await test('F3: an approval replaced during the judgment, even one valid for the reading, refuses the merge (P7b1b hunt F3)', () => fixture(({ head, cli, merges, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  const other = J({ pr: 7, head, base: 'dev', by: 'policy', url: 'https://github.com/x/y/pull/7', readySha: readySha(read('ledger.json')) })
  const r = cli('policy-merge', {}, {}, { FAKE_GH_WRITE: J({ on: 'pr checks', file: join(stateDir, 'approval.json'), text: other }) })
  assert.deepEqual([r.exit, r.error, merges(), read('merge-attempt.json')], [2, 'BINDING_CHANGED', [], null])
}))

await test('F4: a refusal keeps a person approval saved during the judgment (P7b1b hunt F4)', () => fixture(({ head, cli, approval, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  const person = { pr: 7, head, base: 'dev' }
  const r = cli('policy-merge', {}, { 'pr checks': J([{ name: 'test', bucket: 'fail' }]) },
    { FAKE_GH_WRITE: J({ on: 'pr checks', file: join(stateDir, 'approval.json'), text: J(person) }) })
  assert.deepEqual([r.exit, r.error], [2, 'NOT_ELIGIBLE'])
  assert.deepEqual(approval(), person)
}))

await test('policy-merge merges at most once; a person attempt refuses it (P7b)', () => fixture(({ head, cli, approval, merges, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  assert.equal(cli('policy-merge', {}).exit, 0)
  assert.equal(JSON.parse(cli('policy-merge', {}).stdout).status, 'merged')
  assert.equal(merges().length, 1, 'no second merge')
  writeFileSync(join(stateDir, 'merge-attempt.json'), J({ pr: 7, head, base: 'dev', at: new Date().toISOString() }))
  assert.deepEqual([cli('policy-merge', {}).exit, cli('policy-merge', {}).error], [2, 'MERGE_ALREADY_ATTEMPTED'])
  assert.equal(merges().length, 1)
  assert.ok(approval())
}))

await test('F6: a rerun after a confirmed merge returns it untouched, whatever GitHub answers now (P7b1b hunt F6)', () => fixture(({ head, cli, calls, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  assert.equal(cli('policy-merge', {}).exit, 0)
  const [ledger, merged, before] = [read('ledger.json'), read('merge.json'), calls().length]
  const again = cli('policy-merge', {}, readback(null))
  assert.equal(again.exit, 0, again.error)
  assert.deepEqual(JSON.parse(again.stdout), { status: 'merged', file: 'ledger.json', stateDir, recorded: false })
  assert.deepEqual([read('ledger.json'), read('merge.json'), calls().length], [ledger, merged, before])
}))

await test('a rerun whose merged ledger was never written rebuilds it from merge.json; a later ledger is never touched (P7b2 hunt F2)', () => fixture(({ head, cli, calls, read, stateDir, targets }) => {
  policyApproval(stateDir, head, read)
  const ready = read('ledger.json')
  assert.equal(cli('policy-merge', {}).exit, 0)
  const land = read('ledger.json')
  const before = calls().length
  for (const left of [ready, null]) { // the land ledger write after merge.json failed (exit 3)
    if (left === null) rmSync(join(stateDir, 'ledger.json'))
    else writeFileSync(join(stateDir, 'ledger.json'), J(left))
    const again = cli('policy-merge', {})
    assert.deepEqual(JSON.parse(again.stdout), { status: 'merged', file: 'ledger.json', stateDir, recorded: false })
    const ledger = read('ledger.json')
    assert.deepEqual([ledger.merge.by_this_attempt, ledger.warnings.length], [false, 1])
    const shape = l => ({ ...l, merge: { ...l.merge, by_this_attempt: null, detail: null }, warnings: [] })
    assert.deepEqual(shape(ledger), shape(land), 'the same land ledger as the merging run wrote, but for who merged')
    assert.deepEqual([ledger.merge.merge_sha, ledger.targets], [MERGE_SHA, targets])
  }
  // verify wrote its own ledger after the merge: a rerun returns merged and leaves it.
  const verified = J({ stage: 'verify', status: 'done', pr: 7, head, base: 'dev' })
  writeFileSync(join(stateDir, 'ledger.json'), verified)
  assert.equal(JSON.parse(cli('policy-merge', {}).stdout).status, 'merged')
  assert.equal(readFileSync(join(stateDir, 'ledger.json'), 'utf8'), verified)
  assert.equal(calls().length, before, 'no gh call')
}))

await test('F5: a merge whose first read-back failed is never recorded by a rerun, however many (P7b1b hunt F5)', () => fixture(({ head, cli, records, read, merges, stateDir }) => {
  policyApproval(stateDir, head, read)
  const first = cli('policy-merge', {}, readback(null))
  assert.deepEqual(JSON.parse(first.stdout), { status: 'escalate', file: 'ledger.json', stateDir, recorded: false })
  assert.match(read('ledger.json').reason, /^the pull request could not be read back; /)
  for (let run = 0; run < 2; run++) {
    assert.deepEqual(JSON.parse(cli('policy-merge', {}).stdout), { status: 'merged', file: 'ledger.json', stateDir, recorded: false }, `run ${run}`)
    assert.equal(read('ledger.json').merge.by_this_attempt, false)
    assert.ok(read('ledger.json').warnings.some(w => /^not recorded/.test(w)))
  }
  assert.deepEqual([records(), merges().length], [[], 1])
}))

await test('F7: a rerun reads back the bound PR by its url, never a bare number gh could resolve elsewhere (P7b1b hunt F7)', () => fixture(({ head, cli, calls, records, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  cli('policy-merge', {}, readback(null))
  const mirror = J({ state: 'MERGED', mergeCommit: { oid: 'd'.repeat(40) }, mergedAt: MERGED_AT, headRefOid: head, baseRefName: 'dev' })
  const r = cli('policy-merge', {}, { 'pr view 7 --json state': mirror, [READBACK]: null }, { GH_REPO: 'mirror/r' })
  assert.equal(JSON.parse(r.stdout).status, 'escalate')
  assert.deepEqual([records(), read('merge.json')], [[], null])
  const views = calls().filter(c => c.argv[0] === 'pr' && c.argv[1] === 'view' && c.marker)
  assert.ok(views.length >= 2 && views.every(c => c.argv[2] === PR_URL), J(views.map(c => c.argv[2])))
}))

await test('F8: a queued merge (read back OPEN) is never credited to the policy, even once a later merge lands (P7b1b hunt F8)', () => fixture(({ head, cli, records, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  const queued = cli('policy-merge', {}, readback(J({ state: 'OPEN', url: PR_URL, mergeCommit: null, headRefOid: head, baseRefName: 'dev' })))
  assert.equal(JSON.parse(queued.stdout).status, 'escalate')
  assert.match(read('ledger.json').reason, /^gh reported a merge, but the pull request is OPEN; /)
  const later = cli('policy-merge', {})
  assert.deepEqual(JSON.parse(later.stdout), { status: 'merged', file: 'ledger.json', stateDir, recorded: false })
  assert.deepEqual([read('ledger.json').merge.by_this_attempt, records()], [false, []])
}))

await test('a failed gh merge escalates with no record and is never retried (P7b)', () => fixture(({ head, cli, merges, records, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  const r = cli('policy-merge', {}, { 'pr merge': null, ...readback(J({ state: 'OPEN', url: PR_URL, mergeCommit: null, headRefOid: head, baseRefName: 'dev' })) })
  assert.deepEqual(JSON.parse(r.stdout), { status: 'escalate', file: 'ledger.json', stateDir, recorded: false })
  assert.match(read('ledger.json').reason, /^gh pr merge did not merge; the merge may or may not have happened: read the pull request before anything else$/)
  assert.deepEqual([read('merge.json'), records(), merges().length], [null, [], 1])
}))

// gh 2.89.0 exits 0 without merging when its own reading finds the PR merged (someone merged it after the judgment).
await test("gh finding the PR already merged is a merge, but not the policy's: no record (P7b, audit B)", () => fixture(({ head, cli, records, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  const r = cli('policy-merge', {}, { 'pr merge': { err: '! Pull request o/r#7 was already merged\n' } })
  assert.deepEqual(JSON.parse(r.stdout), { status: 'merged', file: 'ledger.json', stateDir, recorded: false })
  assert.deepEqual([read('ledger.json').merge.by_this_attempt, records()], [false, []])
}))

await test('gh failing while GitHub reports the PR merged at the head, in the same run: merged, unrecorded, said (P7b, audit C)', () => fixture(({ head, cli, records, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  const r = cli('policy-merge', {}, { 'pr merge': { err: 'timed out', status: 1 } })
  assert.deepEqual(JSON.parse(r.stdout), { status: 'merged', file: 'ledger.json', stateDir, recorded: false })
  assert.deepEqual([read('ledger.json').merge.by_this_attempt, records()], [false, []])
  assert.ok(read('ledger.json').warnings.some(w => /^not recorded/.test(w)))
}))

await test('a read-back that is not this merge escalates with no record: no merge commit, another head, another url (P7b)', () => fixture(({ repo, head, cli, records, read, stateDir }) => {
  const ready = read('ledger.json')
  for (const [json, why] of [
    [mergedAs(head, { mergeCommit: null }), 'GitHub gave no merge commit'],
    [mergedAs(head, { headRefOid: 'e'.repeat(40) }), 'the pull request merged at another head'],
    [mergedAs(head, { url: 'https://github.com/o/r/pull/8' }), 'gh read back another pull request'],
  ]) {
    rmSync(join(stateDir, 'merge-attempt.json'), { force: true })
    rmSync(autoMarker(repo, head), { force: true }) // the shared head marker too (S2a hunt r3 F3): each row is a first attempt
    writeFileSync(join(stateDir, 'ledger.json'), J(ready))
    policyApproval(stateDir, head, read)
    assert.equal(JSON.parse(cli('policy-merge', {}, readback(json)).stdout).status, 'escalate', why)
    assert.equal(read('ledger.json').reason.split('; ')[0], why)
    assert.deepEqual([records(), read('merge.json')], [[], null], why)
  }
}))

await test('a policy marker that is not well formed is a merge attempt the policy cannot read back (P7b)', () => fixture(({ head, cli, merges, stateDir }) => {
  for (const marker of [{ by: 'policy', pr: 7, head: [head], url: PR_URL }, { by: 'policy', pr: 8, head, url: PR_URL },
    { by: 'policy', pr: 7, head: head.slice(0, 12), url: PR_URL }, { by: 'policy', pr: 7, head, base: 'dev' }]) {
    writeFileSync(join(stateDir, 'merge-attempt.json'), J(marker))
    assert.deepEqual([cli('policy-merge', {}).exit, cli('policy-merge', {}).error], [2, 'MERGE_ALREADY_ATTEMPTED'], J(marker))
  }
  assert.deepEqual(merges(), [])
}))

await test('policy-merge merges with --merge when that is the method the policy judged (P7b)', () => fixture(({ head, cli, merges, records, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  assert.equal(cli('policy-merge', {}).exit, 0)
  assert.equal(merges()[0].argv[5], '--merge')
  assert.equal(records()[0].method, 'merge')
}, { method: 'merge' }))

await test('a record that cannot be appended after the merge is reported, never thrown (P7b)', () => fixture(({ repo, head, cli, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  // The record file cannot be appended (a directory in its place); the shared head marker beside it can be written.
  mkdirSync(join(repo, '.git', 'pandastack', 'policy-merges.jsonl'), { recursive: true })
  const r = cli('policy-merge', {})
  assert.equal(r.exit, 0, r.error)
  assert.deepEqual(JSON.parse(r.stdout), { status: 'merged', file: 'ledger.json', stateDir, recorded: false })
  assert.ok(read('ledger.json').warnings.some(w => /merge record/.test(w)), J(read('ledger.json').warnings))
  assert.equal(read('merge.json').mergeSha, MERGE_SHA)
}))

await test('policy-merge takes exactly repo and pr (P7b)', () => fixture(({ root, cli, merges }) => {
  for (const args of [{ head: 'a'.repeat(40) }, { policy: true }, { installationRoot: root }]) {
    assert.deepEqual([cli('policy-merge', args).exit, cli('policy-merge', args).error], [1, 'INVALID_ARGS'], J(args))
  }
  assert.deepEqual(merges(), [])
}))

await test('policy-merge merges, records and keeps its state in this checkout, whatever GIT_* it inherited (P7b, P7b1a hunt F1)', () => fixture(({ other, head, cli, records, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  const r = cli('policy-merge', {}, {}, { GIT_DIR: join(other, '.git'), GIT_COMMON_DIR: join(other, '.git') })
  assert.equal(r.exit, 0, r.error)
  assert.deepEqual([JSON.parse(r.stdout).status, records().length, read('merge.json').mergeSha], ['merged', 1, MERGE_SHA])
  assert.equal(existsSync(join(other, '.git', 'pandastack')), false, 'nothing written in the other checkout')
}))

await test('policy-merge reads the base tip again just before the marker: a base that moved is BINDING_CHANGED, nothing merged (S2a hunt r2 F1)', () => fixture(({ head, cli, approval, merges, read, stateDir, last }) => {
  policyApproval(stateDir, head, read)
  // The decision run again before the claim (S2a hunt r9 F1) sees dev at a newer commit.
  const moved = cli('policy-merge', {}, {}, { FAKE_GH_FLIP: J({ on: LAST, nth: 1, answers: { [LAST]: last({ oid: 'e'.repeat(40) }) } }) })
  assert.deepEqual([moved.exit, moved.error, merges(), read('merge-attempt.json')], [2, 'BINDING_CHANGED', [], null], J(moved))
  assert.ok(approval(), 'kept: the next policy-merge judges again on the new base')
  const unread = cli('policy-merge', {}, {}, { FAKE_GH_FLIP: J({ on: LAST, nth: 1, answers: { [LAST]: null } }) })
  assert.deepEqual([unread.exit, unread.error, merges(), read('merge-attempt.json')], [3, 'POLICY_UNREADABLE', [], null], J(unread))
}))

await test('S2a hunt r3 F3, r4 F7: policy-merge claims the merge claim of the head first; a claim another path holds refuses it, nothing merged', () => fixture(({ repo, head, cli, merges, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  mkdirSync(join(autoMarker(repo, head), '..'), { recursive: true })
  writeFileSync(autoMarker(repo, head), J({ url: PR_URL, pr: 7, head, base: 'dev', at: new Date().toISOString(), method: 'squash', by: 'auto-merge' }))
  const held = cli('policy-merge', {})
  assert.deepEqual([held.exit, held.error], [2, 'MERGE_ALREADY_ATTEMPTED'])
  assert.deepEqual([merges().length, existsSync(join(stateDir, 'merge-attempt.json'))], [0, false])
  rmSync(autoMarker(repo, head))
  assert.equal(cli('policy-merge', {}).exit, 0)
  assert.equal(merges().length, 1)
  const claimed = JSON.parse(readFileSync(autoMarker(repo, head), 'utf8'))
  assert.deepEqual([claimed.url, claimed.pr, claimed.head, claimed.base, claimed.by], [PR_URL, 7, head, 'dev', 'policy-merge'], 'auto-merge now leaves this head to it')
}))

await test('S2a hunt r3 F3: a shared head marker that cannot be written refuses before any merge (IO_ERROR, exit 3)', () => fixture(({ repo, head, cli, merges, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  writeFileSync(join(repo, '.git', 'pandastack'), 'not a directory\n')
  const r = cli('policy-merge', {})
  assert.deepEqual([r.exit, r.error, merges().length, existsSync(join(stateDir, 'merge-attempt.json'))], [3, 'IO_ERROR', 0, false])
}))

await test('S2a hunt r4 F1, r5 F3: the PR and its base tip are one read, last before the claim: a retarget or a base push during the checks read is BINDING_CHANGED', () => fixture(({ head, cli, approval, merges, read, stateDir, calls, last }) => {
  // From the moment the second checks read (the one after judging) was answered, GitHub reports the PR on main, or dev
  // at a newer commit (a push that may carry another policy).
  for (const [now, why] of [[last({ base: 'main' }), 'retargeted'], [last({ oid: 'e'.repeat(40) }), 'the base moved']]) {
    policyApproval(stateDir, head, read)
    const r = cli('policy-merge', {}, {}, { FAKE_GH_FLIP: J({ on: 'pr checks', nth: 2, answers: { [LAST]: now } }) })
    assert.deepEqual([r.exit, r.error, merges(), read('merge-attempt.json'), approval()?.by], [2, 'BINDING_CHANGED', [], null, 'policy'], `${why}: ${J(r)}`)
  }
  const order = calls().map(c => c.argv.join(' ')).map(l => l.startsWith('pr checks') ? 'checks' : l.startsWith(LAST) ? 'look' : null).filter(Boolean)
  assert.deepEqual(order.slice(-2), ['checks', 'look'], 'the checks, then the PR with its base tip, last')
}))

await test('S2a hunt r5 F10: a new ready run or approval during the last reads refuses: the approval and ready reading are read again after them', () => fixture(({ head, cli, merges, read, stateDir }) => {
  const newer = J({ ...read('ledger.json'), targets: [] })
  for (const [file, text, why] of [
    [join(stateDir, 'ledger.json'), newer, 'a new ready reading'],
    [join(stateDir, 'approval.json'), J({ pr: 7, head, base: 'dev' }), 'a person approval in its place'],
    [join(stateDir, 'approval.json'), J({ pr: 7, head: 'e'.repeat(40), base: 'dev', by: 'policy', url: PR_URL, readySha: 'x' }), 'another approval'],
  ]) {
    const ready = read('ledger.json')
    policyApproval(stateDir, head, read)
    const r = cli('policy-merge', {}, {}, { FAKE_GH_WRITE: J({ on: 'pr checks', nth: 2, file, text }) })
    assert.deepEqual([r.exit, merges(), read('merge-attempt.json')], [2, [], null], `${why}: ${J(r)}`)
    writeFileSync(join(stateDir, 'ledger.json'), J(ready))
  }
}))

await test('S2a hunt r4 F9: a required check that changed after the policy judged is BINDING_CHANGED, nothing merged; another check changing is not', () => fixture(({ head, cli, merges, read, stateDir }) => {
  const checksBecome = rows => ({ FAKE_GH_FLIP: J({ on: 'pr checks', nth: 1, answers: { 'pr checks': rows } }) })
  for (const [rows, why] of [
    [J([{ name: 'test', bucket: 'pending' }]), 'the required check is pending now'],
    [J([{ name: 'test', bucket: 'fail' }]), 'the required check failed now'],
    [J([{ name: 'test', bucket: 'pass' }, { name: 'test', bucket: 'fail' }]), 'a second run of the required check failed'],
    [J([]), 'the required check is gone'],
  ]) {
    policyApproval(stateDir, head, read)
    const r = cli('policy-merge', {}, {}, checksBecome(rows))
    assert.deepEqual([r.exit, r.error, merges(), read('merge-attempt.json')], [2, 'BINDING_CHANGED', [], null], `${why}: ${J(r)}`)
  }
  policyApproval(stateDir, head, read)
  const unread = cli('policy-merge', {}, {}, checksBecome(null))
  assert.deepEqual([unread.exit, unread.error, merges()], [3, 'POLICY_UNREADABLE', []], J(unread))
  policyApproval(stateDir, head, read)
  const other = cli('policy-merge', {}, {}, checksBecome(J([{ name: 'test', bucket: 'pass' }, { name: 'lint', bucket: 'pending' }])))
  assert.deepEqual([other.exit, merges().length], [0, 1], `a check the policy does not require: ${other.error}`)
}))

await test('S2a hunt r8 F1, r9 F1: a merge queue, a draft, a blocked state or a newly required check after the judgment is BINDING_CHANGED, never a merge', () => fixture(({ head, cli, approval, merges, read, stateDir, view }) => {
  // Each answer holds from the end of the first decision on: the decision run again before the claim sees it.
  for (const [answers, why] of [[{ 'api --hostname github.com graphql': J({ data: { repository: { pullRequest: { isMergeQueueEnabled: true } } } }) }, 'a queue'],
    [{ 'pr view 7 --json number': view({ isDraft: true }) }, 'a draft'], [{ 'pr view 7 --json number': view({ mergeStateStatus: 'BLOCKED' }) }, 'blocked']]) {
    policyApproval(stateDir, head, read)
    const r = cli('policy-merge', {}, {}, { FAKE_GH_FLIP: J({ on: LAST, nth: 1, answers }) })
    assert.deepEqual([r.exit, r.error, merges(), read('merge-attempt.json'), approval()?.by], [2, 'BINDING_CHANGED', [], null, 'policy'], `${why}: ${J(r)}`)
  }
  // Branch protection read again after the judgment requires another check: the verdict rested on the old list.
  policyApproval(stateDir, head, read)
  const r = cli('policy-merge', {}, {}, { FAKE_GH_FLIP: J({ on: 'pr checks', nth: 1, answers: { api: J({ contexts: ['test', 'lint'], checks: [] }) } }) })
  assert.deepEqual([r.exit, r.error, merges()], [2, 'BINDING_CHANGED', []], J(r))
}))

await test('S2a hunt r9 F1: the default branch becomes the base after the judgment: the decision, run again, refuses BINDING_CHANGED, never a merge', () => fixture(({ head, cli, approval, merges, read, stateDir }) => {
  policyApproval(stateDir, head, read)
  const r = cli('policy-merge', {}, {}, { FAKE_GH_FLIP: J({ on: LAST, nth: 1, answers: { 'repo view': J({ defaultBranchRef: { name: 'dev' } }) } }) })
  assert.deepEqual([r.exit, r.error, merges(), read('merge-attempt.json'), approval()?.by], [2, 'BINDING_CHANGED', [], null, 'policy'], J(r))
}))

await test('S2a hunt r9 F1: a base that moved and was fetched between the two runs is BINDING_CHANGED: the merge acts only on the first run\'s base tip', () => fixture(({ repo, git, head, base, cli, merges, read, stateDir, last }) => {
  policyApproval(stateDir, head, read)
  const newer = git('commit-tree', `${base}^{tree}`, '-p', base, '-m', 'dev moves on')
  // After the first decision's final read: GitHub reports dev at newer, and origin/dev is fetched to it.
  const r = cli('policy-merge', {}, {}, { FAKE_GH_FLIP: J({ on: LAST, nth: 1, answers: { [LAST]: last({ oid: newer }) } }),
    FAKE_GH_WRITE: J({ on: LAST, nth: 1, file: join(repo, '.git', 'refs', 'remotes', 'origin', 'dev'), text: `${newer}\n` }) })
  assert.deepEqual([r.exit, r.error, merges(), read('merge-attempt.json')], [2, 'BINDING_CHANGED', [], null], J(r))
}))
