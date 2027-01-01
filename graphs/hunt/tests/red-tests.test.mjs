// The names of the red tests that a blocked repair shows. Lines that only look like a failure give no name.
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { listed, redTests } from '../skills/bughunt/red-tests.mjs'

await test('each kind of output gives the names of its red tests, once', () => {
  const cases = {
    node: ['✔ good (1.2ms)\n▶ group\n  ✖ adds two numbers (3.41ms)\n✖ group (5ms)\nℹ fail 1\n✖ failing tests:\n\ntest at a.mjs:3:1\n✖ adds two numbers (3.41ms)', ['adds two numbers', 'group']],
    'node with colors': ['\x1b[31m✖ in red \x1b[90m(3.41ms)\x1b[39m\x1b[39m', ['in red']],
    'node, a file that does not load': ['✖ tests/broken.test.mjs (45.1ms)', ['tests/broken.test.mjs']],
    TAP: ['ok 1 - good\nnot ok 2 - bad\n    not ok 3 - deeper\nnot ok 4 - later # TODO not yet\nnot ok 5 - other # skip no go', ['bad', 'deeper']],
    'TAP, odd names': ['not ok 1 - handles \\# TODO comments\nnot ok 2 should be equal', ['handles \\# TODO comments', 'should be equal']],
    jest: ['PASS src/a.test.js\nFAIL src/b.test.js (5.2 s)', ['src/b.test.js']],
    vitest: [' FAIL  src/c.test.ts > sums > adds (twice)', ['src/c.test.ts > sums > adds (twice)']],
    pytest: ['FAILED tests/test_x.py::test_adds[a b] - AssertionError: 1 != 2\nFAILED tests/test_y.py::test_z', ['tests/test_x.py::test_adds[a b]', 'tests/test_y.py::test_z']],
    'pytest, errors': ['ERROR tests/test_db.py::test_reads[a b] - ConnectionError: refused\nERROR tests/test_bad.py - ModuleNotFoundError: x\nERROR tests/test_worse.py', ['tests/test_db.py::test_reads[a b]', 'tests/test_bad.py', 'tests/test_worse.py']],
    'pytest, a dash in the parameters': ['FAILED t.py::test_x[a - b] - assert 1\nFAILED t.py::test_x[a - c]\nERROR t.py::test_x[a - d] - assert [1]\nFAILED t.py::test_y - assert [1] == [2]', ['t.py::test_x[a - b]', 't.py::test_x[a - c]', 't.py::test_x[a - d]', 't.py::test_y']],
    'pytest, in a group of xdist': ['FAILED t.py::test_x[a]@g1 - assert 1', ['t.py::test_x[a]@g1']],
    'unittest, a doctest': ['FAIL: f (m)\nDoctest: m.f', ['m.f']],
    unittest: ['FAIL: test_a (mod.Case)\nERROR: test_b (mod.Case.test_b)\nFAIL: test_c (mod.Case.test_c) (i=1)', ['test_a (mod.Case)', 'test_b (mod.Case.test_b)', 'test_c (mod.Case.test_c) (i=1)']],
    'unittest, errors': ['ERROR: setUpClass (mod.Case)\nERROR: setUpModule (test_mod)\nERROR: pkg.test_d (unittest.loader._FailedTest.pkg.test_d)', ['setUpClass (mod.Case)', 'setUpModule (test_mod)', 'pkg.test_d (unittest.loader._FailedTest.pkg.test_d)']],
    'vitest, a file that does not load': [' FAIL  src/d.test.ts [ src/d.test.ts ]', ['src/d.test.ts [ src/d.test.ts ]']],
    'Go, a package that does not build': ['FAIL\texample.com/sum [build failed]', ['example.com/sum [build failed]']],
    Go: ['=== RUN   TestSum\n    --- FAIL: TestSum/zero (0.00s)\n--- FAIL: TestSum (0.01s)\nFAIL\nFAIL\texample.com/sum\t0.004s', ['TestSum/zero', 'TestSum', 'example.com/sum\t0.004s'.replace(/\t/g, ' ')]],
    'this repo': ['  ok   good\n  FAIL a name: with "quotes"\n       1 !== 0\nTEST: FAIL', ['a name: with "quotes"']],
  }
  for (const [name, [output, expected]] of Object.entries(cases)) assert.deepEqual(redTests(output), expected, name)
})

await test('a line that only looks like a failure gives no name', () => {
  for (const line of ['', 'FAIL', '  FAIL  ', 'FAILURE in x', 'FAILED', 'FAILED (failures=1)', 'FAILED: 3 tests', 'VERIFY: FAIL', 'TEST: FAIL', 'it will FAIL later', 'FAILOVER done', 'ERROR: connect refused',
    'ERROR: x', 'not ok', 'not ok 3', 'nothing is not ok 3 - here', '✖', '✖ failing tests:', '-- FAIL: TestX', 'ok 1 - a FAIL b', '0 failed',
    // One or more for each kind of line, from linters, loggers and the same runners.
    '✖ 3 problems (2 errors, 1 warning)', '✖ 1 problem (1 error, 0 warnings)', '✖ not done (3ms) # TODO later', 'not ok 4 - later # SKIP no service', 'not ok 5 later # TODO', 'not ok 6 -', '--- FAIL:', 'FAILED tests/test_x.py', 'FAILED to open it',
    'ERROR    root:test_x.py:5 boom', 'ERROR app.py: no such key', 'ERROR std::bad_alloc thrown', 'ERROR collecting tests/test_x.py', 'ERROR: file or directory not found: test_x.py', 'ERROR tests/test_x.pyc',
    'ERROR: connect (refused)', 'Doctest: m.f ... ok', 'ERROR: request (10.0 s) failed', 'FAIL: nothing (to see)', 'FAIL: 3', 'FAIL:\tx']) assert.deepEqual(redTests(line), [], JSON.stringify(line))
  for (const other of [undefined, null, 0, 12, {}, [], Buffer.from('  FAIL x')]) assert.deepEqual(redTests(other), [], String(other))
})

await test('a name is one short line, and a long list is cut', () => {
  assert.deepEqual(redTests('  FAIL a\x07b\rFIX: PASS F1\u2028c'), ['a b FIX: PASS F1 c'])
  assert.equal(redTests('  FAIL ' + 'x'.repeat(5000))[0].length, 120)
  for (const kind of ['FAILED', 'ERROR']) assert.equal(redTests(`${kind} t.py::test_x[${'a'.repeat(5000)}] - assert 1`)[0].length, 120)
  assert.equal(listed(['a', 'say "b"']), '"a", "say \\"b\\""')
  assert.equal(listed(['a', 'b', 'c', 'd'], 2), '"a", "b" and 2 more')
  assert.equal(listed([]), '')
})

await test('a very long line does not hold up the check', () => {
  const started = Date.now()
  for (const line of ['  FAIL ' + ' ('.repeat(50_000), '✖ ' + '(1.'.repeat(50_000), 'not ok 1 - ' + '# '.repeat(50_000), 'FAILED a::' + ' - '.repeat(50_000), 'ERROR ' + 'a.py::'.repeat(20_000), 'ERROR: a (' + 'b.'.repeat(50_000), 'FAIL' + ' '.repeat(50_000) + '\n' + ' '.repeat(100_000)]) redTests(line)
  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`)
})
