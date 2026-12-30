// The finished commands in a running step's log are not lost without a word when the log grows during the read.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest
const cli = fileURLToPath(new URL('../scripts/pandastack.mjs', import.meta.url))
const now = Date.parse('2026-01-01T12:00:00.000Z'), minute = 60_000
const put = (path, data) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}
const line = (id, command, exit_code) => JSON.stringify({
  type: 'item.completed', item: { id, type: 'command_execution', command, exit_code, aggregated_output: 'output\n' },
}) + '\n'

// Pins the clock, and appends to the log right after the first read of it, as the running step would.
const hookSource = (log, appended) => `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const { openSync, readSync, closeSync, appendFileSync } = fs
let logFd, done = false
Date.now = () => ${now}
fs.openSync = (path, ...rest) => {
  const fd = openSync(path, ...rest)
  if (String(path) === ${JSON.stringify(log)}) logFd = fd
  return fd
}
fs.closeSync = fd => {
  if (fd === logFd) logFd = undefined
  return closeSync(fd)
}
fs.readSync = (fd, ...rest) => {
  const count = readSync(fd, ...rest)
  if (fd === logFd && !done) {
    done = true
    appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(appended)})
  }
  return count
}
syncBuiltinESMExports()
`

// The problem list of a running hunt whose one step has logged a failed command. `appended` is written during the read.
function reportOn(appended) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-growing-log-commands-')))
  try {
    const repo = join(root, 'repository'), state = join(repo, '.git/bughunt/sample')
    const init = spawnSync('git', ['init', '-q', '--template=', repo], { encoding: 'utf8' })
    assert.equal(init.status, 0, init.stderr)
    // The process of this test holds the lock, so the hunt runs. It has no result.json yet.
    put(join(state, 'native.lock/owner.json'), JSON.stringify({ pid: process.pid, at: new Date(now - 2 * minute).toISOString() }))
    const log = join(state, 'native/hunt-' + (now - minute), '003-hunter.jsonl'), hook = join(root, 'hook.mjs')
    const finished = line('first', 'npm test', 1)
    put(log, finished)
    put(hook, hookSource(log, appended))
    const result = spawnSync(process.execPath, ['--import', hook, cli, 'problems', '--repo', repo, '--json'],
      { encoding: 'utf8', timeout: 20000, env: { ...process.env, PANDASTACK_PAPERCUT_DIR: root } })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(log, 'utf8'), finished + appended, 'the log did not change as planned during the read')
    const { ranked, tooFewToTell, diagnostics } = JSON.parse(result.stdout)
    assert.ok(diagnostics.some(row => row.message === 'hunt still running, open steps not counted'), 'the hunt is not seen as running')
    return {
      failures: [...ranked, ...tooFewToTell].filter(row => row.kind === 'command-failure').map(row => row.name),
      logGaps: diagnostics.filter(row => row.path === log).map(row => row.message),
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

await test('tests/problems-growing-log-commands.test.mjs — a log that grows during the read is counted or named as a gap', () => {
  assert.deepEqual(reportOn('').failures, ['npm exited 1'], 'a log that does not grow is counted')
  const { failures, logGaps } = reportOn(line('second', 'pwd', 0))
  assert.ok(failures.includes('npm exited 1') || logGaps.length > 0,
    'the failed command in a growing log is not counted, and no record gap names the log')
})
