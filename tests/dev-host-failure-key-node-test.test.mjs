// dev-host-failure-key-node-test.test.mjs — host-verify.mjs failureKey on `node --test` logs.
// The QA graph (graphs/qa/workflows/harness-repair.js) treats an equal error_key as
// "failure unchanged" and escalates. A rerun of the same failing node test must keep
// its key even though the run's elapsed time changes.
import assert from 'node:assert/strict'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { failureKey } from '../graphs/dev/skills/dev/host-verify.mjs'

const REPO = '/project'
// Default spec-reporter output of `node --test` for one failing test.
const nodeTestLog = (testMs, totalMs) => [
  `✖ adds two numbers (${testMs}ms)`,
  '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
  '',
  '  3 !== 4',
  '',
  '      at TestContext.<anonymous> (file:///project/test/sum.test.js:5:10)',
  'ℹ tests 1',
  'ℹ suites 0',
  'ℹ pass 0',
  'ℹ fail 1',
  'ℹ cancelled 0',
  'ℹ skipped 0',
  'ℹ todo 0',
  `ℹ duration_ms ${totalMs}`,
  '',
  '✖ failing tests:',
  '',
  'test at test/sum.test.js:3:1',
  `✖ adds two numbers (${testMs}ms)`,
  '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
].join('\n')

await test('the same node --test failure keeps its key across timing changes', () => {
  assert.equal(failureKey(nodeTestLog('1.2345', '45.93'), REPO),
    failureKey(nodeTestLog('1.9876', '51.02'), REPO),
    'BUGHUNT-F7 error_key changes between reruns of the same node --test failure because duration_ms is not normalized')
})

await test('a different failing node test still gets a different key', () => {
  const other = nodeTestLog('1.2345', '45.93').replaceAll('adds two numbers', 'subtracts two numbers')
  assert.notEqual(failureKey(nodeTestLog('1.2345', '45.93'), REPO), failureKey(other, REPO))
})

await test('TAP per-test and total timing fields preserve test identity', () => {
  const key = (duration, total) => failureKey('not ok 1 - cart\n  duration_ms: ' + duration + '\n# duration_ms ' + total, REPO)
  assert.equal(key('0.0001', '98.12'), key('1', '123'))
})

if (summary().fail) process.exitCode = 1
