// HF-02 frozen acceptance: /bughunt intake detects an autobuild "passes" flip
// (spec/contracts/harness-fixes-hf-02.md). Every case builds a throwaway git
// repo (base on main, the change on a feature branch), runs the real intake CLI
// and reads intake.json. No case is skipped on any platform: intake runs only
// git and reads files.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const INTAKE = join(ROOT, 'graphs/hunt/skills/bughunt/intake.mjs')
const TMP = realpathSync(tmpdir())
const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'hf02', GIT_AUTHOR_EMAIL: 'hf02@invalid', GIT_COMMITTER_NAME: 'hf02', GIT_COMMITTER_EMAIL: 'hf02@invalid' }

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', env: GIT_ENV })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
function put(repo, path, text) {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  writeFileSync(join(repo, path), text)
}

// ---------- fixtures ----------
const FEATURE = (id, extra = {}) => ({
  id, title: `title ${id}`, description: `description ${id}`, contract: 'spec/contracts/x.md', dependencies: [],
  acceptance: [`criterion ${id}`], test: `acceptance/${id.toLowerCase()}.test.mjs`, testKind: 'node', passes: false, ...extra,
})
const FEATURES_X = () => [FEATURE('HF-A'), FEATURE('HF-B'), FEATURE('HF-C', { passes: true })]
const FEATURES_OTHER = () => [FEATURE('OT-A')]
const doc = features => `${JSON.stringify({ features }, null, 2)}\n`
const AUTOBUILD = (extra = {}) => `${JSON.stringify({ featuresFile: 'features-x.json', runners: { node: { group: 'node', command: 'node --test' } }, ...extra }, null, 2)}\n`
const TEST_TEXT = id => `import test from 'node:test'\ntest('${id}', () => {})\n`
const BASE = () => ({
  'autobuild.json': AUTOBUILD(),
  'features-x.json': doc(FEATURES_X()),
  'features-other.json': doc(FEATURES_OTHER()),
  'acceptance/hf-a.test.mjs': TEST_TEXT('HF-A'),
  'acceptance/hf-b.test.mjs': TEST_TEXT('HF-B'),
  'acceptance/hf-c.test.mjs': TEST_TEXT('HF-C'),
  'acceptance/ot-a.test.mjs': TEST_TEXT('OT-A'),
  'src/app.js': 'export const value = 1\n',
})
// features-x.json with the given ids' passes set (and an optional per-feature edit).
const flipped = (ids, edit = f => f, list = FEATURES_X()) => doc(list.map(f => edit(ids.includes(f.id) ? { ...f, passes: !f.passes } : f)))

// Builds base (main) and head (feature) commits and runs intake on the
// feature branch. `head` maps paths to new text, or null to delete.
function intakeOf(t, { base = BASE(), head = {} } = {}) {
  const repo = mkdtempSync(join(TMP, 'hf02-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  git(repo, 'init', '-q', '-b', 'main')
  for (const [path, text] of Object.entries(base)) if (text !== null) put(repo, path, text)
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'base')
  git(repo, 'checkout', '-q', '-b', 'feature')
  const changes = { 'src/app.js': 'export const value = 2\n', ...head }
  for (const [path, text] of Object.entries(changes)) {
    if (text === null) rmSync(join(repo, path), { force: true })
    else put(repo, path, text)
  }
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'change')
  const r = spawnSync(process.execPath, [INTAKE, repo, '--branch', 'feature', '--base', 'main'], { encoding: 'utf8', env: GIT_ENV })
  const lines = r.stdout.trim().split('\n')
  assert.equal(r.status, 0, `intake must still succeed: ${r.stdout}${r.stderr}`)
  assert.match(lines.at(-1), /^INTAKE: OK /, 'acceptance detection never fails the intake')
  return JSON.parse(readFileSync(lines[0], 'utf8'))
}
const assertNone = (intake, why) => {
  assert.ok(Object.hasOwn(intake, 'acceptance'), 'intake.json always carries the acceptance field')
  assert.strictEqual(intake.acceptance, null, why)
}
const A = { id: 'HF-A', test: 'acceptance/hf-a.test.mjs' }
const B = { id: 'HF-B', test: 'acceptance/hf-b.test.mjs' }

// ---------- detected ----------
test('a passes-only false->true flip in the configured features file is detected as {file, flips:[{id, test}]}', t => {
  const intake = intakeOf(t, { head: { 'features-x.json': flipped(['HF-A']) } })
  assert.deepEqual(intake.acceptance, { file: 'features-x.json', flips: [A] })
})
test('several flips are listed in the features file order, each with exactly id and test', t => {
  const intake = intakeOf(t, { head: { 'features-x.json': flipped(['HF-B', 'HF-A']) } })
  assert.deepEqual(intake.acceptance, { file: 'features-x.json', flips: [A, B] })
})
test('the comparison is semantic: a flip plus a whitespace-only reformat of the features file is still detected', t => {
  const reformatted = `${JSON.stringify({ features: FEATURES_X().map(f => (f.id === 'HF-A' ? { ...f, passes: true } : f)) }, null, 4)}\n`
  const intake = intakeOf(t, { head: { 'features-x.json': reformatted } })
  assert.deepEqual(intake.acceptance, { file: 'features-x.json', flips: [A] })
})
test('a flip with only the change itself (no other file) is detected', t => {
  const intake = intakeOf(t, { head: { 'src/app.js': 'export const value = 1\n', 'features-x.json': flipped(['HF-A']) } })
  assert.deepEqual(intake.acceptance, { file: 'features-x.json', flips: [A] })
})
test('a change to a feature test that is NOT flipped does not block detection', t => {
  const intake = intakeOf(t, { head: { 'features-x.json': flipped(['HF-A']), 'acceptance/hf-c.test.mjs': `${TEST_TEXT('HF-C')}// edited\n` } })
  assert.deepEqual(intake.acceptance, { file: 'features-x.json', flips: [A] })
})

// ---------- not detected: acceptance is null ----------
test('a flip together with any other edit to the features file (a description) -> null', t => {
  assertNone(intakeOf(t, { head: { 'features-x.json': flipped(['HF-A'], f => (f.id === 'HF-A' ? { ...f, description: 'rewritten' } : f)) } }))
})
test('a flip together with an added feature -> null', t => {
  assertNone(intakeOf(t, { head: { 'features-x.json': doc([...FEATURES_X().map(f => (f.id === 'HF-A' ? { ...f, passes: true } : f)), FEATURE('HF-D')]) } }))
})
test('a flip in a features file other than the configured one -> null', t => {
  assertNone(intakeOf(t, { head: { 'features-other.json': flipped(['OT-A'], f => f, FEATURES_OTHER()) } }))
})
test('the PR edits autobuild.json featuresFile to point at the file it flips -> null (the merge-base config decides, and it must be unchanged)', t => {
  assertNone(intakeOf(t, { head: { 'autobuild.json': AUTOBUILD({ featuresFile: 'features-other.json' }), 'features-other.json': flipped(['OT-A'], f => f, FEATURES_OTHER()) } }))
})
test('the PR edits any other part of autobuild.json while flipping -> null', t => {
  assertNone(intakeOf(t, { head: { 'autobuild.json': AUTOBUILD({ runners: { node: { group: 'node', command: 'node --test --test-concurrency=1' } } }), 'features-x.json': flipped(['HF-A']) } }))
})
test('the flipped feature\'s own test file is changed in the diff -> null', t => {
  assertNone(intakeOf(t, { head: { 'features-x.json': flipped(['HF-A']), 'acceptance/hf-a.test.mjs': `${TEST_TEXT('HF-A')}// weakened\n` } }))
})
test('the flipped feature\'s test file is deleted in the diff -> null', t => {
  assertNone(intakeOf(t, { head: { 'features-x.json': flipped(['HF-A']), 'acceptance/hf-a.test.mjs': null } }))
})
test('a true->false change -> null, alone or next to a false->true flip', t => {
  assertNone(intakeOf(t, { head: { 'features-x.json': flipped(['HF-C']) } }), 'true -> false alone')
  assertNone(intakeOf(t, { head: { 'features-x.json': flipped(['HF-A', 'HF-C']) } }), 'false -> true next to true -> false')
})
test('passes absent at the merge-base and true at the head is not a false->true flip -> null', t => {
  const base = { ...BASE(), 'features-x.json': doc(FEATURES_X().map(f => { if (f.id !== 'HF-A') return f; const { passes, ...rest } = f; return rest })) }
  assertNone(intakeOf(t, { base, head: { 'features-x.json': flipped(['HF-A']) } }))
})
test('passes set to the string "true" is not a flip -> null', t => {
  assertNone(intakeOf(t, { head: { 'features-x.json': doc(FEATURES_X().map(f => (f.id === 'HF-A' ? { ...f, passes: 'true' } : f))) } }))
})
test('no autobuild.json at the merge-base (nor at the head) -> null', t => {
  assertNone(intakeOf(t, { base: { ...BASE(), 'autobuild.json': null }, head: { 'features-x.json': flipped(['HF-A']) } }))
})
test('autobuild.json added by the PR -> null', t => {
  assertNone(intakeOf(t, { base: { ...BASE(), 'autobuild.json': null }, head: { 'autobuild.json': AUTOBUILD(), 'features-x.json': flipped(['HF-A']) } }))
})
test('an unparseable autobuild.json at the merge-base -> null', t => {
  assertNone(intakeOf(t, { base: { ...BASE(), 'autobuild.json': '{ not json' }, head: { 'features-x.json': flipped(['HF-A']) } }))
})
test('zero flips (code change only, features file untouched) -> null', t => {
  assertNone(intakeOf(t, {}))
})
test('a features file unparseable at both commits, with different bytes, is never "equal except passes" -> null', t => {
  assertNone(intakeOf(t, { base: { ...BASE(), 'features-x.json': '{ "features": [ not json' }, head: { 'features-x.json': '{ "features": [ still not json' } }))
})
test('a features file deleted by the PR, or missing at the merge-base -> null', t => {
  assertNone(intakeOf(t, { head: { 'features-x.json': null } }), 'deleted')
  assertNone(intakeOf(t, { base: { ...BASE(), 'features-x.json': null }, head: { 'features-x.json': flipped(['HF-A']) } }), 'added by the PR')
})
test('an unsafe featuresFile at the merge-base (parent escape, absolute, not a string) -> null', t => {
  for (const featuresFile of ['../features-x.json', '/features-x.json', 'a/../features-x.json', 7, null]) {
    assertNone(intakeOf(t, { base: { ...BASE(), 'autobuild.json': AUTOBUILD({ featuresFile }) }, head: { 'features-x.json': flipped(['HF-A']) } }), JSON.stringify(featuresFile))
  }
})
test('two flipped features sharing one id -> null (the ledger cannot hold duplicate ids)', t => {
  const list = FEATURES_X().map(f => (f.id === 'HF-B' ? { ...f, id: 'HF-A' } : f))
  assertNone(intakeOf(t, { base: { ...BASE(), 'features-x.json': doc(list) }, head: { 'features-x.json': doc(list.map(f => (f.passes ? f : { ...f, passes: true }))) } }))
})
test('a flipped feature whose test is missing at the head, unsafe, or not a string -> null', t => {
  for (const testPath of ['acceptance/missing.test.mjs', '../hf-a.test.mjs', '/etc/hosts', '-rf.test.mjs', '', 5]) {
    const list = FEATURES_X().map(f => (f.id === 'HF-A' ? { ...f, test: testPath } : f))
    assertNone(intakeOf(t, { base: { ...BASE(), 'features-x.json': doc(list) }, head: { 'features-x.json': flipped(['HF-A'], f => f, list) } }), JSON.stringify(testPath))
  }
})
