// dev-host-failure-key.test.mjs — host-verify.mjs failureKey on `go test ./...` logs.
// The QA graph (graphs/qa/workflows/harness-repair.js) treats an equal error_key as
// "failure unchanged" and escalates. Different failing Go tests, or different compile
// errors, in one package must give different keys; a rerun of the same failure must not.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { failureKey, runVerification } from '../graphs/dev/skills/dev/host-verify.mjs'

await test('pnpm banners with a bare checkout path stay stable outside system temp', () => {
  const key = (repo, name) => failureKey('> fixture@ test ' + repo + '\nFAIL ' + repo + '/' + name, repo)
  assert.equal(key('/work/a', 'cart'), key('/work/b', 'cart'))
  assert.notEqual(key('/work/a', 'cart'), key('/work/b', 'tax'))
})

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

await test('nested failures keep their key across new evidence, HOME, TMPDIR and run paths', async () => {
  const root = resolve(import.meta.dirname, '..')
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'key-shop-')))
  const runs = mkdtempSync(join(root, '.key-runs-'))
  try {
    const client = join(repo, 'client')
    mkdirSync(client)
    writeFileSync(join(repo, 'package.json'), '{}')
    writeFileSync(join(client, 'package.json'), JSON.stringify({ scripts: { test: 'node test.js' } }))
    const check = async name => {
      const runDir = mkdtempSync(join(runs, 'run-'))
      writeFileSync(join(client, 'test.js'), `
        const { HOME, TMPDIR } = process.env
        console.log(HOME + '/.config', TMPDIR + '/case-' + process.pid + '/fixture', 'FAIL ${name}')
        process.exitCode = 1`)
      const result = await runVerification({ root, repo, runDir, callId: 'nested', deadlineMs: Date.now() + 120000 })
      assert.equal(result.verdict, 'FAIL')
      return result.failures[0].error_key
    }
    const cart = await check('cart')
    assert.equal(await check('cart'), cart)
    assert.notEqual(await check('tax'), cart)
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(runs, { recursive: true, force: true })
  }
})

await test('both spellings of a run root normalize before the repo prefix, longest first', () => {
  const base = mkdtempSync(join(import.meta.dirname, '.roots-'))
  try {
    const run = join(base, 'alias')
    symlinkSync(base, run)
    const roots = { run, home: join(run, 'home-A'), tmp: join(run, 'tmp-B'), evidence: join(run, 'evidence-C') }
    for (const path of [roots.home, roots.tmp, roots.evidence]) mkdirSync(path)
    const expected = failureKey('<run> <home> <tmp> <evidence>', base)
    for (const paths of [Object.values(roots), Object.values(roots).map(path => realpathSync(path))]) {
      assert.equal(failureKey(paths.join(' '), base, roots), expected)
    }
  } finally { rmSync(base, { recursive: true, force: true }) }
})

if (summary().fail) process.exitCode = 1
