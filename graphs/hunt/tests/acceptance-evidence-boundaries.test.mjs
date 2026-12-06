import test from 'node:test'
import assert from 'node:assert/strict'
import * as evidence from '../skills/bughunt/evidence.mjs'

test('acceptance argv refuses every non-normalized or option-like path component', () => {
  for (const path of ['a\\b', 'a\0b', 'a//b', './a', 'a/./b', 'a/../b', 'a/-b', '/a']) {
    const result = evidence.acceptanceArgv('node --test', path)
    assert.equal(typeof result.error, 'string', JSON.stringify(path))
    assert.ok(result.error.length > 0)
    assert.ok(!Object.hasOwn(result, 'argv'))
  }
})

test('acceptance argv keeps a literal filename with spaces as one argument', () => {
  assert.deepEqual(evidence.acceptanceArgv("'/tools/node runner' --test", 'acceptance/a b.test.mjs'), {
    argv: ['/tools/node runner', '--test', 'acceptance/a b.test.mjs'],
  })
})

test('acceptance argv refuses comments-only commands and quoted shell operators', () => {
  for (const command of ['# no command', 'node\n--test', "node 'a;b'", "node 'a|b'", "node 'a>b'", "node '$HOME'"]) {
    const result = evidence.acceptanceArgv(command, 'acceptance/a.test.mjs')
    assert.equal(typeof result.error, 'string', command)
    assert.ok(!Object.hasOwn(result, 'argv'))
  }
})

test('acceptance classifier rejects non-plain run records', () => {
  for (const run of [new Date(), Object.assign(new Date(), { exit: 0 }), Object.create({ exit: 0 })]) {
    assert.deepEqual(evidence.acceptanceVerdictOf(run), ['ERROR', 'the acceptance test could not run at the head: no run'])
  }
})

test('acceptance classifier prioritizes capture errors over timeout and exit', () => {
  assert.deepEqual(evidence.acceptanceVerdictOf({ exit: 0, timedOut: true, error: 'incomplete receipt' }),
    ['ERROR', 'the acceptance test could not run at the head: incomplete receipt'])
  for (const exit of [undefined, null, '0', 0.5, NaN, Infinity]) {
    assert.deepEqual(evidence.acceptanceVerdictOf({ exit }), ['ERROR', 'the acceptance test could not run at the head: no exit status'])
  }
})
