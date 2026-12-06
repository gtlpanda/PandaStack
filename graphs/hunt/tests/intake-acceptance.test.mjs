import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { acceptanceAt } from '../skills/bughunt/intake.mjs'

function fixture(t, { file = 'features.json', featureTest = 'checks/pass.mjs', id = 'A', features } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'hf02-unit-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', repo, ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@invalid' },
  }).trim()
  git('init', '-q')
  const put = (path, value) => writeFileSync(join(repo, path), typeof value === 'string' ? value : JSON.stringify(value))
  mkdirSync(join(repo, 'checks'))
  put('checks/pass.mjs', '// committed test\n')
  put('autobuild.json', { featuresFile: file })
  put('features.json', { features: features === undefined ? [{ id, test: featureTest, passes: false }] : features })
  git('add', '.')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  put('features.json', { features: features === undefined ? [{ id, test: featureTest, passes: true }] : features })
  git('add', '.')
  git('commit', '--allow-empty', '-qm', 'head')
  return { repo, base, head: git('rev-parse', 'HEAD'), put }
}

test('detection uses committed blobs even when working files are invalid or deleted', t => {
  const f = fixture(t)
  f.put('autobuild.json', 'invalid working config')
  f.put('features.json', 'invalid working features')
  rmSync(join(f.repo, 'checks/pass.mjs'))
  assert.deepEqual(acceptanceAt(f.repo, f.base, f.head), {
    file: 'features.json', flips: [{ id: 'A', test: 'checks/pass.mjs' }],
  })
})

test('all path grammar exclusions reject configuration and flipped test paths', t => {
  for (const path of ['', './features.json', 'a//b', 'a/./b', 'a/../b', 'a/-b', '-b', '/b', 'a\\b', 'a\0b', 0, {}, null]) {
    for (const key of ['file', 'featureTest']) {
      const f = fixture(t, { [key]: path })
      assert.equal(acceptanceAt(f.repo, f.base, f.head), null, `${key}: ${JSON.stringify(path)}`)
    }
  }
})

test('malformed feature arrays and ids fail closed without throwing', t => {
  for (const features of [null, {}, [], [null], [7]]) {
    const f = fixture(t, { features })
    assert.equal(acceptanceAt(f.repo, f.base, f.head), null)
  }
  for (const id of ['', 0, null, {}]) {
    const f = fixture(t, { id })
    assert.equal(acceptanceAt(f.repo, f.base, f.head), null)
  }
})

test('a directory cannot serve as the flipped acceptance test blob', t => {
  const f = fixture(t, { featureTest: 'checks' })
  assert.equal(acceptanceAt(f.repo, f.base, f.head), null)
})

test('git read failures return null', t => {
  const f = fixture(t)
  assert.equal(acceptanceAt(f.repo, 'missing-revision', f.head), null)
  assert.equal(acceptanceAt(join(f.repo, 'absent'), f.base, f.head), null)
})
