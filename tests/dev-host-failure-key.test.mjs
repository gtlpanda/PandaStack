// dev-host-failure-key.test.mjs — host-verify.mjs failureKey on `go test ./...` logs.
// The QA graph (graphs/qa/workflows/harness-repair.js) treats an equal error_key as
// "failure unchanged" and escalates. Different failing Go tests, or different compile
// errors, in one package must give different keys; a rerun of the same failure must not.
import assert from 'node:assert/strict'
import { test } from '../scripts/workflow-harness.mjs'
import { failureKey } from '../graphs/dev/skills/dev/host-verify.mjs'

const REPO = '/project'
const goTestLog = (name, file, line, message, time) => [
  `--- FAIL: ${name} (${time})`,
  `    ${file}:${line}: ${message}`,
  'FAIL',
  `FAIL\texample.com/m/pkg\t${time}`,
  'FAIL',
].join('\n')
const goBuildLog = (file, line, col, message) => [
  '# example.com/m/pkg',
  `pkg/${file}:${line}:${col}: ${message}`,
  'FAIL\texample.com/m/pkg [build failed]',
  'FAIL',
].join('\n')

await test('the same go test failure keeps its key across timing changes', () => {
  assert.equal(failureKey(goTestLog('TestA', 'a_test.go', 8, 'boom', '0.00s'), REPO),
    failureKey(goTestLog('TestA', 'a_test.go', 8, 'boom', '0.31s'), REPO))
})

await test('a different failing go test in the same package gets a different key', () => {
  const before = failureKey(goTestLog('TestA', 'a_test.go', 8, 'boom', '0.00s'), REPO)
  const after = failureKey(goTestLog('TestB', 'b_test.go', 12, 'want 2, got 3', '0.00s'), REPO)
  assert.notEqual(before, after,
    'BUGHUNT-F4 error_key is identical when TestA is fixed and TestB fails in the same package')
})

await test('a different go compile error in the same package gets a different key', () => {
  const before = failureKey(goBuildLog('a.go', 3, 2, 'undefined: x'), REPO)
  const after = failureKey(goBuildLog('b.go', 9, 5, 'cannot use s (variable of type string) as int value'), REPO)
  assert.notEqual(before, after,
    'BUGHUNT-F4 error_key is identical when one compile error is replaced by another in the same package')
})
