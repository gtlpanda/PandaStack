// save-without-checkout.test.mjs - findings.mjs save --repo <tree> once the hunt's checkout is gone: the quotes are checked against the
// same commit in the repository the intake names, never marked missing because of the folder.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'

const FINDINGS = fileURLToPath(new URL('../../../core/skills/findings/findings.mjs', import.meta.url))
const finding = (id, head, quote) => ({ finding_id: id, head, test_results: [], file_path: 'a.js', line_range: [1, 1], bug_category: 'logic', severity: 'LOW', confidence: 80, title: id, description: 'd',
  failure_scenario: { trigger: 't', path: 'p', observable: 'o' }, expected_behavior: 'e', actual_behavior: 'a', evidence: [{ file: 'a.js', line: 1, quote }],
  verification_status: 'confirmed', fix_status: 'none', history: [] })

// One hunted commit. The branch has moved on since, so only the commit itself still holds the quote.
function fixture(work) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'save-without-checkout-')), repo = join(root, 'repo'), tree = join(root, 'tree')
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid', ...args], { encoding: 'utf8' }).trim()
  try {
    mkdirSync(repo); git('init', '-qb', 'main')
    writeFileSync(join(repo, 'a.js'), 'const total = 1\n'); git('add', '.'); git('commit', '-qm', 'hunted')
    const head = git('rev-parse', 'HEAD')
    git('worktree', 'add', '-q', '--detach', tree, head)
    writeFileSync(join(repo, 'a.js'), 'moved on\n'); git('commit', '-qam', 'later')
    const file = name => join(root, name), write = (name, value) => writeFileSync(file(name), JSON.stringify(value))
    write('intake.json', { version: 1, key: 'topic', repo, tree, target: { label: 'topic', head, mergeBase: head } })
    write('result.json', { status: 'done', findings: [finding('F1', head, 'const total = 1'), finding('F2', head, 'never written')] })
    const save = (intake = 'intake.json') => {
      const run = spawnSync(process.execPath, [FINDINGS, 'save', file('ledger.json'), file(intake), file('result.json'), '--repo', tree], { encoding: 'utf8' })
      assert.equal(run.status, 0, run.stderr)
      return { out: run.stdout, missing: JSON.parse(readFileSync(file('ledger.json'), 'utf8')).findings.map(f => f.evidence_missing) }
    }
    return work({ git, head, tree, write, save })
  } finally { rmSync(root, { recursive: true, force: true }) }
}
const CHECKED = [[], ['a.js:1']]

await test('with its checkout there, a save reads it and says nothing about it', () => fixture(({ save }) => {
  const { out, missing } = save()
  assert.deepEqual(missing, CHECKED)
  assert.doesNotMatch(out, /note:/)
}))

await test('without it, a save reads the same commit in the repository of the intake, and says so', () => fixture(({ git, tree, save }) => {
  git('worktree', 'remove', tree)
  for (const time of ['first', 'second']) {
    const { out, missing } = save()
    assert.deepEqual(missing, CHECKED, time)
    assert.match(out, /^note: .*\/tree is gone; the quotes were checked against the same commit in .*\/repo$/m, time)
    assert.match(out.trimEnd().split('\n').at(-1), /^FINDINGS: SAVED 2 /, 'the last line stays the one callers read')
  }
}))

await test('with the commit nowhere, every quote counts as missing, and a save says why', () => fixture(({ git, head, tree, write, save }) => {
  git('worktree', 'remove', tree)
  for (const [name, repo] of [['another path', '/nowhere'], ['no path', undefined], ['not a path', 7]]) {
    write('other.json', { version: 1, key: 'topic', repo, tree, target: { label: 'topic', head, mergeBase: head } })
    const { out, missing } = save('other.json')
    assert.deepEqual(missing, [['a.js:1'], ['a.js:1']], name)
    assert.match(out, /^note: .*\/tree is gone, and no repository of this hunt has commit [a-f0-9]{40}: no quote could be checked$/m, name)
  }
}))
