// dev-host-accept-cite.test.mjs — host-accept-cite.mjs citations and confirm verdicts, on inline literals only.
// Fact labels F1-F5 were measured on Node 25.9.0 through accept-reporter.mjs (tests/dev-host-accept-run.test.mjs).
import assert from 'node:assert/strict'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { citations, testKind, isTestFile, harnessName, harnessStatus, confirm, TEST_SHAPES, testShapeProse, acceptanceTargets, mentionsJs,
  citationCandidates }
  from '../graphs/dev/skills/dev/host-accept-cite.mjs'

const ev = (file, line, type, skip = false, todo = false) => ({ type, file, line, nesting: 0, skip, todo })
const N_ABS = '/abs/repo/tests/n.test.mjs', M_ABS = '/abs/repo/tests/m.test.mjs'
const pass = L => ev(N_ABS, L, 'pass'), fail = L => ev(N_ABS, L, 'fail')
const res = (code, events, counts = null, stdout = '') => ({ code, events, counts, stdout })
const cnt = (p, f, s) => ({ pass: p, fail: f, skipped: s })
// Sources are single-line strings joined with '\n', so line numbers are exact.
const NF = { path: 'tests/n.test.mjs', abs: N_ABS, kind: 'node', source: ["import { test } from 'node:test'",
  "test('p', () => {", '  assert.equal(1, 1)', '})', "test('f', () => {})", "test('s', t => t.skip(''))",
  "test('t', { todo: true }, () => { throw Error('x') })", "test('k', { skip: '' }, () => { throw Error('x') })"].join('\n') }
const HF = { path: 'tests/h.test.mjs', abs: '/abs/repo/tests/h.test.mjs', kind: 'harness', source: [
  "import { test } from '../scripts/workflow-harness.mjs'", "await test('SECRET it\\'s', () => {", '  assert.ok(true)', '})',
  'await test(`t ${x}`, () => {})'].join('\n') }
const MF = { path: 'tests/m.test.mjs', abs: M_ABS, kind: 'mixed', source: ["import { test as ht } from '../scripts/workflow-harness.mjs'",
  "import { test } from 'node:test'", 'test(`n ${1}`, () => {})'].join('\n') }
const N = result => ({ ...NF, result }), H = result => ({ ...HF, result }), M = result => ({ ...MF, result })
const H_RUNS = { pass: res(0, null, cnt(1, 0, 0), "  ok   SECRET it's"), fail: res(1, null, cnt(0, 1, 0), "  FAIL SECRET it's\n       SECRETOUT"),
  skip: res(0, null, cnt(0, 0, 1), "  skip SECRET it's (no (linux))"), other: res(0, null, cnt(1, 0, 0), '  ok   other') }
const C = e => ({ id: 'AC1', status: 'MET', evidence: e })
const unmet = (e, where) => ({ id: 'AC1', status: 'UNMET', evidence: e + ' | host: UNMET, ' + where + ' failed on the host' })
const passed = (e, n = 1) => C(e + ' | host: ' + n + ' cited test(s) passed on the host')
const ok = (e, served, n = 1) => assert.deepEqual(confirm([C(e)], served), { criteria: [passed(e, n)], outcome: 'ok', code: null })
const rework = (e, where, served) => assert.deepEqual(confirm([C(e)], served), { criteria: [unmet(e, where)], outcome: 'rework', code: null })
const escalates = (code, e, served) => { // escalated criteria come back by reference
  const c = C(e), out = confirm([c], served); assert.deepEqual([out.outcome, out.code], ['escalate', code], e); assert.equal(out.criteria[0], c, e) }
const n2 = 'tests/n.test.mjs:2', n5 = 'tests/n.test.mjs:5', h2 = 'tests/h.test.mjs:2', h5 = 'tests/h.test.mjs:5'

const NAMES = ['tests/a.test.mjs', 'tests/b.mjs', 'graphs/x/t.cjs', 'lib/c.js', 'tests/a.mjs', 'a.mjs', 'b.mjs', 'tests/a.ts']
await test('citations returns the listed names cited as path:L, in first-appearance order', () => {
  assert.deepEqual(citations('see tests/a.test.mjs:12, ./tests/b.mjs:3 (graphs/x/t.cjs:7:2) and tests/a.test.mjs:12 again; lib/c.js:1000000 tests/a.test.mjs:4', NAMES),
    [{ path: 'tests/a.test.mjs', line: 12 }, { path: 'tests/b.mjs', line: 3 }, { path: 'graphs/x/t.cjs', line: 7 },
      { path: 'lib/c.js', line: 1000000 }, { path: 'tests/a.test.mjs', line: 4 }])
})

await test('citations rejects absolute, URL, query, fragment, Windows, glued, dot-segment, non-js and out-of-range tokens', () => {
  for (const s of ['/abs/tests/a.mjs:3', 'https://x.com/tests/a.mjs:3', 'https://x.com/p?f=tests/a.mjs:3', 'https://x.com/p#tests/a.mjs:3',
    'https://x.com/p?a=1&f=tests/a.mjs:3', 'C:\\x\\a.mjs:3', 'x=tests/a.mjs:3', '~/a.mjs:3', 'tests/a.mjs:01', 'tests/a.mjs:0',
    'tests/a.ts:3', 'tests/a.mjsx:3', '../a.mjs:3', 'tests/../a.mjs:3', 'a/./b.mjs:3', '././a.mjs:3', 'tests//a.mjs:3',
    'tests/a.mjs:1000001', 'tests/a.mjs:12345678', 'tests/z.mjs:3', 'xa.mjs:3', 'üa.mjs:3']) assert.deepEqual(citations(s, NAMES), [], s)
  assert.deepEqual(citations('tests/a.mjs:3'), [], 'no names, no citations')
})

await test('every export returns its empty result for non-string or non-array input', () => {
  for (const x of [null, undefined, 0, {}, []]) {
    assert.doesNotThrow(() => {
      assert.deepEqual(citations(x, NAMES), [])
      assert.deepEqual(acceptanceTargets(x, NAMES), { unmatched: false, tests: [] })
      assert.equal(mentionsJs(x), false)
      assert.equal(testKind(x, 'import "node:test"'), null)
      assert.equal(testKind('tests/a.test.mjs', x), null)
      assert.equal(isTestFile(x), false)
      assert.equal(harnessName(x), null)
      assert.equal(harnessStatus(x, 'a'), null)
      assert.equal(harnessStatus('  ok   a', x), null)
    }, String(x))
  }
  for (const [a, b] of [[null, 0], [{}, undefined], [undefined, null]]) assert.deepEqual(confirm(a, b), { criteria: [], outcome: 'ok', code: null })
})

await test('testKind classifies node, harness, mixed and neither', () => {
  const t = 'tests/a.test.mjs', nodeImport = "import { test } from 'node:test'", harnessImport = "import { test } from '../scripts/workflow-harness.mjs'"
  for (const [path, source, kind] of [[t, nodeImport, 'node'], [t, 'const { test } = require("node:test")', 'node'],
    [t, harnessImport, 'harness'], ['graphs/dev/tests/a.test.mjs', "import { test } from '../../../scripts/workflow-harness.mjs'", 'harness'],
    [t, "await import('../scripts/workflow-harness.mjs')", 'harness'], [t, nodeImport + '\n' + harnessImport, 'mixed'],
    [t, "import x from './scripts/workflow-harness.mjs'", null], [t, "import x from 'node:testing'", null],
    [t, "import x from '../scripts/workflow-harness.mjs\"", null], [t, 'const x = 1', null],
    [t, "// import { test } from 'node:test'", 'node'],
    // Whitespace (a space, a tab, a newline) between import or require and its parenthesis is the same call.
    [t, "const { test } = await import ('node:test')", 'node'], [t, 'const { test } = require\t("node:test")', 'node'],
    [t, "await import\n('../scripts/workflow-harness.mjs')", 'harness'], [t, "require ( '../scripts/workflow-harness.mjs' )", 'harness'],
    [t, "importx('node:test')", null], [t, "my_require ('node:test')", null],
    // A method or property named require or import is not an import, with or without the space.
    [t, nodeImport + "\nfixture.require ('../scripts/workflow-harness.mjs')", 'node'], [t, nodeImport + "\nfixture.require('../scripts/workflow-harness.mjs')", 'node'],
    [t, "loader.import('node:test')", null], [t, "$require('node:test')", null], [t, "x = require('node:test')", 'node'],
    [t, "(require('node:test'))", 'node'], [t, "!import('../scripts/workflow-harness.mjs')", 'harness']]) assert.equal(testKind(path, source), kind, source)
})

await test('testKind is vitest only for a file importing neither node:test nor the harness', () => {
  const t = 'src/__tests__/a.test.js', v = "import { describe, it, expect, vi } from 'vitest'"
  const nodeImport = "import { test } from 'node:test'", harnessImport = "import { test } from '../scripts/workflow-harness.mjs'"
  for (const [path, source, kind] of [[t, v, 'vitest'], [t, "import { it } from \"vitest\"", 'vitest'],
    [t, "const { it } = require('vitest')", 'vitest'], [t, "const v = await import('vitest')", 'vitest'],
    [t, "const { it } = await import ('vitest')", 'vitest'], [t, "const { it } = require  (\n  'vitest')", 'vitest'],
    [t, "reimport ('vitest')", null], [t, "mod.import ('vitest')", null], [t, "ctx.require('vitest')", null],
    // node:test or the harness decides: such a file runs under node exactly as before vitest support (a harness test
    // that writes a vitest fixture as a string stays a harness test). A vitest file mis-read this way finds no
    // declaration event under node and escalates.
    [t, v + '\n' + nodeImport, 'node'], ['tests/a.test.mjs', v + '\n' + harnessImport, 'harness'],
    ['tests/a.test.mjs', v + '\n' + nodeImport + '\n' + harnessImport, 'mixed'],
    // Lookalikes are not vitest: a config import, a scoped or suffixed package, a comment-free string.
    [t, "import { defineConfig } from 'vitest/config'", null], [t, "import x from '@vitest/expect'", null],
    [t, "import x from 'vitest-mock'", null], [t, "const s = 'vitest'", null]]) assert.equal(testKind(path, source), kind, source)
})

await test('every PandaStack test file that mentions vitest keeps its node:test or harness kind', () => {
  const root = fileURLToPath(new URL('..', import.meta.url)) // a filesystem path: a space stays a space, never %20
  const files = ['acceptance/ci-optimizer/co-01-discover.test.mjs', 'tests/dev-host-accept-cite.test.mjs', 'tests/dev-host-accept-files.test.mjs',
    'tests/dev-host-accept-run.test.mjs', 'tests/dev-host-accept-vitest.test.mjs', 'tests/dev-native-accept.test.mjs']
  for (const f of files) {
    const source = readFileSync(join(root, f), 'utf8')
    assert.ok(/['"]vitest['"]/.test(source), f + ' still mentions vitest')
    assert.ok(['node', 'harness', 'mixed'].includes(testKind(f, source)), f + ': ' + testKind(f, source))
  }
})

await test('isTestFile accepts the js test shapes of node --test, jest, vitest, mocha, jasmine and playwright', () => {
  for (const p of ['tests/a.test.mjs', 'test/a.mjs', 'a-test.js', 'x_test.cjs', 'test-a.cjs', 'test.js', 'tests/test/x.js',
    'tests/greet.spec.mjs', 'a.pg.test.js', 'src/__tests__/greet.mjs', 'src/__tests__/helpers/world.js', 'tests/a.mjs',
    'client/tests/ic01/T01-settings.acceptance.js', 'login.e2e.cjs', 'e2e/login.js', 'spec/a.js', 'userSpec.js', 'LoginTest.mjs',
    'test_a.js', 'spec-helper.js', 'tests.js', 'a.tests.mjs', 'acceptance/phase1/p1-08-binary.cases.mjs', 'acceptance/platform.mjs',
    // An acronym or nothing before Test/Spec: the auditor prose says "ends in Test or Spec".
    'src/APITest.mjs', 'UITest.mjs', 'src/HTTPSpec.js', 'lib/JSONTest.cjs', 'Spec.js', 'Test.mjs', 'src/UnitTests.js',
    'packages/chart.js/test/foo.test.mjs', 'tests/config.js.test.mjs']) assert.equal(isTestFile(p), true, p)
  for (const p of ['latest.mjs', 'contest.mjs', 'a.test.ts', 'a.spec.tsx', '.test.mjs', 'test/a.json', 'tests/a.test.mjs.bak', 'src/a.js',
    'manifest.js', 'spectrum.mjs', 'testing.js', 'attest.js', 'src/protest-helper.js', 'src/latest/a.js', 'contests/a.js',
    'test_a.py', 'a_test.go', 'src/__tests__/a.ts', 'specimen/a.js', 'src/showcases.js', 'src/acceptances/a.js',
    'src/apitest.mjs', 'src/Testing.js', 'src/SpecHelper.js', 'src/ContestX.js', 'src/aTest.json', 'src/aTest.ts', 'src/Protest.js',
    'packages/chart.js']) assert.equal(isTestFile(p), false, p)
})

await test('isTestFile accepts every shape the table lists, for every extension', () => {
  const { extensions, separators, suffixWords, prefixWords, camelWords, directories } = TEST_SHAPES
  for (const ext of extensions) {
    const at = (dir, stem) => (dir ? dir + '/' : '') + stem + '.' + ext
    for (const s of ['', 's']) {
      for (const sep of separators) {
        for (const w of suffixWords) assert.equal(isTestFile(at('src', 'login' + sep + w + s)), true, at('src', 'login' + sep + w + s))
        for (const w of prefixWords) assert.equal(isTestFile(at('src', w + s + sep + 'login')), true, at('src', w + s + sep + 'login'))
      }
      for (const w of prefixWords) assert.equal(isTestFile(at('src', w + s)), true, at('src', w + s))
      for (const w of camelWords) for (const stem of ['API' + w + s, 'login' + w + s, 'x9' + w + s, w + s]) assert.equal(isTestFile(at('src', stem)), true, at('src', stem))
    }
    for (const d of directories) for (const dir of [d, 'pkg/' + d, 'pkg/' + d + '/deep']) assert.equal(isTestFile(at(dir, 'helper')), true, at(dir, 'helper'))
    // Negatives: the same words glued without a separator, lowercased camel, or inside the stem only.
    for (const w of suffixWords) assert.equal(isTestFile(at('src', 'login' + w)), false, at('src', 'login' + w))
    for (const w of prefixWords) assert.equal(isTestFile(at('src', w + 'ing')), false, at('src', w + 'ing'))
    for (const w of camelWords) assert.equal(isTestFile(at('src', w + 'Helper')), false, at('src', w + 'Helper'))
    for (const d of directories) assert.equal(isTestFile(at('src/' + d + 'x', 'helper')), false, at('src/' + d + 'x', 'helper'))
  }
  for (const ext of ['ts', 'tsx', 'mts', 'cts', 'json', 'jsx', 'mjsx']) assert.equal(isTestFile('tests/a.test.' + ext), false, ext)
})

await test('the auditor states exactly the test shapes the host uses', () => {
  const norm = s => s.replace(/\s+/g, ' ')
  const md = norm(readFileSync(new URL('../graphs/dev/agents/acceptance-auditor.md', import.meta.url), 'utf8'))
  const prose = testShapeProse()
  assert.ok(prose.startsWith('- The host counts'), prose)
  assert.ok(md.includes(norm(prose)), 'acceptance-auditor.md must contain, whitespace aside:\n' + prose)
  for (const list of Object.values(TEST_SHAPES)) for (const w of list) assert.ok(prose.includes('`' + w + '`') || prose.includes('`.' + w + '`'), w)
})

const LISTED = ['tests/a.test.mjs', 'packages/chart.js/test/foo.test.mjs', 'tests/config.js.test.mjs', 'src/APITest.mjs',
  'src/routes/[id].test.mjs', 'tests/a b.mjs', 'tests/ü.mjs', "tests/it's.test.mjs", 'tests/`q`.test.mjs', 'src/(group)/page.test.mjs',
  'x/a.test.mjs', 'a.test.mjs', 'b.test.mjs', 'ab.test.mjs', 'src/a.js', 'docs/notes.md', 'tests/data.json',
  // A suffix of a listed name that also starts cleanly there: the longer name must win.
  'b.mjs']
const met = evidence => ({ id: 'AC', status: 'MET', evidence })
const SIBLINGS = ['tests/config.js', 'tests/config.js.test.mjs', 'tests/a.test.mjs', 'tests/a.test.mjs-old.test.mjs', 'y.test.mjs',
  'tests/x y.test.mjs', 'foo.test.js', 'foo.test.js-copy.test.js', 'lib/util.js', 'lib/util.js.test.mjs', 'tests/a.test.mjs.snap',
  'foo.test.js.bak', 'x.test.js', '__snapshots__/x.test.js.snap', 'a.test.mjs', 'a.test.mjs-foo/b.js', 'foo.test.js copy']
const SIBLING_EVIDENCE = ['tests/config.js.test.mjs:2', 'tests/a.test.mjs-old.test.mjs:3', 'foo.test.js-copy.test.js:2',
  'tests/a.test.mjs:2, snapshot tests/a.test.mjs.snap', 'foo.test.js:2 kept; foo.test.js.bak is old', 'a.test.mjs-foo/b.js:3',
  '__snapshots__/x.test.js.snap updated; x.test.js:3', 'tests/config.js passes', 'tests/a.test.mjs.orig', 'x.test.js.snap.old',
  'foo.test.js copy is stale']
const targets = (...evidence) => acceptanceTargets(evidence.map(met), LISTED)

const RESOLVES = [
    ['src/routes/[id].test.mjs:4', ['src/routes/[id].test.mjs']], ['tests/a b.mjs:4', ['tests/a b.mjs']], ['tests/ü.mjs:4', ['tests/ü.mjs']],
    ["tests/it's.test.mjs:2", ["tests/it's.test.mjs"]], ['tests/`q`.test.mjs:2', ['tests/`q`.test.mjs']],
    ['src/(group)/page.test.mjs:2', ['src/(group)/page.test.mjs']], ['`tests/a b.mjs:4`', ['tests/a b.mjs']], ['"tests/ü.mjs:4"', ['tests/ü.mjs']],
    ["'src/routes/[id].test.mjs:4' passes", ['src/routes/[id].test.mjs']], ['(tests/a b.mjs:4)', ['tests/a b.mjs']],
    ['x/a.test.mjs:2', ['x/a.test.mjs']], ['a.test.mjs:2', ['a.test.mjs']], ['ab.test.mjs:2', ['ab.test.mjs']], ['b.test.mjs:2', ['b.test.mjs']],
    ['./tests/a.test.mjs:2 then tests/a.test.mjs:9', ['tests/a.test.mjs']], ['packages/chart.js/test/foo.test.mjs:2', ['packages/chart.js/test/foo.test.mjs']],
    ['tests/config.js.test.mjs:2', ['tests/config.js.test.mjs']], ['src/APITest.mjs:5', ['src/APITest.mjs']], ['tests/a.test.mjs:2.', ['tests/a.test.mjs']],
    ['tests/a.test.mjs:2 (src/a.js:3, docs/notes.md:4, chart.js)', ['tests/a.test.mjs']], ['src/a.js:3 is called', []],
    ['pkg/a_test.go:3 passes', []], ['inert fixture assertion', []], ['tests/a.test.mjs:2|tests/a b.mjs:3', ['tests/a.test.mjs', 'tests/a b.mjs']],
]
await test('acceptanceTargets resolves each path:L to the git-listed name, whatever characters it holds', () => {
  for (const [evidence, tests] of RESOLVES) assert.deepEqual(targets(evidence), { unmatched: false, tests }, evidence)
})

const ESCALATES = [
    // R1: a .js/.mjs/.cjs path:L that resolves to no listed name, test-shaped or not.
    'tests/missing.test.mjs:2', 'src/missing.js:3', 'tests/b.test.mjs:2', 'zab.test.mjs:2', 'ütests/a.test.mjs:2', 'src/routes/[idx].test.mjs:4',
    '../tests/a.test.mjs:2', 'tests/../tests/a.test.mjs:2', '~/tests/a.test.mjs:2', '/abs/tests/a.test.mjs:2', 'https://h.io/tests/a.test.mjs:2',
    'x=tests/a.test.mjs:2', 'AC1:tests/a.test.mjs:2', 'p?f=tests/a.test.mjs:2', 'p#tests/a.test.mjs:2', 'tests\\a.test.mjs:2',
    'tests/a.test.mjs-src/a.js:3', 'a.test.mjs-foo/b.js:3', 'tests/a.test.mjs:2 and tests/other.test.mjs:4',
    // R2: a listed test file named without a valid :L, in any characters.
    'tests/a.test.mjs passes', '`tests/a b.mjs` passes', 'src/routes/[id].test.mjs', '"tests/ü.mjs"', 'tests/a.test.mjs.bak',
    'tests/a.test.mjs:0', 'tests/a.test.mjs:12345678', 'see src/APITest.mjs',
    // R3: an unlisted test-shaped name without :L.
    'tests/missing.test.mjs passes', 'tests/zz.spec.js was added',
]
await test('acceptanceTargets escalates a cited path git does not list and any test file named without :L', () => {
  for (const evidence of ESCALATES) assert.equal(targets(evidence).unmatched, true, evidence)
})

await test('acceptanceTargets checks each MET on its own and reads only MET criteria with string evidence', () => {
  assert.equal(targets('tests/a.test.mjs:2', 'tests/a.test.mjs passes').unmatched, true)
  assert.deepEqual(targets('tests/a.test.mjs:2', 'src/APITest.mjs:5', 'tests/a.test.mjs:7'),
    { unmatched: false, tests: ['tests/a.test.mjs', 'src/APITest.mjs'] })
  assert.deepEqual(acceptanceTargets([{ status: 'UNMET', evidence: 'tests/b.test.mjs' }, { status: 'MET', evidence: 3 }, null, 'x'], LISTED),
    { unmatched: false, tests: [] })
  assert.deepEqual(acceptanceTargets([met('tests/a.test.mjs:2')], new Set(LISTED)), { unmatched: false, tests: ['tests/a.test.mjs'] })
  assert.equal(acceptanceTargets([met('tests/a.test.mjs:2')], null).unmatched, true, 'nothing listed: nothing resolves')
})

await test('confirm resolves citations against every listed name before keeping the served ones', () => {
  const abs = '/abs/repo/tests/x.mjs'
  const served = [{ path: 'tests/x.mjs', abs, kind: 'node', source: "import test from 'node:test'\ntest('x', () => {})\n",
    result: { code: 0, events: [{ type: 'pass', file: abs, line: 2, nesting: 0, skip: false, todo: false }], counts: null, stdout: '' } }]
  const crit = [{ id: 'AC1', status: 'MET', evidence: 'src/a tests/x.mjs:2' }]
  // Against the served names alone the citation reads as tests/x.mjs:2; with the listed longer name it cites that file.
  assert.equal(confirm(crit, served).criteria[0].evidence.endsWith('passed on the host'), true)
  assert.deepEqual(confirm(crit, served, ['src/a tests/x.mjs', 'tests/x.mjs']), { criteria: crit, outcome: 'ok', code: null })
  // A listed name of another extension consumes the citation, as acceptanceTargets reads it: nothing to judge.
  const glued = [{ id: 'AC1', status: 'MET', evidence: 'tests/x.mjs:2.txt' }], listed = ['tests/x.mjs:2.txt', 'tests/x.mjs']
  assert.deepEqual(acceptanceTargets(glued, listed), { unmatched: false, tests: [] })
  assert.deepEqual(confirm(glued, served, listed), { criteria: glued, outcome: 'ok', code: null })
})

await test('acceptanceTargets: a listed name inside a longer listed name is consumed by it, as prefix or suffix', () => {
  const listed = SIBLINGS
  const at = (...evidence) => acceptanceTargets(evidence.map(met), listed)
  for (const [evidence, tests] of [
    ['tests/config.js.test.mjs:2', ['tests/config.js.test.mjs']], ['tests/a.test.mjs-old.test.mjs:3', ['tests/a.test.mjs-old.test.mjs']],
    ['tests/x y.test.mjs:2', ['tests/x y.test.mjs']], ['foo.test.js-copy.test.js:2', ['foo.test.js-copy.test.js']],
    ['lib/util.js.test.mjs:4 covers lib/util.js:9', ['lib/util.js.test.mjs']],
    ['tests/a.test.mjs:2 and tests/a.test.mjs-old.test.mjs:3', ['tests/a.test.mjs', 'tests/a.test.mjs-old.test.mjs']],
    ['y.test.mjs:1', ['y.test.mjs']],
    // A longer listed name of any extension consumes the test name inside it: a snapshot, a backup, a directory.
    ['tests/a.test.mjs:2, snapshot tests/a.test.mjs.snap', ['tests/a.test.mjs']], ['tests/a.test.mjs.snap', []],
    ['foo.test.js:2 kept; foo.test.js.bak is old', ['foo.test.js']], ['__snapshots__/x.test.js.snap updated; x.test.js:3', ['x.test.js']],
    ['a.test.mjs-foo/b.js:3', []], ['`tests/a.test.mjs.snap`, tests/a.test.mjs:2', ['tests/a.test.mjs']],
  ]) assert.deepEqual(at(evidence), { unmatched: false, tests }, evidence)
  // The shorter name on its own is still a mention of its own, and needs :L.
  for (const evidence of ['tests/config.js passes', 'tests/config.js.test.mjs:2 and tests/config.js', 'foo.test.js was run',
    'tests/a.test.mjs-old.test.mjs passes', '`y.test.mjs`',
    // An unlisted longer name consumes nothing: the test name inside it still needs :L.
    'tests/a.test.mjs.orig', 'foo.test.js.bak2', 'tests/a.test.mjs.snapshot', 'x.test.js.snap.old',
    // A listed name holding whitespace never consumes: the test name inside it still needs :L.
    'foo.test.js copy is stale']) {
    assert.equal(at(evidence).unmatched, true, evidence)
  }
})

await test('resolving against only the names citationCandidates asks git about gives the full listing\'s answer', () => {
  // A name the generator misses would be the fail-open direction: R2 would stop seeing a bare listed test.
  const rows = [...RESOLVES.map(([evidence]) => [evidence, LISTED]), ...ESCALATES.map(evidence => [evidence, LISTED]),
    ...SIBLING_EVIDENCE.map(evidence => [evidence, SIBLINGS])]
  for (const [evidence, listed] of rows) {
    const asked = new Set(citationCandidates([met(evidence)]))
    assert.deepEqual(acceptanceTargets([met(evidence)], listed.filter(n => asked.has(n))), acceptanceTargets([met(evidence)], listed), evidence)
  }
})

await test('citationCandidates lists every clean-start name ending at a .js/.mjs/.cjs ending, so git is asked only for those', () => {
  const got = citationCandidates([met('see src/routes/[id].test.mjs:4, `tests/a b.mjs` and ./lib/x.js; /abs/y.js ../z.js a/./b.js'),
    { status: 'UNMET', evidence: 'u/unmet.js:1' }, met(3), null])
  for (const name of ['src/routes/[id].test.mjs', 'tests/a b.mjs', 'b.mjs', 'lib/x.js']) assert.ok(got.includes(name), name)
  for (const name of ['/abs/y.js', 'abs/y.js', '../z.js', 'z.js', 'a/./b.js', './lib/x.js', 'u/unmet.js', 'routes/[id].test.mjs', '[id].test.mjs']) {
    assert.ok(!got.includes(name), name)
  }
  assert.equal(new Set(got).size, got.length, 'each name once')
  assert.deepEqual(citationCandidates([met('no paths here')]), [])
  assert.deepEqual(citationCandidates(null), [])
  // Bounded: names reach back at most 1024 bytes (macOS PATH_MAX); a longer cited name resolves to nothing and escalates.
  // Two stops here: the JS ending and the end of its `:1` tail.
  const long = citationCandidates([met(('word '.repeat(2000)) + 'x.js:1')])
  assert.ok(long.length <= 410 && long.every(n => n.length <= 1024), String(long.length))
})

await test('citationCandidates refuses HOST_ACCEPT_TOO_MANY, fast, when the evidence could name too many paths', () => {
  const tooMany = { message: /^Host acceptance refused/, code: 'HOST_ACCEPT_TOO_MANY' }
  const started = Date.now()
  // 257 JS endings, and 200 distinct endings each with ~200 clean starts (over 4 MiB of names).
  assert.throws(() => citationCandidates([met(Array.from({ length: 257 }, (_, i) => 'a' + i + '.js').join(' '))]), tooMany)
  assert.throws(() => citationCandidates([met(Array.from({ length: 200 }, (_, i) => 'w '.repeat(300) + 'a' + i + '.js').join(' '))]), tooMany)
  assert.ok(Date.now() - started < 2000, 'bounded work: ' + (Date.now() - started) + ' ms')
  // The cap counts endings across all MET criteria, never per criterion only.
  assert.throws(() => citationCandidates(Array.from({ length: 257 }, (_, i) => met('a' + i + '.js'))), tooMany)
  assert.equal(citationCandidates(Array.from({ length: 256 }, (_, i) => met('a' + i + '.js'))).length, 256)
})

await test('mentionsJs is true only when evidence holds a .js, .mjs or .cjs ending', () => {
  for (const s of ['src/a.js:3', 'tests/a b.mjs', 'x.cjs.', '[id].test.mjs']) assert.equal(mentionsJs(s), true, s)
  for (const s of ['inert', 'a.json', 'a.jsx', 'tests/a.ts:3', 'a_test.go:3', 'pkg.mjsx']) assert.equal(mentionsJs(s), false, s)
})

await test('harnessName returns literal names and null for non-literals', () => {
  for (const [line, name] of [["await test('a b', () => {})", 'a b'], ['  test("q\\"r", f)', 'q"r'], ["await test('it\\'s', () => {", "it's"],
    ['await test(`plain`, f)', 'plain'], ["await test('', f)", ''], ["await test('a',", 'a'], ["retest('a', f)", null], ["// test('a', f)", null],
    ["await test('a' + 'b', f)", null], ['await test(`x ${y}`, f)', null], ["await test('a\\x', f)", null], ['await test(name, f)', null],
    ["await test('a\\nb', f)", null]]) assert.equal(harnessName(line), name, line)
})

await test('harnessStatus reads exact harness lines with fail over skip over pass', () => {
  for (const [stdout, name, status] of [['  ok   a', 'a', 'pass'], ['  ok   a\n  FAIL a\n       msg', 'a', 'fail'], ['  skip a (b (c))', 'a', 'skip'],
    ['  ok   a\n  skip a (r)', 'a', 'skip'], ['  skip ab (x)\n  ok   a', 'a', 'pass'], ['  ok   ab\n  FAIL ab', 'a', null], [' ok   a', 'a', null],
    ['  ok   a', 'a b', null], ['  skip a (b', 'a', null], ['', 'a', null]]) assert.equal(harnessStatus(stdout, name), status, stdout)
})

await test('confirm judges node:test citations that pass, fail, skip or are todo', () => {
  ok(n2, [N(res(0, [pass(2)]))])
  ok(n2 + ' tests/n.test.mjs:3', [N(res(0, [pass(2)]))]) // assertion line 3 matches nothing and is ignored
  ok(n2 + ' ' + n5, [N(res(0, [pass(2), pass(5)]))], 2)
  rework(n5, n5, [N(res(1, [fail(5)]))])
  escalates('HOST_ACCEPT_SKIPPED', 'tests/n.test.mjs:6', [N(res(0, [ev(N_ABS, 6, 'pass', true)]))]) // F5
  escalates('HOST_ACCEPT_SKIPPED', 'tests/n.test.mjs:7', [N(res(0, [ev(N_ABS, 7, 'fail', false, true)]))]) // F3
  escalates('HOST_ACCEPT_SKIPPED', 'tests/n.test.mjs:8', [N(res(0, [ev(N_ABS, 8, 'fail', true)]))]) // F4
})

await test('confirm does not fail a file for F3 todo or F4 skip events', () => {
  ok(n2, [N(res(0, [pass(2), ev(N_ABS, 7, 'fail', false, true), ev(N_ABS, 8, 'fail', true)]))]) // F3, F4
})

await test('confirm judges a vitest file by its events alone; not collected, no result or a missing line never passes', () => {
  const V_ABS = '/abs/repo/server/src/__tests__/v.test.js', v2 = 'server/src/__tests__/v.test.js:2'
  const V = result => ({ path: 'server/src/__tests__/v.test.js', abs: V_ABS, kind: 'vitest', result, source: ["import { it, test } from 'vitest'",
    "test('p', () => {})", "it('q', () => {})"].join('\n') })
  const vev = (line, type, skip = false, todo = false) => ev(V_ABS, line, type, skip, todo)
  ok(v2, [V(res(0, [vev(2, 'pass'), vev(3, 'pass')]))])
  rework(v2, v2, [V(res(1, [vev(2, 'fail')]))])
  rework(v2, 'server/src/__tests__/v.test.js', [V(res(1, [vev(2, 'pass'), vev(3, 'fail')]))]) // another test failed
  escalates('HOST_ACCEPT_SKIPPED', v2, [V(res(0, [vev(2, 'pass', true)]))])
  escalates('HOST_ACCEPT_SKIPPED', v2, [V(res(0, [vev(2, 'pass', false, true)]))])
  escalates('HOST_ACCEPT_NOT_COLLECTED', v2, [V({ ...res(1, null), error: 'HOST_ACCEPT_NOT_COLLECTED' })])
  escalates('HOST_ACCEPT_NO_RESULT', v2, [V({ ...res(1, null), error: 'HOST_ACCEPT_NO_RESULT' })])
  escalates('HOST_ACCEPT_NO_RESULT', v2, [V(res(0, null))]) // events missing: never read as an empty pass
  escalates('HOST_ACCEPT_NO_RESULT', v2, [V({ path: V_ABS, code: null, events: null, counts: null, stdout: '', error: 'HOST_ACCEPT_CHILD' })])
  // No event at the cited line: unmatched, never the harness-name fallback even when stdout looks like a harness pass.
  escalates('HOST_ACCEPT_UNMATCHED', v2, [V(res(0, [vev(3, 'pass')], null, "  ok   p"))])
  // NOT_COLLECTED is only a vitest result; on a node file it is an unreadable result.
  escalates('HOST_ACCEPT_NO_RESULT', n2, [N({ ...res(1, null), error: 'HOST_ACCEPT_NOT_COLLECTED' })])
})

await test('confirm: every cited test file needs its own matched declaration; a pass elsewhere never covers it', () => {
  const V_ABS = '/abs/repo/server/src/__tests__/v.test.js', v3 = 'server/src/__tests__/v.test.js:3'
  const V = result => ({ path: 'server/src/__tests__/v.test.js', abs: V_ABS, kind: 'vitest', result, source: ["import { it } from 'vitest'",
    "it('p', () => {})", '  expect(1).toBe(1)'].join('\n') })
  // A vitest file collected and passing, cited only at a line with no event, beside a passing node declaration.
  escalates('HOST_ACCEPT_UNMATCHED', n2 + ' ' + v3, [N(res(0, [pass(2)])), V(res(0, [ev(V_ABS, 2, 'pass')]))])
  // The same for every kind: a node file cited only at an assertion line, a harness file at a non-literal line.
  escalates('HOST_ACCEPT_UNMATCHED', h2 + ' tests/n.test.mjs:3', [N(res(0, [pass(2)])), H(H_RUNS.pass)])
  escalates('HOST_ACCEPT_UNMATCHED', n2 + ' tests/h.test.mjs:3', [N(res(0, [pass(2)])), H(H_RUNS.pass)])
  // Even when the confirmed file fails: an unconfirmable citation escalates rather than starting a rework.
  escalates('HOST_ACCEPT_UNMATCHED', n5 + ' ' + v3, [N(res(1, [fail(5)])), V(res(0, [ev(V_ABS, 2, 'pass')]))])
  // Assertion lines still ride along with a matched declaration in the same file.
  ok(n2 + ' tests/n.test.mjs:3 ' + 'server/src/__tests__/v.test.js:2 ' + v3, [N(res(0, [pass(2)])), V(res(0, [ev(V_ABS, 2, 'pass')]))], 2)
})

await test('confirm: every cited declaration needs its own result; a pass beside it never covers one that did not run', () => {
  // A declaration registered only under a flag the host child never sets has no event. Node and vitest alike.
  const flagged = (kind, path, abs, head) => ({ path, abs, kind, source: [head, "test('always', () => {", '  assert.equal(1, 1)', '})',
    "if (process.env.INTEGRATION) test('flagged', () => {})", "INTEGRATION && it('also', () => {})", "it.each([1, 2])('e %i', n => {})",
    'test.skipIf(!process.env.X)(\'gated\', () => {})', "  await test('h', () => {})"].join('\n') })
  const V_ABS = '/abs/repo/server/src/__tests__/f.test.js'
  for (const [entry, abs] of [[flagged('node', 'tests/f.test.mjs', '/abs/repo/tests/f.test.mjs', "import { test } from 'node:test'"), '/abs/repo/tests/f.test.mjs'],
    [flagged('vitest', 'server/src/__tests__/f.test.js', V_ABS, "import { test, it } from 'vitest'"), V_ABS]]) {
    const at = L => entry.path + ':' + L, served = events => [{ ...entry, result: res(0, events.map(L => ev(abs, L, 'pass'))) }]
    // The control: the passing declaration and its assertion line.
    ok(at(2) + ' ' + at(3), served([2]))
    for (const L of [5, 6, 7, 8, 9]) {
      escalates('HOST_ACCEPT_UNMATCHED', at(2) + ' ' + at(L), served([2])) // cited, never ran
      ok(at(2) + ' ' + at(L), served([2, L]), 2) // cited and ran
    }
  }
  // A harness declaration with a non-literal name cannot be confirmed, so citing it beside a confirmed one escalates.
  escalates('HOST_ACCEPT_UNMATCHED', h2 + ' ' + h5, [H(H_RUNS.pass)])
})

await test('confirm: every declaration form needs its own result; an unmatched line rides only as an assertion in a test that ran', () => {
  const ABS = '/abs/repo/tests/w.test.mjs', at = L => 'tests/w.test.mjs:' + L
  const src = ["import { test as nt, describe, it } from 'node:test'", // 1
    "test('p', () => {", '  assert.equal(1, 1)', '})', // 2-4
    "test('outer', async t => {", "  await t.test('sub', () => {})", '})', // 5-7
    "nt('alias', () => {})", "describe('d', () => {})", "suite('s', () => {})", "bench('b', () => {})", // 8-11
    "check('wrapped', () => {})", "const { test: dt } = require('node:test')", "dt(name, () => {})", // 12-14
    "if (process.env.X) test('gated', () => {", '  assert.ok(gated())', '  expect(gated()).toBe(1)', '})', // 15-18
    '  const r = run()', '  assert.match(s, /x/.test(s) ? /a/ : /b/)', "  expect('lit').toBe('lit')", // 19-21
    "  assert.equal(cmd, 'go test ./...', 'it. describe(')", '  expect(RE.test(s)).toBe(true)', // 22-23
    '  expect(x).toBeNull() // the table does not honour it ...', // 24
    '  await t.test(c.name, () => assert.ok(1))', '  check(`w ${n}`, () => assert.ok(1))', // 25-26
    "import tt from 'node:test'", "test('ran', () => {})", 'tt(name, () => {', '  assert.ok(inTt())', '})', // 27-31
    "test('ran2', () => {})", 'dt(name, () => assert.ok(1))'].join('\n') // 32-33
  const W = (...lines) => [{ path: 'tests/w.test.mjs', abs: ABS, kind: 'node', source: src,
    result: res(0, lines.map(L => ev(ABS, L, 'pass'))) }]
  ok(at(2) + ' ' + at(3), W(2)) // the control: a declaration and an assertion in it
  // Each declaration form, cited unrun beside a passing declaration: escalates; and when it ran, counts.
  for (const L of [5, 6, 8, 9, 10, 11, 12, 14, 15]) {
    escalates('HOST_ACCEPT_UNMATCHED', at(2) + ' ' + at(L), W(2))
    ok(at(2) + ' ' + at(L), W(2, L), 2)
  }
  // An assertion line is judged as the test enclosing it: inside a test that never ran it escalates, whichever way
  // the assertion is spelt; inside one that ran it rides.
  for (const L of [16, 17]) {
    escalates('HOST_ACCEPT_UNMATCHED', at(2) + ' ' + at(L), W(2))
    ok(at(2) + ' ' + at(L), W(2, 15))
  }
  // An unmatched line that reads as no assertion, or also as a declaration, never rides.
  for (const L of [19, 25, 26]) escalates('HOST_ACCEPT_UNMATCHED', at(2) + ' ' + at(L), W(2, 15))
  // Aliases (a default node:test import, a destructured registrar) open tests even with a non-literal name: an
  // assertion inside one, or a one-line one, is judged by it, never by the test that ran just above it.
  for (const L of [29, 30, 33]) escalates('HOST_ACCEPT_UNMATCHED', at(2) + ' ' + at(L), W(2, 28, 32))
  ok(at(2) + ' ' + at(30), W(2, 28, 29, 32))
  // Registrar words in strings or a comment, a regex's test( and an expect with a literal are assertions: they ride.
  for (const L of [20, 21, 22, 23, 24]) ok(at(2) + ' ' + at(L), W(2, 15))
  // The enclosing test's failure or skip decides the assertion line.
  const fails = W(2), skips = W(2)
  fails[0].result.events.push(ev(ABS, 15, 'fail')); skips[0].result.events.push(ev(ABS, 15, 'pass', true))
  rework(at(2) + ' ' + at(16), at(16), fails)
  escalates('HOST_ACCEPT_SKIPPED', at(2) + ' ' + at(16), skips)
})

await test('confirm: whole-file counts confirm a template-named harness declaration only when it is provably the one test', () => {
  const one = { ...HF, source: ["import { test } from '../scripts/workflow-harness.mjs'", 'await test(`t ${x}`, () => {', '  assert.ok(true)', '})'].join('\n') }
  const O = result => ({ ...one, result }), o2 = 'tests/h.test.mjs:2'
  ok(o2, [O(res(0, null, cnt(1, 0, 0)))])
  ok(o2 + ' tests/h.test.mjs:3', [O(res(0, null, cnt(1, 0, 0)))])
  // Anything but exactly one test that passed escalates: none, two, a failure, a skip.
  for (const [code, counts] of [[0, cnt(0, 0, 0)], [0, cnt(2, 0, 0)], [1, cnt(0, 1, 0)], [1, cnt(1, 1, 0)], [0, cnt(0, 0, 1)], [0, cnt(1, 0, 1)]]) {
    escalates('HOST_ACCEPT_UNMATCHED', o2, [O(res(code, null, counts))])
  }
  // A second declaration of any widened form in the file: the count cannot say which test ran.
  for (const extra of ["await test('lit', () => {})", "check('w', () => {})", "if (X) it('i', () => {})", "await t.test('s', () => {})"]) {
    escalates('HOST_ACCEPT_UNMATCHED', o2, [{ ...one, source: one.source + '\n' + extra, result: res(0, null, cnt(1, 0, 0)) }])
  }
  // Only a harness or mixed result carries counts; a node file never falls back to them.
  escalates('HOST_ACCEPT_UNMATCHED', o2, [{ ...one, kind: 'node', result: res(0, [], cnt(1, 0, 0)) }])
})

await test('confirm judges harness name citations that pass, fail, skip or miss', () => {
  ok(h2, [H(H_RUNS.pass)])
  rework(h2, h2, [H(H_RUNS.fail)])
  escalates('HOST_ACCEPT_SKIPPED', h2, [H(H_RUNS.skip)])
  escalates('HOST_ACCEPT_UNMATCHED', h2, [H(H_RUNS.other)])
})

await test('confirm never confirms one of several declarations from whole-file counts', () => {
  // HF declares two tests, so counts cannot say that the template-named one ran.
  for (const counts of [cnt(2, 0, 0), cnt(1, 0, 0), cnt(1, 1, 0), cnt(1, 0, 1), cnt(0, 0, 0)]) {
    escalates('HOST_ACCEPT_UNMATCHED', h5, [H(res(counts.fail > 0 ? 1 : 0, null, counts))])
  }
})

await test('confirm matches mixed files by event and downgrades on exit code', () => {
  ok('tests/m.test.mjs:3', [M(res(0, [ev(M_ABS, 3, 'pass')], cnt(0, 0, 1)))])
  rework('tests/m.test.mjs:3', 'tests/m.test.mjs', [M(res(1, [ev(M_ABS, 3, 'pass')], cnt(1, 0, 0)))])
})

await test('confirm escalates unmatched citations and missing results', () => {
  for (const [e, served] of [[n2, [N(res(0, null))]], // F1
    [n2, [N(res(0, [ev('file://' + N_ABS, 2, 'pass')]))]], // F2
    ['tests/n.test.mjs:3', [N(res(1, [fail(5)]))]], [n2, [N(res(0, [{ type: 'pass', line: 2, nesting: 0, skip: false, todo: false }]))]] // F2
  ]) escalates('HOST_ACCEPT_UNMATCHED', e, served)
  const noCounts = H(res(0, null, null, "  ok   SECRET it's"))
  for (const [e, served] of [[n2, [NF]], [n2, [N(res(null, [pass(2)]))]], [h2, [noCounts]], [n5 + ' ' + h2, [N(res(1, [fail(5)])), noCounts]]]) escalates('HOST_ACCEPT_NO_RESULT', e, served)
})

await test('confirm matches only the exact cited declaration line, never the nearest earlier one', () => {
  // v2 rule: the auditor cites the declaration line in host mode. An assertion line (n:3, h:3) is not a test.
  const n3 = 'tests/n.test.mjs:3', h3 = 'tests/h.test.mjs:3'
  for (const served of [[N(res(0, [pass(2)]))], [N(res(1, [fail(2)]))]]) escalates('HOST_ACCEPT_UNMATCHED', n3, served)
  escalates('HOST_ACCEPT_UNMATCHED', h3, [H(H_RUNS.pass)])
  // Beside a matched declaration, a cited line that is no assertion (n:4 is `})`) escalates; an assertion line rides.
  escalates('HOST_ACCEPT_UNMATCHED', 'tests/n.test.mjs:4 ' + n2, [N(res(0, [pass(2)]))])
  ok(n3 + ' ' + n2, [N(res(0, [pass(2)]))])
  for (const e of ['tests/n.test.mjs:1', 'tests/n.test.mjs:9', 'tests/h.test.mjs:1', 'tests/h.test.mjs:6']) {
    escalates('HOST_ACCEPT_UNMATCHED', e, [N(res(0, [pass(2)])), H(H_RUNS.pass)])
  }
})

await test('confirm passes through criteria it cannot judge', () => {
  const served = [N(res(0, [pass(2)]))]
  for (const c of [{ id: 'A', status: 'MET', evidence: 'tests/x.test.mjs:2' }, { id: 'A', status: 'MET', evidence: 'see https://x.io/tests/n.test.mjs:2' },
    { id: 'A', status: 'UNMET', evidence: n2 }, { id: 'A', status: 'MET', evidence: 5 }, { id: 'A', status: 'MET', evidence: 'no citation' }]) {
    const out = confirm([c], served); assert.equal(out.criteria[0], c); assert.deepEqual([out.outcome, out.code], ['ok', null])
  }
  assert.deepEqual(confirm([null, 0, 'x'], served).criteria, [null, 0, 'x'])
  ok(n2, [null, 0, { path: 1 }, N(res(0, [pass(2)])), N(res(1, [fail(2)]))])
})

await test('confirm aggregates outcomes without echoing or mutating its input', () => {
  const [c5, c3, c6] = [5, 3, 6].map(L => C('tests/n.test.mjs:' + L))
  const out = confirm([c5, c3, c6], [N(res(1, [fail(5), ev(N_ABS, 6, 'pass', true)]))]) // F5 at line 6
  assert.deepEqual([out.outcome, out.code], ['escalate', 'HOST_ACCEPT_UNMATCHED'])
  assert.deepEqual(out.criteria[0], unmet(c5.evidence, n5))
  assert.equal(out.criteria[1], c3)
  assert.deepEqual(out.criteria[2], unmet(c6.evidence, 'tests/n.test.mjs'))
  const TAIL = /^ \| host: (UNMET, [\w./-]+(:\d+)? failed on the host|\d+ cited test\(s\) passed on the host)$/
  for (const [i, [c, served]] of [[C(n5), [N(res(1, [fail(5)]))]], [C(h2), [H(H_RUNS.pass)]], [C(h2), [H(H_RUNS.fail)]],
    [C(h2), [H(H_RUNS.skip)]], [C(h2), [H(H_RUNS.other)]]].entries()) {
    const got = confirm([c], served).criteria[0], tail = got.evidence.slice(c.evidence.length)
    if (i < 3) assert.match(tail, TAIL); else assert.equal(got, c)
    assert.ok(!tail.includes('SECRET') && !tail.includes('FAIL '), tail)
  }
  for (const args of [[[C(n2)], [N(res(0, [pass(2)]))]], [[C(n5)], [N(res(1, [fail(5)]))]], [[C(h2)], [H(H_RUNS.skip)]]]) {
    const copy = structuredClone(args); confirm(...args); assert.deepStrictEqual(args, copy)
  }
})

if (summary().fail) process.exitCode = 1
