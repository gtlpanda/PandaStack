// release-native-policy.test.mjs - the Codex release CLI's merge-policy approval (skills/release-pr/release-native.mjs,
// merge-policy P7a, P7b): `approve` with policy:true records { pr, head, base, by: 'policy', url, readySha } only when the merge policy finds
// the PR eligible at that exact head and base. It replaces any approval held when it starts (one from an earlier reading;
// P7b2 hunt F1) but keeps a person's approval saved while it judges; a person's approval is unchanged by a refusal;
// `land` merges only a person's approval (a policy approval is merged by `policy-merge`).
// Run by scripts/test-workflow.mjs. Every fixture is a real temp repo with a fake gh on PATH (release-native-fixture.mjs).
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { fixture, J, LAST, PR_URL, readySha } from './release-native-fixture.mjs'

// A policy approval, bound to the PR's url and the ready reading (P7b1c rule 1).
const policyBound = (head, read) => ({ pr: 7, head, base: 'dev', by: 'policy', url: PR_URL, readySha: readySha(read('ledger.json')) })

await test('approve with policy:true records a policy approval only when the PR is eligible at that head (P7a)', () => fixture(({ head, cli, approval, read }) => {
  const ok = cli('approve', { head, base: 'dev', policy: true })
  assert.equal(ok.exit, 0, ok.error)
  assert.deepEqual(JSON.parse(ok.stdout), { approved: true, head, by: 'policy' })
  assert.deepEqual(approval(), policyBound(head, read))
}))

await test('approve with policy:true saves nothing when the policy refuses or cannot read its facts (P7a, P7b)', () => fixture(({ head, cli, approval, view }) => {
  for (const [answers, error, exit] of [
    [{ 'pr checks': J([{ name: 'test', bucket: 'pending' }]) }, 'NOT_ELIGIBLE', 2],
    [{ 'pr view 7 --json number': view({ isDraft: true }) }, 'NOT_ELIGIBLE', 2],
    // gh answered for another repository (GH_REPO, gh's default repo): never this checkout's PR. A PR gh did not name
    // has no host to read its facts on (S2a hunt r2 F2).
    [{ 'pr view 7 --json number': view({ url: 'https://github.com/o/fork/pull/7' }) }, 'NOT_ELIGIBLE', 2],
    [{ 'pr view 7 --json number': view({ url: undefined }) }, 'POLICY_UNREADABLE', 3],
    [{ 'repo view': J({ defaultBranchRef: { name: 'dev' } }) }, 'NOT_ELIGIBLE', 2], // dev is now the production branch
    [{ 'pr view 7 --json number': null }, 'POLICY_UNREADABLE', 3],
    [{ api: null }, 'POLICY_UNREADABLE', 3],
  ]) {
    const r = cli('approve', { head, base: 'dev', policy: true }, answers)
    assert.deepEqual([r.exit, r.error, r.stdout], [exit, error, ''], J(answers))
    assert.equal(approval(), null, J(answers))
  }
}))

await test('a policy approval is for the head and base GitHub reports now, as well as the last reading (P7a)', () => fixture(({ head, base, cli, approval, last }) => {
  // GitHub now reports another head (the base commit, so it is in the clone), or another base.
  const moved = { 'pr view 7 --json number': J({ number: 7, url: PR_URL, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: base, baseRefName: 'dev', baseRefOid: base }), [LAST]: last({ head: base }) }
  assert.deepEqual([cli('approve', { head, base: 'dev', policy: true }, moved).error, approval()], ['HEAD_MISMATCH', null])
  const rebased = { 'pr view 7 --json number': J({ number: 7, url: PR_URL, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'main', baseRefOid: base }), [LAST]: last({ base: 'main' }) }
  assert.deepEqual([cli('approve', { head, base: 'dev', policy: true }, rebased).error, approval()], ['HEAD_MISMATCH', null])
  // The ledger's own checks come first, exactly as for a person.
  assert.equal(cli('approve', { head: 'e'.repeat(40), base: 'dev', policy: true }).error, 'HEAD_MISMATCH')
  assert.equal(cli('approve', { head, base: 'main', policy: true }).error, 'HEAD_MISMATCH')
}))

await test('policy must be true and needs the full 40-hex head; a person approval is unchanged (P7a)', () => fixture(({ head, cli, approval, read }) => {
  for (const args of [{ head, base: 'dev', policy: false }, { head, base: 'dev', policy: 'yes' }, { head, base: 'dev', policy: 1 }, { head: head.slice(0, 12), base: 'dev', policy: true }]) {
    assert.deepEqual([cli('approve', args).exit, cli('approve', args).error], [1, 'INVALID_ARGS'], J(args))
  }
  assert.equal(approval(), null)
  const person = cli('approve', { head, base: 'dev' }, { 'pr view 7 --json number': null })
  assert.equal(person.exit, 0, 'a person approval never asks the policy (gh would fail here)')
  assert.deepEqual(approval(), { pr: 7, head, base: 'dev' })
}))

await test('land refuses a policy approval before any leaf: policy-merge merges it (P7a, P7b)', () => fixture(({ root, head, cli, approval, read }) => {
  assert.equal(cli('approve', { head, base: 'dev', policy: true }).exit, 0)
  const host = { installationRoot: root, codexBin: join(root, 'no-codex'), env: {}, timeoutMs: 60000 }
  const r = cli('land', host)
  assert.deepEqual([r.exit, r.error], [2, 'USE_POLICY_MERGE'])
  assert.deepEqual(approval(), policyBound(head, read), 'the approval is kept')
  assert.equal(existsSync(join(root, 'repo', '.git', 'harness-release', '7', 'merge-attempt.json')), false, 'no merge was attempted')
}))

await test('a person approval held before a policy approve is judged over and replaced when eligible (reverses P7a hunt F1; P7b2 hunt F1)', () => fixture(({ root, head, cli, approval, read, calls }) => {
  assert.equal(cli('approve', { head, base: 'dev' }).exit, 0)
  const before = calls().length
  const r = cli('approve', { head, base: 'dev', policy: true })
  assert.deepEqual(JSON.parse(r.stdout), { approved: true, head, by: 'policy' })
  assert.ok(calls().length > before, 'the policy judged')
  assert.deepEqual(approval(), policyBound(head, read))
  // land then refuses the policy's approval before any leaf: policy-merge merges it.
  const host = { installationRoot: root, codexBin: join(root, 'no-codex'), env: {}, timeoutMs: 60000 }
  assert.deepEqual([cli('land', host).exit, cli('land', host).error], [2, 'USE_POLICY_MERGE'])
  // A person's approval replaces the policy's.
  assert.equal(cli('approve', { head, base: 'dev' }).exit, 0)
  assert.deepEqual(approval(), { pr: 7, head, base: 'dev' })
}))

await test('a policy approve replaces an earlier policy approval and a person approve replaces a policy one (P7b)', () => fixture(({ head, cli, approval, read, calls }) => {
  assert.equal(cli('approve', { head, base: 'dev', policy: true }).exit, 0)
  const before = calls().length
  assert.deepEqual(JSON.parse(cli('approve', { head, base: 'dev', policy: true }).stdout), { approved: true, head, by: 'policy' })
  assert.ok(calls().length > before, 'an earlier policy approval is judged again, never kept')
  assert.deepEqual(approval(), policyBound(head, read))
  assert.equal(cli('approve', { head, base: 'dev' }).exit, 0)
  assert.deepEqual(approval(), { pr: 7, head, base: 'dev' })
}))

await test('a policy approve replaces an approval file that holds no approval (P7b1a hunt F2)', () => fixture(({ head, cli, approval, read, stateDir }) => {
  for (const text of ['', '{', '[]', 'null', '"x"']) {
    writeFileSync(join(stateDir, 'approval.json'), text)
    const r = cli('approve', { head, base: 'dev', policy: true })
    assert.deepEqual([r.exit, r.error], [0, null], J(text))
    assert.deepEqual(approval(), policyBound(head, read), J(text))
  }
}))

await test('a policy approve reads this checkout, whatever GIT_* it inherited (P7b1a hunt F1)', () => fixture(({ other, head, cli, approval, read }) => {
  for (const env of [{ GIT_DIR: join(other, '.git') }, { GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other }, { GIT_COMMON_DIR: join(other, '.git') }]) {
    const r = cli('approve', { head, base: 'dev', policy: true }, {}, env)
    assert.deepEqual([r.exit, r.error], [0, null], J(env))
    assert.deepEqual(approval(), policyBound(head, read), J(env))
  }
}))

await test('a person approve made while the policy is judged is kept, never overwritten (P7b1a hunt F3)', () => fixture(({ head, cli, approval, read, stateDir }) => {
  const person = { pr: 7, head, base: 'dev' }
  const during = { FAKE_GH_WRITE: J({ on: 'pr checks', file: join(stateDir, 'approval.json'), text: J(person) }) }
  const r = cli('approve', { head, base: 'dev', policy: true }, {}, during)
  assert.equal(r.exit, 0, r.error)
  assert.deepEqual(JSON.parse(r.stdout), { approved: true, head, by: 'person', kept: true })
  assert.deepEqual(approval(), person)
}))

await test('an approval left from an earlier reading never carries over: replaced when eligible, gone when not, so land never finds it (P7b2 hunt F1)', () => fixture(({ root, head, base, cli, approval, read, calls, stateDir }) => {
  // Claude's session writes { pr, head, base } itself, and an old one, left by an escalated or blocked land, survives a
  // new reading there.
  const host = { installationRoot: root, codexBin: join(root, 'no-codex'), env: {}, timeoutMs: 60000 }
  const moved = { 'pr view 7 --json number': J({ number: 7, url: PR_URL, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: base, baseRefName: 'dev', baseRefOid: base }), 'pr view 7 --json headRefOid': J({ headRefOid: base }) }
  for (const held of [{ pr: 7, head, base: 'dev' }, { pr: 7, head, base: 'dev', readySha: 'e'.repeat(64) }]) {
    writeFileSync(join(stateDir, 'approval.json'), J(held))
    const before = calls().length
    const r = cli('approve', { head, base: 'dev', policy: true })
    assert.deepEqual(JSON.parse(r.stdout), { approved: true, head, by: 'policy' }, J(held))
    assert.ok(calls().length > before, 'the policy judged')
    assert.deepEqual(approval(), policyBound(head, read), J(held))
    // Refused: the old approval is gone, so step 4 asks the person, and land refuses before any leaf.
    for (const [answers, error, exit] of [[{ 'pr checks': J([{ name: 'test', bucket: 'fail' }]) }, 'NOT_ELIGIBLE', 2],
      [{ 'pr view 7 --json number': null }, 'POLICY_UNREADABLE', 3], [moved, 'HEAD_MISMATCH', 2]]) {
      writeFileSync(join(stateDir, 'approval.json'), J(held))
      const no = cli('approve', { head, base: 'dev', policy: true }, answers)
      assert.deepEqual([no.exit, no.error, approval()], [exit, error, null], J([held, error]))
      assert.deepEqual([cli('land', host).exit, cli('land', host).error], [2, 'NO_APPROVAL'], J([held, error]))
    }
  }
}))
