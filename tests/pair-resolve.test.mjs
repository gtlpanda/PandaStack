// Verify the two immutable commit IDs selected for a reported-build comparison.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { safeGit } from '../graphs/hunt/skills/bughunt/git-env.mjs'
import { resolvePair } from '../graphs/qa/tool/pair-resolve.mjs'

const identity = ['-c', 'user.name=Pair Test', '-c', 'user.email=pair@example.invalid']
const defaultMain = 'refs/remotes/origin/main'

function fixture(t, format = 'sha1') {
  const repo = mkdtempSync(fileURLToPath(new URL('./.pair-', import.meta.url)))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => {
    const result = safeGit(repo, args)
    assert.ok(result.ok, result.error)
    return result.stdout.trim()
  }
  git('init', '-q', '--template=', '--initial-branch=main', '--object-format=' + format)
  const commit = name => {
    git(...identity, '-c', 'commit.gpgsign=false', 'commit', '-qm', name, '--allow-empty')
    return git('rev-parse', 'HEAD')
  }
  const older = commit('Initial')
  const main = commit('Main change')
  git('update-ref', defaultMain, main)
  git('checkout', '-q', '--detach', older)
  const side = commit('Side change')
  git('checkout', '-q', 'main')
  return { repo, git, commit, older, main, side }
}

const success = (reported, main, onMainLine) => ({ ok: true, reported, main, onMainLine })

function problem(result, verdict, reason) {
  assert.equal(result.ok, false)
  assert.equal(result.verdict, verdict)
  assert.match(result.reason, reason)
}

function observeGit(t, intercept = () => undefined) {
  const spawn = childProcess.spawnSync
  const reads = []
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (command !== 'git') return spawn(command, args, options)
    reads.push(args)
    assert.equal(options.env.GIT_NO_LAZY_FETCH, '1')
    assert.ok(!args.includes('fetch'))
    return intercept(args, () => spawn(command, args, options)) ?? spawn(command, args, options)
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return reads
}

test('pins full SHA-1 and SHA-256 commit IDs from old commits and seven-character abbreviations', t => {
  for (const format of ['sha1', 'sha256']) {
    const { repo, older, main } = fixture(t, format)
    assert.equal(older.length, format === 'sha1' ? 40 : 64)
    assert.deepEqual(resolvePair({ repo, reported: older }), success(older, main, 'yes'))
    assert.deepEqual(resolvePair({ repo, reported: older.slice(0, 7) }), success(older, main, 'yes'))
  }
})

test('returns no for a side commit in complete history and accepts an explicit main ref', t => {
  const { repo, main, side } = fixture(t)
  assert.deepEqual(resolvePair({ repo, reported: side, main: 'refs/heads/main' }), success(side, main, 'no'))
})

test('pins the remote-tracking main even when a tag shadows origin/main', t => {
  const { repo, git, older, main, side } = fixture(t)
  git('update-ref', 'refs/tags/origin/main', side)
  assert.deepEqual(resolvePair({ repo, reported: older }), success(older, main, 'yes'))
})

test('peels main without replacement objects and uses the same Git helper for every read', t => {
  const { repo, git, older, main, side } = fixture(t)
  git(...identity, '-c', 'tag.gpgSign=false', 'tag', '-am', 'Original main', 'qa-main', main)
  git(...identity, '-c', 'tag.gpgSign=false', 'tag', '-am', 'Replacement main', 'qa-replacement', side)
  git('replace', 'refs/tags/qa-main', 'refs/tags/qa-replacement')
  const reads = observeGit(t)
  assert.deepEqual(resolvePair({ repo, reported: older, main: 'refs/tags/qa-main' }), success(older, main, 'yes'))
  assert.ok(reads.length > 0 && reads.every(args => args.includes('--no-replace-objects')))
})

test('returns unknown for unrelated shallow tips and refuses a missing commit without fetching', t => {
  const { repo, older, main, side } = fixture(t)
  writeFileSync(join(repo, '.git', 'shallow'), main + '\n' + side + '\n')
  rmSync(join(repo, '.git', 'objects', older.slice(0, 2), older.slice(2)))
  observeGit(t)
  assert.deepEqual(resolvePair({ repo, reported: side }), success(side, main, 'unknown'))
  problem(resolvePair({ repo, reported: older }), 'UNKNOWN_REPORTED_BUILD', /reported/i)
})

test('withholds positive ancestry in shallow history and keeps existing graft handling', t => {
  const { repo, older, main, side } = fixture(t)
  const shallow = join(repo, '.git', 'shallow')
  writeFileSync(shallow, older + '\n')
  assert.deepEqual(resolvePair({ repo, reported: older }), success(older, main, 'unknown'))
  rmSync(shallow)
  mkdirSync(join(repo, '.git', 'info'), { recursive: true })
  writeFileSync(join(repo, '.git', 'info', 'grafts'), older + '\n')
  assert.deepEqual(resolvePair({ repo, reported: older }), success(older, main, 'yes'))
  assert.deepEqual(resolvePair({ repo, reported: side }), success(side, main, 'unknown'))
  rmSync(join(repo, '.git', 'info'), { recursive: true })
  writeFileSync(join(repo, '.git', 'info'), 'Unreadable grafts directory')
  assert.deepEqual(resolvePair({ repo, reported: side }), success(side, main, 'unknown'))
})

test('withholds ancestry when a shallow boundary disappears after the walk', t => {
  const { repo, older, main } = fixture(t)
  const shallow = join(repo, '.git', 'shallow')
  writeFileSync(shallow, main + '\n')
  observeGit(t, (args, spawn) => {
    if (!args.includes('--is-ancestor')) return
    const result = spawn()
    rmSync(shallow)
    return result
  })
  assert.deepEqual(resolvePair({ repo, reported: older }), success(older, main, 'unknown'))
})

test('withholds ancestry when a shallow boundary appears after the walk', t => {
  const { repo, older, main } = fixture(t)
  const shallow = join(repo, '.git', 'shallow')
  observeGit(t, (args, spawn) => {
    if (!args.includes('--is-ancestor')) return
    const result = spawn()
    writeFileSync(shallow, main + '\n')
    return result
  })
  assert.deepEqual(resolvePair({ repo, reported: older }), success(older, main, 'unknown'))
})

test('gives no negative ancestry conclusion when a required Git history check fails', t => {
  const { repo, main, side } = fixture(t)
  let command, reply
  observeGit(t, args => args.includes(command) ? reply : undefined)
  for (const [check, status, stdout] of [
    ['--is-ancestor', 128, ''],
    ['--is-shallow-repository', 128, 'false\n'],
    ['--git-common-dir', 128, join(repo, '.git') + '\n'],
    ['--git-common-dir', 0, 'graphs\n'],
    ['--count', 128, '']
  ]) {
    command = check
    reply = { stdout, stderr: '', status }
    assert.deepEqual(resolvePair({ repo, reported: side }), success(side, main, 'unknown'))
  }
})

test('rejects an abbreviation shadowed by a branch and refuses ambiguous object prefixes', t => {
  const { repo, git, older, main } = fixture(t)
  const short = older.slice(0, 7)
  git('update-ref', 'refs/heads/' + short, main)
  problem(resolvePair({ repo, reported: short }), 'UNKNOWN_REPORTED_BUILD', /prefix|match|shadow/i)
  git('update-ref', '-d', 'refs/heads/' + short)
  const extra = short + (older[7] === 'a' ? 'b' : 'a') + '0'.repeat(32)
  observeGit(t, args => args.includes('--disambiguate=' + short)
    ? { stdout: older + '\n' + extra + '\n', stderr: '', status: 0 } : undefined)
  problem(resolvePair({ repo, reported: short }), 'UNKNOWN_REPORTED_BUILD', /ambiguous/i)
})

test('refuses a reported ID when Git object checks fail despite usable-looking output', t => {
  const { repo, older } = fixture(t)
  let command, stdout
  observeGit(t, args => args.includes(command) ? { stdout, stderr: '', status: 128 } : undefined)
  for (const [flag, output] of [
    ['--quiet', older + '\n'],
    ['--disambiguate=' + older, older + '\n'],
    ['cat-file', 'commit\n']
  ]) {
    command = flag
    stdout = output
    problem(resolvePair({ repo, reported: older }), 'UNKNOWN_REPORTED_BUILD', /reported/i)
  }
})

test('refuses tree, blob and annotated tag IDs', t => {
  const { repo, git, older } = fixture(t)
  writeFileSync(join(repo, 'fixture.txt'), 'Fixture content')
  git(...identity, '-c', 'tag.gpgSign=false', 'tag', '-am', 'Fixture tag', 'reported-tag', older)
  for (const id of [git('rev-parse', 'HEAD^{tree}'), git('hash-object', '-w', 'fixture.txt'),
    git('rev-parse', 'refs/tags/reported-tag')]) {
    problem(resolvePair({ repo, reported: id }), 'UNKNOWN_REPORTED_BUILD', /commit/i)
  }
})

test('refuses comparisons to the same commit or to a missing main ref', t => {
  const { repo, git, older, main, side } = fixture(t)
  problem(resolvePair({ repo, reported: main }), 'INCONCLUSIVE', /same commit/i)
  git('update-ref', '-d', defaultMain)
  git('update-ref', 'refs/tags/origin/main', side)
  git('update-ref', 'refs/tags/' + defaultMain, side)
  problem(resolvePair({ repo, reported: older }), 'INCONCLUSIVE', /origin\/main/)
})

test('reads main once and uses the pinned ID after the ref moves', t => {
  const { repo, git, commit, main, side } = fixture(t)
  const next = commit('Main update')
  const reported = main
  git('update-ref', defaultMain, next)
  let mainReads = 0
  observeGit(t, (args, spawn) => {
    if (!args.includes('show-ref') || !args.includes(defaultMain)) return
    const response = spawn()
    mainReads++
    if (mainReads === 1) assert.ok(safeGit(repo, ['update-ref', defaultMain, side]).ok)
    return response
  })
  assert.deepEqual(resolvePair({ repo, reported }), success(reported, next, 'yes'))
  assert.equal(mainReads, 1)
  assert.deepEqual(resolvePair({ repo, reported }), success(reported, side, 'no'))
  assert.equal(mainReads, 2)
})

test('rejects malformed reported strings before running Git', t => {
  const { repo } = fixture(t)
  const reads = observeGit(t)
  for (const reported of [undefined, null, 5, 1234567, '', 'HEAD', 'main', 'abcdef', 'a'.repeat(65),
    'ABCDEF0', '--all', 'abcdef0\n']) {
    problem(resolvePair({ repo, reported }), 'UNKNOWN_REPORTED_BUILD', /reported/i)
  }
  assert.deepEqual(reads, [])
})

test('handles invalid repository and main inputs without throwing', t => {
  const { repo, older } = fixture(t)
  for (const invalid of [undefined, 5, 'relative/repo', join(repo, 'missing'), fileURLToPath(import.meta.url)]) {
    problem(resolvePair({ repo: invalid, reported: older }), 'INCONCLUSIVE', /repo/i)
  }
  const reads = observeGit(t)
  for (const main of ['--all', '-main', null, 7, '', 'origin/main\0']) {
    problem(resolvePair({ repo, reported: older, main }), 'INCONCLUSIVE', /main/i)
  }
  assert.deepEqual(reads, [])
  problem(resolvePair(), 'UNKNOWN_REPORTED_BUILD', /reported/i)
  problem(resolvePair(null), 'UNKNOWN_REPORTED_BUILD', /reported/i)
})
