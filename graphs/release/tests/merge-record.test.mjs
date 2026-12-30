// merge-record.test.mjs - the shared merge record (skills/release-pr/merge-record.mjs): one synced JSON line per merge
// in <git-common-dir>/pandastack/policy-merges.jsonl. A record that cannot be written is false, never a throw: the
// merge already happened. Run by scripts/test-workflow.mjs.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { test } from '../../../scripts/workflow-harness.mjs'
import { gitEnv } from '../../hunt/skills/bughunt/git-env.mjs'
import { appendRecord, mergeBody, MERGED_BY, RECORD_FILE } from '../skills/release-pr/merge-record.mjs'

function repoFixture(work) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'merge-record-')))
  try {
    const repo = join(root, 'repo')
    mkdirSync(repo)
    assert.equal(spawnSync('git', ['init', '-q', repo], { env: gitEnv() }).status, 0)
    work({ root, repo, file: join(repo, '.git', 'pandastack', RECORD_FILE) })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('appendRecord appends one JSON line per merge, in a 0700 directory and a 0600 file', () => repoFixture(({ repo, file }) => {
  assert.equal(appendRecord(repo, { v: 1, pr: 7 }), true)
  assert.equal(appendRecord(join(repo), { v: 1, pr: 8, note: 'line\nbreak' }), true)
  assert.deepEqual(readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)), [{ v: 1, pr: 7 }, { v: 1, pr: 8, note: 'line\nbreak' }])
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(join(repo, '.git', 'pandastack')).mode & 0o777, 0o700)
}))

await test('a record that cannot be written is false, never a throw', () => repoFixture(({ root, repo }) => {
  writeFileSync(join(repo, '.git', 'pandastack'), 'a file where the directory goes')
  assert.equal(appendRecord(repo, { v: 1 }), false, 'pandastack is a file')
  assert.equal(appendRecord(join(root, 'not-a-repo'), { v: 1 }), false, 'not a repository')
  const cyclic = {}; cyclic.self = cyclic
  rmSync(join(repo, '.git', 'pandastack'))
  assert.equal(appendRecord(repo, cyclic), false, 'a line that is not JSON')
}))

await test('mergeBody: the one merge message both mergers send, naming who merged and the judged head', () => {
  const H = 'a'.repeat(40)
  assert.equal(mergeBody(H, MERGED_BY.policy), `Merged by the PandaStack merge policy at ${H}.\n\nPandaStack-Merged-By: policy/v1\nPandaStack-Policy-Head: ${H}\n`, 'policy-merge\'s body, as before')
  assert.match(mergeBody(H, MERGED_BY.automerge), /\nPandaStack-Merged-By: automerge\/v1\nPandaStack-Policy-Head: a{40}\n$/)
  for (const by of ['policy/v2', '', undefined, 'automerge/v1\nPandaStack-Merged-By: x']) assert.throws(() => mergeBody(H, by), /unknown merger/, String(by))
})
