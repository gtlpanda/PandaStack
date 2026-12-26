// review-status carries a finished hunt across a merge of the base into the PR branch (what `gh pr update-branch`
// and the auto-merge sweep make) only when that merge has exactly two parents, the second already on the PR base,
// and applies exactly the PR's changes to the base: the raw tree entries (path, old and new mode and object id) from
// the merge-base to the first parent equal those from the second parent to the merge, and are not empty. So the base
// touched none of the PR's paths, and no text, whitespace, diff setting or submodule pointer can differ. Anything else,
// any git error, no base, or a base policy that is unreadable (also when its blob is only promised: status reads never
// fetch), invalid or sets carryOver false: the merge is not exempt.
// Runs on workflow-harness's test, so the serial runner (PANDASTACK_TEST_JOBS=1) counts a failure here (am-carry F5).
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { gitEnv } from '../skills/bughunt/git-env.mjs'
import { mergesFromBase, reviewStatus } from '../skills/bughunt/review-status.mjs'

const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const LINES = n => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
const POLICY = '.pandastack/merge-policy.json'

// main: a.js (30 lines). feat: a.js line 1 changed and b.js added, hunted at H (pass) from that merge-base.
function fixture(work, { main = {}, feat = { 'b.js': 'b\n' }, dir = '' } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'carry-')))
  const repo = dir ? join(root, dir) : root
  if (dir) mkdirSync(repo)
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  const commit = (files, message = 'change') => {
    for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), t) }
    git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '-q', '-b', 'main')
    const base = commit({ 'a.js': LINES(30), ...main })
    git('switch', '-qc', 'feat')
    const head = commit({ 'a.js': `changed\n${LINES(30).split('\n').slice(1).join('\n')}`, ...feat })
    const dir = join(repo, '.git', 'bughunt', 'k')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ledger.json'), JSON.stringify({ version: 1, key: 'k', target: { kind: 'branch', pr: null, head, mergeBase: base }, findings: [], coverage: [],
      routing: null, status: 'done', reason: null, runs: [{ at: '2026-12-25T00:00:00Z', mode: 'discover', head, status: 'done' }] }))
    // onMain(files): a commit on main; update(): main merged into feat, as gh pr update-branch does. Both return the new sha.
    const onMain = files => { git('switch', '-q', 'main'); const sha = commit(files, 'base moves'); git('switch', '-q', 'feat'); return sha }
    const update = (from = 'main') => { git('merge', '-q', '--no-edit', from); return git('rev-parse', 'HEAD') }
    const status = (sha, base = 'main') => reviewStatus(repo, sha, { base })
    work({ repo, git, commit, head, base, onMain, update, status })
  } finally { rmSync(root, { recursive: true, force: true }) }
}
const carried = s => [s.hunted, s.disposition ?? null]

await test('a merge of the base that leaves the PR diff unchanged is exempt: the hunt at H covers the updated head', () => fixture(({ head, onMain, update, status }) => {
  onMain({ 'c.js': 'c\n' })
  const updated = update()
  const s = status(updated)
  assert.deepEqual(carried(s), [true, 'pass'], JSON.stringify(s))
  assert.equal(s.head, head)
  assert.deepEqual(s.exempt.map(e => e.commit), [updated])
  assert.match(s.exempt[0].because, /applies exactly the PR's changes \(2 path\(s\)\), which the base did not touch/)
}))

await test('a base change anywhere in a PR file means no carry, however far from the PR\'s lines (the cost of comparing objects)', () => {
  for (const line of ['line 25', 'line 3']) {
    fixture(({ onMain, update, status }) => {
      onMain({ 'a.js': LINES(30).replace(line, 'base edit') })
      assert.equal(status(update()).hunted, false, `the base edited ${line} of a.js, a PR file: the merged a.js is a new object`)
    })
  }
})

await test('a merge that silently resolves the base\'s change to a PR file away is not exempt', () => fixture(({ repo, git, head, onMain, status }) => {
  onMain({ 'a.js': LINES(30).replace('line 25', 'base 25') })
  git('merge', '-q', '--no-commit', 'main'); git('checkout', head, '--', 'a.js'); git('commit', '-qm', 'merge main, keeping the PR\'s a.js whole')
  const merge = git('rev-parse', 'HEAD')
  assert.equal(git('rev-parse', `${merge}:a.js`), git('rev-parse', `${head}:a.js`), 'the merge holds H\'s a.js, so its new side matches')
  assert.equal(status(merge).hunted, false, 'the base\'s edit to a.js was dropped: the old sides differ')
}))

await test('a merge that brings in anything but the base, or changes the PR\'s lines, is not exempt', () => {
  fixture(({ git, commit, update, status }) => {
    git('switch', '-qc', 'side', 'main'); commit({ 'side.js': 's\n' }); git('switch', '-q', 'feat')
    assert.equal(status(update('side')).hunted, false, 'side is not the base: the PR diff gained side.js')
  })
  fixture(({ repo, git, onMain, status }) => {
    onMain({ 'c.js': 'c\n' })
    git('merge', '-q', '--no-commit', 'main'); writeFileSync(join(repo, 'b.js'), 'evil\n'); git('add', '-A')
    git('commit', '-qm', 'merge main, and change b.js in the merge')
    assert.equal(status(git('rev-parse', 'HEAD')).hunted, false, 'an evil merge changes the PR diff')
  })
  fixture(({ git, onMain, status }) => {
    onMain({ 'c.js': 'c\n' })
    git('merge', '-q', '--no-commit', 'main'); git('update-index', '--chmod=+x', 'b.js')
    git('commit', '-qm', 'merge main, and make b.js executable in the merge')
    assert.equal(status(git('rev-parse', 'HEAD')).hunted, false, 'a mode change is part of the patch')
  })
})

await test('the walk after H follows first parents and must end exactly at H', () => fixture(({ git, onMain, status }) => {
  onMain({ 'c.js': 'c\n' })
  // main's side merges the PR: its first parent is main, so the PR diff of its first parent is empty.
  git('switch', '-qc', 'flip', 'main'); git('merge', '-q', '--no-edit', 'feat')
  const flipped = git('rev-parse', 'HEAD')
  assert.equal(status(flipped).hunted, false, 'a merge whose first parent is the base side')
}))

await test('docs, then merges of the base, compose; code after them does not', () => fixture(({ commit, onMain, update, status }) => {
  commit({ 'docs/notes.md': 'n\n' })
  onMain({ 'c.js': 'c\n' }); update()
  onMain({ 'd.js': 'd\n' })
  const twice = update()
  const s = status(twice)
  assert.deepEqual(carried(s), [true, 'pass'], JSON.stringify(s))
  assert.deepEqual(s.exempt.map(e => e.because.replace(/:.*/, '')), ['docs only', 'merge of the base', 'merge of the base'])
  const code = commit({ 'e.js': 'e\n' })
  assert.equal(status(code).hunted, false)
}))

await test('a merge whose second parent is not on the PR base is not exempt, even with the PR diff unchanged (am-carry F4)', () => {
  fixture(({ git, update, status }) => {
    git('switch', '-qc', 'maint', 'main'); git('commit', '-q', '--allow-empty', '-m', 'empty'); git('switch', '-q', 'feat')
    assert.equal(status(update('maint')).hunted, false, 'a diverged branch with only an empty commit')
  })
  fixture(({ git, base, onMain, status }) => {
    onMain({ 'c.js': 'c\n' })
    git('switch', '-qc', 'o1', base); git('commit', '-q', '--allow-empty', '-m', 'empty'); git('switch', '-q', 'feat')
    git('merge', '-q', '--no-edit', 'main', 'o1')
    const octopus = git('rev-parse', 'HEAD')
    assert.equal(git('rev-list', '--parents', '-n', '1', octopus).split(' ').length, 4, 'three parents: the PR, main, o1')
    assert.equal(status(octopus).hunted, false, 'an octopus merge, even with the base as its second parent')
  })
  fixture(({ base, onMain, update, status }) => {
    onMain({ 'c.js': 'c\n' })
    assert.equal(status(update(), base).hunted, false, 'a stale base: the merge brought in commits the given base does not hold')
  })
})

await test('a merge that changes any byte or mode of a PR file is not exempt (am-carry F1, r2 F1)', () => {
  const write = (file, text) => ({ repo, git }) => { writeFileSync(join(repo, file), text); git('add', '-A') }
  const rows = [['a space inside a string', { 'b.js': 'const s = "a  b"\n' }, write('b.js', 'const s = "a b"\n')],
    ['indentation', { 'b.js': 'if (x)\n  y()\n' }, write('b.js', 'if (x)\n    y()\n')],
    ['an added blank line', { 'b.js': 'x\ny\n' }, write('b.js', 'x\n\ny\n')],
    ['CRLF only', { 'b.js': 'x\ny\n' }, write('b.js', 'x\r\ny\r\n')],
    ['the final newline removed', { 'b.js': 'x\n' }, write('b.js', 'x')],
    // r2 F1: trailing spaces on the last line of the PR's last file, which a trimmed diff text lost.
    ['trailing spaces only, last line of the last file', { 'b.js': 'b\n', 'zz.dat': 'abc   \n' }, write('zz.dat', 'abc\n')],
    ['mode only', { 'b.js': 'b\n' }, ({ git }) => git('update-index', '--chmod=+x', 'b.js')]]
  const carriedAnyway = []
  for (const [why, feat, change] of rows) {
    fixture(({ repo, git, onMain, status }) => {
      onMain({ 'c.js': 'c\n' })
      git('merge', '-q', '--no-commit', 'main'); change({ repo, git }); git('commit', '-qm', `merge main, and ${why}`)
      if (status(git('rev-parse', 'HEAD')).hunted !== false) carriedAnyway.push(why)
    }, { feat })
  }
  assert.deepEqual(carriedAnyway, [])
})

await test('a submodule pointer the merge changes is seen whatever the repo\'s diff settings (r2 F6)', () => fixture(({ git, base, onMain, status }) => {
  git('config', 'diff.ignoreSubmodules', 'all')
  const pin = sha => git('update-index', '--add', '--cacheinfo', `160000,${sha},vendor`)
  git('switch', '-q', 'main'); pin(base); git('commit', '-qm', 'vendor at base'); const pinned = git('rev-parse', 'HEAD'); git('switch', '-q', 'feat')
  git('merge', '-q', '--no-commit', 'main'); pin(pinned); git('commit', '-qm', 'merge main, and bump vendor')
  assert.equal(status(git('rev-parse', 'HEAD')).hunted, false, 'the merge pins vendor to another commit')
  git('reset', '-q', '--hard', 'HEAD^'); git('merge', '-q', '--no-edit', 'main')
  assert.equal(status(git('rev-parse', 'HEAD')).hunted, true, 'the same merge without the bump carries')
}))

await test('a replace ref or a checkout path ending in a space does not change the answer (r2 F2, F4)', () => {
  fixture(({ repo, git, onMain, update }) => {
    const first = onMain({ 'c.js': 'c\n' })
    const updated = update()
    const tip = onMain({ 'd.js': 'd\n' })
    git('replace', tip, git('commit-tree', `${tip}^{tree}`, '-m', 'a replacement with no history'))
    const parents = git('rev-list', '--parents', '-n', '1', updated).split(' ').slice(1)
    assert.equal(parents[1], first)
    assert.equal(mergesFromBase(repo, parents, tip), true, 'replace refs are ignored, as merge-facts\' other reads ignore them')
  })
  fixture(({ onMain, update, status }) => {
    onMain({ 'c.js': 'c\n' })
    assert.equal(status(update()).hunted, true, 'the policy is read at the checkout root, trailing space kept')
  }, { dir: 'repo ', main: { [POLICY]: JSON.stringify({ version: 1, carryOver: true }) } })
})

await test('the verified-repair match also keeps whitespace: the fix applied again with a space changed is not the repair (am-carry F1 family)', () => fixture(({ repo, git, head, base }) => {
  writeFileSync(join(repo, 'b.js'), 'const s = "a  b"\n'); git('add', '-A'); git('commit', '-qm', 'bughunt: fix F1'); const real = git('rev-parse', 'HEAD')
  const finding = { finding_id: 'F1', title: 'bug', description: 'd', file_path: 'b.js', line_range: [1, 1], bug_category: 'logic', severity: 'HIGH', confidence: 90,
    expected_behavior: 'e', actual_behavior: 'a', failure_scenario: { trigger: 't', path: 'p', observable: 'o' }, evidence: [{ file: 'b.js', line: 1, quote: 'q' }],
    verification_status: 'reproduced', fix_status: 'verified', fix_artifact: { commit: real }, head, history: [], test_results: [] }
  writeFileSync(join(repo, '.git', 'bughunt', 'k', 'ledger.json'), JSON.stringify({ version: 1, key: 'k', target: { kind: 'branch', pr: null, head, mergeBase: base }, findings: [finding],
    coverage: [], routing: null, status: 'done', reason: null, runs: [{ at: '2026-12-25T00:00:00Z', mode: 'discover', head, status: 'done' }] }))
  git('branch', '-q', 'keep', real); git('reset', '-q', '--hard', head)
  writeFileSync(join(repo, 'b.js'), 'const s = "a b"\n'); git('add', '-A'); git('commit', '-qm', 'bughunt: fix F1')
  assert.equal(reviewStatus(repo, git('rev-parse', 'HEAD'), { base: 'main' }).hunted, false, 'a different string is not the verified patch')
  git('reset', '-q', '--hard', head); git('cherry-pick', '-x', real)
  assert.equal(reviewStatus(repo, git('rev-parse', 'HEAD'), { base: 'main' }).hunted, true, 'the same patch, cherry-picked, still is')
}))

await test('the base policy is read from local objects only: a promised blob is never fetched, and means no carry (am-carry F6)', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'carry-lazy-')))
  const { GIT_NO_LAZY_FETCH, ...SETUP } = ENV // the clone's own checkout fetches what it needs
  const g = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, env: SETUP, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim() }
  try {
    const origin = join(root, 'origin'); mkdirSync(origin)
    const put = files => { for (const [f, t] of Object.entries(files)) { mkdirSync(dirname(join(origin, f)), { recursive: true }); writeFileSync(join(origin, f), t) } g(origin, 'add', '-A'); g(origin, 'commit', '-qm', 'c'); return g(origin, 'rev-parse', 'HEAD') }
    g(origin, 'init', '-q', '-b', 'main'); g(origin, 'config', 'uploadpack.allowFilter', 'true'); g(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
    const base = put({ 'a.js': 'a\n', [POLICY]: JSON.stringify({ version: 1, carryOver: true }) })
    g(origin, 'switch', '-qc', 'feat'); const head = put({ 'a.js': 'changed\n', 'b.js': 'b\n' })
    g(origin, 'switch', '-q', 'main'); const tip = put({ [POLICY]: JSON.stringify({ version: 1, carryOver: true }, null, 1), 'c.js': 'c\n' })
    // A partial clone holding every blob the PR diff reads, but not the base tip's policy blob.
    const clone = join(root, 'clone'); g(root, 'clone', '-q', '--filter=blob:none', '--no-checkout', `file://${origin}`, clone)
    g(clone, 'checkout', '-q', base); g(clone, 'checkout', '-q', '-B', 'feat', head)
    const local = (...a) => spawnSync('git', a, { cwd: clone, env: { ...ENV, GIT_NO_LAZY_FETCH: '1' }, encoding: 'utf8' })
    const merge = local('commit-tree', local('merge-tree', '--write-tree', head, tip).stdout.split('\n')[0], '-p', head, '-p', tip, '-m', 'merge main').stdout.trim()
    const blob = local('rev-parse', `${tip}:${POLICY}`).stdout.trim()
    assert.notEqual(local('cat-file', '-e', blob).status, 0, 'the policy blob starts out promised')
    const dir = join(clone, '.git', 'bughunt', 'k'); mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ledger.json'), JSON.stringify({ version: 1, key: 'k', target: { kind: 'branch', pr: null, head, mergeBase: base }, findings: [], coverage: [],
      routing: null, status: 'done', reason: null, runs: [{ at: '2026-12-25T00:00:00Z', mode: 'discover', head, status: 'done' }] }))
    assert.equal(reviewStatus(clone, merge, { base: tip }).hunted, false, 'an unreadable base policy: no carry')
    assert.notEqual(local('cat-file', '-e', blob).status, 0, 'review status fetched nothing')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

await test('a binary file is compared by object like any other; no base given: not exempt', () => {
  fixture(({ onMain, update, status }) => {
    onMain({ 'c.js': 'c\n' })
    assert.equal(status(update()).hunted, true, 'the PR\'s binary file is the same object')
  }, { feat: { 'img.bin': Buffer.from([0, 1, 2, 0, 255]) } })
  fixture(({ repo, git, onMain, status }) => {
    onMain({ 'c.js': 'c\n' })
    git('merge', '-q', '--no-commit', 'main'); writeFileSync(join(repo, 'img.bin'), Buffer.from([0, 1, 2, 0, 254])); git('add', '-A'); git('commit', '-qm', 'merge, and one byte')
    assert.equal(status(git('rev-parse', 'HEAD')).hunted, false, 'one byte of the binary changed')
  }, { feat: { 'img.bin': Buffer.from([0, 1, 2, 0, 255]) } })
  fixture(({ repo, onMain, update }) => {
    onMain({ 'c.js': 'c\n' })
    assert.equal(reviewStatus(repo, update()).hunted, false, 'without the base, the PR diff is not known')
  })
  // A PR whose tree equals its merge-base changes nothing a hunt could have read: a base merge never carries it.
  fixture(({ repo, git, base, onMain, status }) => {
    git('checkout', '-q', base, '--', '.'); git('rm', '-q', '--cached', 'b.js'); rmSync(join(repo, 'b.js')); git('commit', '-qm', 'undo the PR')
    const empty = git('rev-parse', 'HEAD')
    assert.equal(git('rev-parse', `${empty}^{tree}`), git('rev-parse', `${base}^{tree}`))
    const dir = join(repo, '.git', 'bughunt', 'k')
    writeFileSync(join(dir, 'ledger.json'), JSON.stringify({ version: 1, key: 'k', target: { kind: 'branch', pr: null, head: empty, mergeBase: base }, findings: [], coverage: [],
      routing: null, status: 'done', reason: null, runs: [{ at: '2026-12-25T00:00:00Z', mode: 'discover', head: empty, status: 'done' }] }))
    onMain({ 'c.js': 'c\n' }); git('merge', '-q', '--no-edit', 'main')
    assert.equal(status(git('rev-parse', 'HEAD')).hunted, false, 'an empty PR diff')
  })
})

await test('carryOver is read from the base\'s merge policy: false, invalid or unreadable means no carry', () => {
  for (const [text, expected] of [[JSON.stringify({ version: 1, carryOver: true }), true], [JSON.stringify({ version: 1 }), true],
    [JSON.stringify({ version: 1, carryOver: false }), false], ['{', false], [JSON.stringify({ version: 1, carryOver: 'yes' }), false],
    [JSON.stringify({ version: 2 }), false]]) {
    fixture(({ onMain, update, status }) => {
      onMain({ [POLICY]: text })
      assert.equal(status(update()).hunted, expected, text)
    })
  }
  // The head's policy never decides: a PR cannot turn carry on for itself.
  fixture(({ onMain, update, status }) => {
    onMain({ 'c.js': 'c\n' })
    assert.equal(status(update()).hunted, false, 'the base says false; the PR\'s own policy says true')
  }, { main: { [POLICY]: JSON.stringify({ version: 1, carryOver: false }) }, feat: { 'b.js': 'b\n', [POLICY]: JSON.stringify({ version: 1, carryOver: true }) } })
})
