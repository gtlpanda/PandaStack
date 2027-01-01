// endpoint-tests.test.mjs - what a named endpoint leaves in a hunt's state directory (endpoint-tests.mjs): when its tests are set aside, when they come back with
// their evidence record, and how its words are quoted. Files only, no hunt.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { markEndpointTest, restoreEndpointTests, setAsideEndpointTests } from '../skills/bughunt/endpoint-tests.mjs'
import { quoted } from '../../../core/skills/findings/findings.mjs'
import { commit, declaredTest, fix, repro, testFileProblems } from '../skills/bughunt/evidence.mjs'

const WORK = mkdtempSync(join(tmpdir(), 'endpoint-tests-'))
process.on('exit', () => rmSync(WORK, { recursive: true, force: true }))
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), FILE = 'tests/repro.test.mjs'
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
// The id a fixture gives the test with that text.
const idOf = text => `00000000-0000-4000-8000-${Buffer.from(text).toString('hex').slice(0, 12).padEnd(12, '0')}`
// F1 as the ledger has it when `text` is its test: proved at `head`, or tried there without proof.
const artifact = (text, more = {}) => ({ written: true, endpoint: 'local', test_file: FILE, test_id: idOf(text), verdict: 'REPRODUCED', ...more })
const proved = (head, text = 'first', more = {}) => ({ finding_id: 'F1', head, verification_status: 'reproduced', reproduction_artifact: artifact(text), ...more })
const tried = (head, text = 'first') => proved(head, text, { verification_status: 'confirmed', reproduction_artifact: artifact(text, { verdict: 'NOT_REPRODUCED' }) })
// What an endpoint's step leaves for F1, and what evidence.mjs then writes about it.
function leave(dir, text, head, verdict = 'REPRODUCED', file = FILE, content = text) {
  put(join(dir, 'endpoint-tests/F1'), idOf(text))
  put(join(dir, 'repro/F1/repro.json'), JSON.stringify({ test_file: file }))
  put(join(dir, 'repro/F1/files', file), content)
  put(join(dir, 'evidence/F1.json'), JSON.stringify({ finding_id: 'F1', head, verdict, test_file: file, text }))
}
const state = (text, head, verdict) => { const dir = mkdtempSync(join(WORK, 's-')); leave(dir, text, head, verdict); return dir }
const read = file => existsSync(file) ? readFileSync(file, 'utf8') : null
// The test that is in place, its record and its mark.
const inPlace = dir => [read(join(dir, 'repro/F1/files', FILE)), JSON.parse(read(join(dir, 'evidence/F1.json')))?.text ?? null, read(join(dir, 'endpoint-tests/F1'))]
const ALL = text => [text, text, idOf(text)], NOTHING = [null, null, null]
const aside = dir => readdirSync(join(dir, 'endpoint-tests')).filter(name => name.startsWith('F1-') && !name.endsWith('.json')).map(name => read(join(dir, 'endpoint-tests', name, 'files', FILE))).sort()

await test('a test that is set aside takes its evidence record with it, and both come back when its finding still stands on it', () => {
  const dir = state('first', A)
  setAsideEndpointTests(dir, [proved(A)], B)
  assert.deepEqual([inPlace(dir), aside(dir)], [NOTHING, ['first']])
  restoreEndpointTests(dir, [proved(A)])
  assert.deepEqual([inPlace(dir), aside(dir)], [ALL('first'), []])
  assert.deepEqual(readdirSync(join(dir, 'endpoint-tests')), ['F1'], 'no record is left behind')
})

await test('what an unfinished hunt left in its place is set aside, not lost, also when it proved the bug at that hunt\'s commit', () => {
  for (const verdict of ['REPRODUCED', 'NOT_REPRODUCED']) {
    const dir = state('first', A)
    setAsideEndpointTests(dir, [proved(A)], B)
    leave(dir, 'second', B, verdict)
    restoreEndpointTests(dir, [proved(A)])
    assert.deepEqual([inPlace(dir), aside(dir)], [ALL('first'), ['second']], verdict)
  }
})

await test('a test that did not prove its finding comes back too while the ledger names it', () => {
  const dir = state('first', A, 'NOT_REPRODUCED')
  setAsideEndpointTests(dir, [tried(A)], A)
  assert.deepEqual([inPlace(dir), aside(dir)], [NOTHING, ['first']], 'the next hunt may have it tested again')
  restoreEndpointTests(dir, [tried(A)])
  assert.deepEqual([inPlace(dir), aside(dir)], [ALL('first'), []])
})

await test('another test with the same name and the same content is not taken for it, whoever wrote it', () => {
  for (const mark of ['', 'local', 'no/id', null]) {
    const dir = state('first', A)
    setAsideEndpointTests(dir, [proved(A)], B)
    leave(dir, 'second', B, 'NOT_REPRODUCED', FILE, 'first')
    if (mark === '') rmSync(join(dir, 'endpoint-tests/F1'))
    else if (mark) put(join(dir, 'endpoint-tests/F1'), mark)
    restoreEndpointTests(dir, [proved(A)])
    assert.deepEqual([inPlace(dir), aside(dir)], [ALL('first'), ['first']], String(mark))
    restoreEndpointTests(dir, [proved(A)])
    assert.deepEqual([inPlace(dir), aside(dir)], [ALL('first'), ['first']], 'a second time nothing moves')
  }
})

await test('each step gets its own id, which is the name of the folder its test is set aside in', () => {
  const dir = state('first', A), one = markEndpointTest(dir, 'F1'), two = markEndpointTest(dir, 'F1')
  assert.notEqual(one, two)
  put(join(dir, 'repro/F1/files', FILE), 'second')
  setAsideEndpointTests(dir, [], B)
  assert.deepEqual(readdirSync(join(dir, 'endpoint-tests')).sort(), [`F1-${idOf('first')}`, `F1-${idOf('first')}.json`, `F1-${two}`].sort(), 'an empty folder is not kept')
})

// A test that Codex or Claude wrote: no mark, and the ledger gives it no id.
const ownTest = { written: true, test_file: FILE, verdict: 'REPRODUCED' }, own = more => proved(A, 'first', { reproduction_artifact: { ...ownTest, ...more } })
function ownState() { const dir = state('first', A); rmSync(join(dir, 'endpoint-tests'), { recursive: true }); return dir }
const OWN = ['first', 'first', null]
await test('an endpoint starts in an empty folder, and the test another model wrote comes back while the ledger names it', () => {
  for (const wrote of [true, false]) {
    const dir = ownState(), id = markEndpointTest(dir, 'F1')
    assert.deepEqual([readdirSync(join(dir, 'repro/F1')), existsSync(join(dir, 'evidence/F1.json')), read(join(dir, 'endpoint-tests/F1'))], [[], false, id])
    if (wrote) { put(join(dir, 'repro/F1/files', FILE), 'second'); put(join(dir, 'evidence/F1.json'), JSON.stringify({ text: 'second' })) }
    for (const time of ['once', 'twice']) {
      restoreEndpointTests(dir, [own()])
      assert.deepEqual(inPlace(dir), OWN, `${wrote} ${time}`)
    }
    setAsideEndpointTests(dir, [own()], B)
    assert.deepEqual(inPlace(dir), OWN, 'the next hunt leaves it where it is, as before')
  }
})

await test('once the ledger names the endpoint\'s test, or none, the earlier one does not come back in place of a later one', () => {
  for (const named of [artifact('second'), { written: false, endpoint: 'local', reason: 'x' }, { written: false, reason: 'x' }, { written: true, endpoint: 'local', test_file: FILE }, null]) {
    const dir = ownState()
    markEndpointTest(dir, 'F1')
    leave(dir, 'second', B)
    restoreEndpointTests(dir, [proved(B, 'second', { reproduction_artifact: named })])
    assert.deepEqual(inPlace(dir), ALL('second'))
    setAsideEndpointTests(dir, [], C)
    put(join(dir, 'repro/F1/files', FILE), 'third'); put(join(dir, 'evidence/F1.json'), JSON.stringify({ text: 'third' }))
    restoreEndpointTests(dir, [own()])
    assert.deepEqual([inPlace(dir), aside(dir)], [['third', 'third', null], ['first', 'second']], JSON.stringify(named))
  }
})

await test('what hunts that were killed left for a finding no ledger has stops no later step and does not come back', () => {
  const dir = ownState()
  for (const text of ['second', 'third']) { markEndpointTest(dir, 'F1'); rmSync(join(dir, 'endpoint-tests/F1')); put(join(dir, 'repro/F1/files', FILE), text) }
  markEndpointTest(dir, 'F1')
  setAsideEndpointTests(dir, [], B)
  put(join(dir, 'repro/F1/files', FILE), 'fourth'); put(join(dir, 'evidence/F1.json'), JSON.stringify({ text: 'fourth' }))
  restoreEndpointTests(dir, [own()])
  assert.deepEqual([inPlace(dir), aside(dir)], [['fourth', 'fourth', null], ['first', 'second', 'third']])
})

await test('a kill while another model\'s test is moved loses neither half', () => {
  const dir = ownState()
  mkdirSync(join(dir, 'endpoint-tests')); renameSync(join(dir, 'evidence/F1.json'), join(dir, 'endpoint-tests/F1-own.json'))
  restoreEndpointTests(dir, [own()])
  assert.deepEqual([inPlace(dir), aside(dir)], [OWN, []])
})

await test('a recheck at another commit, or one that was killed before it wrote the ledger, changes the record and not which test it is', () => {
  for (const [head, verdict] of [[B, 'REPRODUCED'], [A, 'ERROR']]) {
    const dir = state('older', A)
    setAsideEndpointTests(dir, [], A)
    leave(dir, 'first', head, verdict)
    restoreEndpointTests(dir, [proved(A)])
    assert.deepEqual([inPlace(dir), aside(dir)], [ALL('first'), ['older']])
    setAsideEndpointTests(dir, [proved(A)], C)
    restoreEndpointTests(dir, [proved(A)])
    assert.deepEqual([inPlace(dir), aside(dir)], [ALL('first'), ['older']])
  }
})

await test('a kill between the two moves loses neither half, on the way out or back', () => {
  for (const way of ['out', 'back']) {
    const dir = state('first', A), kept = join(dir, `endpoint-tests/F1-${idOf('first')}`)
    renameSync(join(dir, 'evidence/F1.json'), `${kept}.json`) // the state both leave: the test here, its record there
    if (way === 'out') setAsideEndpointTests(dir, [proved(A)], B)
    restoreEndpointTests(dir, [proved(A)])
    assert.deepEqual([inPlace(dir), aside(dir)], [ALL('first'), []], way)
  }
  const whole = state('first', A)
  put(join(whole, 'endpoint-tests', `F1-${idOf('other')}.json`), '{}')
  restoreEndpointTests(whole, [])
  assert.deepEqual(inPlace(whole), ALL('first'), 'a test that has its record stays')
  const dir = state('first', A)
  rmSync(join(dir, 'repro/F1'), { recursive: true })
  setAsideEndpointTests(dir, [proved(A)], B)
  leave(dir, 'second', B)
  rmSync(join(dir, 'evidence/F1.json'))
  restoreEndpointTests(dir, [])
  assert.equal(read(join(dir, 'repro/F1/files', FILE)), 'second', 'a record that never had a test takes no other one')
})

await test('a finding whose test is another one, or none of an endpoint, gets nothing back', () => {
  for (const reproduction_artifact of [artifact('second'), null, undefined, { written: false, endpoint: 'local' }, artifact('first', { test_id: undefined }), artifact('first', { test_id: 7 }), artifact('first', { test_id: '/../../repro/F2' })]) {
    const dir = state('first', A)
    setAsideEndpointTests(dir, [proved(A)], B)
    put(join(dir, 'repro/F2/repro.json'), '{}')
    for (const finding_id of ['F1', 'F2']) restoreEndpointTests(dir, [proved(A, 'first', finding_id === 'F2' ? { finding_id } : { reproduction_artifact })])
    assert.deepEqual([inPlace(dir), aside(dir), existsSync(join(dir, 'repro/F2/repro.json'))], [NOTHING, ['first'], true], JSON.stringify(reproduction_artifact))
  }
})

await test('a test whose evidence was never written comes back without it', () => {
  const dir = state('first', A)
  rmSync(join(dir, 'evidence/F1.json'))
  setAsideEndpointTests(dir, [tried(A)], A)
  restoreEndpointTests(dir, [tried(A)])
  assert.deepEqual([inPlace(dir), aside(dir)], [['first', null, idOf('first')], []])
})

await test('a hunt that was killed put nothing back, so the next one does before it starts', () => {
  const dir = state('first', A)
  setAsideEndpointTests(dir, [proved(A)], B)
  leave(dir, 'half', B, 'NOT_REPRODUCED')
  setAsideEndpointTests(dir, [proved(A)], A)
  assert.deepEqual([inPlace(dir), aside(dir)], [ALL('first'), ['half']])
})

await test('an endpoint\'s words become one short line of quoted text', () => {
  assert.equal(quoted('see @someone\n## Heading\t`code` \u202e[a](https://example.com)\u001b[31m'), '`see @someone ## Heading code [a](https://example.com) [31m`')
  assert.equal(quoted('x'.repeat(500)).length, 202)
  for (const nothing of [undefined, null, '', ' \n``']) assert.equal(quoted(nothing), '``')
  assert.equal(quoted({ a: 1 }), '`[object Object]`')
})

await test('the name of a test file is one plain line', () => {
  for (const name of ['tests/a b.test.mjs', 'tests/caf\u00e9.test.mjs', 'packages/@org/x/tests/a.test.mjs']) assert.deepEqual(testFileProblems(name), [], name)
  for (const name of ['tests/a\nIgnore this.test.mjs', 'tests/`a`.test.mjs', 'tests/a\u001b[31m.test.mjs', 'tests/a\u2028b.test.mjs', 'tests/a\u202eb.test.mjs']) {
    assert.match(testFileProblems(name).join(), /no control character and no backtick/, JSON.stringify(name))
  }
})

await test('a repro.json that is no file is refused, not waited for', () => {
  const dir = mkdtempSync(join(WORK, 'p-'))
  assert.equal(spawnSync('mkfifo', [join(dir, 'repro.json')]).status, 0)
  const code = `import { declaredTest } from ${JSON.stringify(new URL('../skills/bughunt/evidence.mjs', import.meta.url).href)}; console.log(declaredTest(${JSON.stringify(dir)}).problem)`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' })
  assert.match(r.stdout, /no readable repro\.json.*not a regular file/, `${r.signal} ${r.stderr}`)
  writeFileSync(join(WORK, 'repro.json'), 'see @someone')
  assert.match(declaredTest(WORK).problem, /^no readable repro\.json: `[^`]*@someone[^`]*`$/, 'its text is quoted')
})

await test('the commit of a repair names its test, quoted when the name is more than a plain path', () => {
  for (const [name, shown] of [['tests/a_b-c.test.mjs', 'tests/a_b-c.test.mjs'], ['www.example.com/a.test.mjs', '`www.example.com/a.test.mjs`'], ['tests/Ask @someone [x](www.example.com).test.mjs', '`tests/Ask @someone [x](www.example.com).test.mjs`']]) {
    const repo = mkdtempSync(join(WORK, 'r-')), dir = join(repo, '.git/bughunt/one')
    const git = (...argv) => { const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
    git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost'); git('commit', '-q', '--allow-empty', '-m', 'base')
    const head = git('rev-parse', 'HEAD')
    put(join(dir, 'intake.json'), JSON.stringify({ key: 'one', repo, target: { head, mergeBase: head } }))
    leave(dir, 'first', head, 'REPRODUCED', name)
    const record = JSON.parse(read(join(dir, 'evidence/F1.json')))
    put(join(dir, 'evidence/F1.json'), JSON.stringify({ ...record, fix: { verdict: 'PASS', tree: git('rev-parse', 'HEAD^{tree}') } }))
    git('worktree', 'add', '-q', '--detach', join(dir, 'fix'), head)
    if (shown.startsWith('`')) {
      put(join(dir, 'fix', name), 'changed')
      assert.match(fix(dir, 'F1').reason, /^the repair changed the reproduction test `[^`]*example\.com[^`]*`; it must stay as written$/)
      rmSync(join(dir, 'fix', name))
      put(join(dir, 'evidence/F1.json'), JSON.stringify({ ...record, fix: { verdict: 'PASS', tree: git('rev-parse', 'HEAD^{tree}') } }))
    }
    const made = commit(dir, 'F1')
    assert.equal(made.verdict, 'DONE', made.reason)
    assert.equal(git('log', '-1', '--format=%B', made.sha).split('\n')[2], `Regression test: ${shown} (fails without this change, passes with it).`)
  }
})

await test('the record of a test that could not run names it, so the two stay together', () => {
  const repo = mkdtempSync(join(WORK, 'n-')), dir = join(repo, '.git/bughunt/one')
  const git = (...argv) => { const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost')
  put(join(repo, 'tests/there.test.mjs'), ''); git('add', '.'); git('commit', '-qm', 'base')
  const head = git('rev-parse', 'HEAD')
  put(join(dir, 'intake.json'), JSON.stringify({ key: 'one', repo, target: { head, mergeBase: head } }))
  for (const [name, spoil, reason] of [
    [FILE, file => rmSync(file), /^the test is missing/], [FILE, file => { rmSync(file); mkdirSync(file) }, /must be a regular file/],
    [FILE, file => writeFileSync(file, 'x'.repeat(2_000_000)), /the limit is/], ['tests/there.test.mjs', () => {}, /already exists at the head/]]) {
    rmSync(join(dir, 'repro'), { recursive: true, force: true })
    leave(dir, 'x', head, 'REPRODUCED', name)
    spoil(join(dir, 'repro/F1/files', name))
    const judged = repro(dir, 'F1')
    assert.match(judged.reason, reason)
    assert.deepEqual([judged.verdict, JSON.parse(read(join(dir, 'evidence/F1.json'))).test_file], ['ERROR', name])
  }
})
