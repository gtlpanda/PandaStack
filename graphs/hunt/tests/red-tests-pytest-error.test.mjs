// pytest reports a test whose fixture fails as ERROR, not FAILED. Such a test is red too, so it is named with the others.
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { redTests } from '../skills/bughunt/red-tests.mjs'

await test('a pytest test that ends in ERROR is named with the other red tests', () => {
  const output = `FE                                                                       [100%]
=========================== short test summary info ============================
FAILED tests/test_x.py::test_adds - assert 1 == 2
ERROR tests/test_db.py::test_reads - ConnectionError: refused
1 failed, 1 error in 0.02s
`
  assert.deepEqual(redTests(output).sort(), ['tests/test_db.py::test_reads', 'tests/test_x.py::test_adds'],
    `BUGHUNT-F2 a pytest test that ends in ERROR is not named: ${JSON.stringify(redTests(output))}`)
})
