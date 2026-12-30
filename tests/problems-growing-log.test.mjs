// A step of a running hunt can append to its log while the problem list reads it. That log is intact, not damaged.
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
const line = id => JSON.stringify({
  type: 'item.completed', item: { id, type: 'command_execution', command: 'pwd', exit_code: 0, aggregated_output: '/\n' },
}) + '\n'

// Pins the clock, and appends one whole event to the log right after the first read of it, as the running step would.
const hookSource = (log, appended) => `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const { openSync, readSync, writeSync, closeSync } = fs
let logFd, appended = false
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
  if (fd === logFd && !appended) {
    appended = true
    const writer = openSync(${JSON.stringify(log)}, 'a')
    writeSync(writer, ${JSON.stringify(appended)})
    closeSync(writer)
  }
  return count
}
syncBuiltinESMExports()
`

await test('tests/problems-growing-log.test.mjs — a log that grows while its hunt runs is not damaged', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-growing-log-')))
  try {
    const repo = join(root, 'repository'), state = join(repo, '.git/bughunt/sample')
    const init = spawnSync('git', ['init', '-q', '--template=', repo], { encoding: 'utf8' })
    assert.equal(init.status, 0, init.stderr)
    // The process of this test holds the lock, so the hunt runs. It has no result.json yet.
    put(join(state, 'native.lock/owner.json'), JSON.stringify({ pid: process.pid, at: new Date(now - 2 * minute).toISOString() }))
    const log = join(state, 'native/hunt-' + (now - minute), '003-hunter.jsonl')
    put(log, line('first'))
    const hook = join(root, 'hook.mjs')
    put(hook, hookSource(log, line('second')))
    const result = spawnSync(process.execPath, ['--import', hook, cli, 'problems', '--repo', repo, '--json'],
      { encoding: 'utf8', timeout: 20000, env: { ...process.env, PANDASTACK_PAPERCUT_DIR: root } })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(log, 'utf8'), line('first') + line('second'), 'the log did not grow during the read')
    const { diagnostics } = JSON.parse(result.stdout)
    assert.ok(diagnostics.some(row => row.message === 'hunt still running, open steps not counted'), 'the hunt is not seen as running')
    assert.deepEqual(diagnostics.filter(row => row.message === 'damaged protocol').map(row => row.path), [],
      'the intact log of a running step is reported as damaged because it grew during the read')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// What `command` prints for one hunt with this log: running (this process holds its lock) or ended. Right after its first read, the log
// gets the text `grow`, or is `cut` to one byte.
function outputOn(command, bytes, { running = true, grow = '', cut = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-log-end-')))
  try {
    const repo = join(root, 'repository'), state = join(repo, '.git/bughunt/sample')
    assert.equal(spawnSync('git', ['init', '-q', '--template=', repo]).status, 0)
    if (running) put(join(state, 'native.lock/owner.json'), JSON.stringify({ pid: process.pid, at: new Date(now - 2 * minute).toISOString() }))
    const log = join(state, 'native/hunt-' + (now - minute), '003-hunter.jsonl'), hook = join(root, 'hook.mjs')
    put(log, bytes)
    put(hook, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
Date.now = () => ${now}
const { openSync, readSync, truncateSync, appendFileSync } = fs
let log, done = false
fs.openSync = (path, ...rest) => { const fd = openSync(path, ...rest); if (String(path) === ${JSON.stringify(log)}) log = fd; return fd }
fs.readSync = (fd, ...rest) => { const n = readSync(fd, ...rest); if (fd === log && !done) { done = true; ${cut ? 'truncateSync(' + JSON.stringify(log) + ', 1)' : 'appendFileSync(' + JSON.stringify(log) + ', ' + JSON.stringify(grow) + ')'} } return n }
syncBuiltinESMExports()
`)
    const result = spawnSync(process.execPath, ['--import', hook, cli, command, '--repo', repo, '--json'],
      { encoding: 'utf8', timeout: 20000, env: { ...process.env, PANDASTACK_PAPERCUT_DIR: root } })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  } finally { rmSync(root, { recursive: true, force: true }) }
}
function reportOn(bytes, change = {}) {
  const { ranked, tooFewToTell, diagnostics } = outputOn('problems', bytes, change)
  const messages = diagnostics.map(row => row.message)
  assert.equal(messages.includes('hunt still running, open steps not counted'), change.running ?? true)
  return { damaged: messages.filter(message => /damaged|unreadable protocol/.test(message)),
    failures: [...ranked, ...tooFewToTell].filter(row => row.kind === 'command-failure').map(row => row.name) }
}
const failed = id => JSON.stringify({
  type: 'item.completed', item: { id, type: 'command_execution', command: 'npm test', exit_code: 1, aggregated_output: 'é' },
}) + '\n'

await test('tests/problems-growing-log.test.mjs — a line that a running step is still writing is not damage, and the lines before it count', () => {
  const next = Buffer.from(failed('second'))
  // The write can stop anywhere, also inside a character of two bytes.
  for (const end of [1, next.length - 5, next.indexOf(Buffer.from('é')) + 1]) {
    const bytes = Buffer.concat([Buffer.from(failed('first')), next.subarray(0, end)])
    assert.deepEqual(reportOn(bytes), { damaged: [], failures: ['npm exited 1'] }, 'cut after ' + end)
    assert.equal(reportOn(bytes, { running: false }).damaged.length, 1, 'nobody will finish this line: ' + end)
  }
  // A whole last line without its line break counts.
  assert.deepEqual(reportOn(failed('first').trimEnd()), { damaged: [], failures: ['npm exited 1'] })
})

await test('tests/problems-growing-log.test.mjs — a broken line before the last, a log that got shorter and one that grows after its hunt ended are still damage', () => {
  assert.deepEqual(reportOn('{"type":\n' + failed('second')), { damaged: ['damaged protocol'], failures: ['npm exited 1'] })
  assert.deepEqual(reportOn(failed('first'), { cut: true }).damaged, ['damaged protocol'])
  assert.deepEqual(reportOn(failed('first'), { grow: '{}' }), { damaged: [], failures: ['npm exited 1'] })
  // The added line break alone would leave a log that reads well.
  assert.deepEqual(reportOn(failed('first').trimEnd(), { grow: '\n', running: false }).damaged, ['damaged protocol'], 'nobody should be writing it')
})

await test('tests/problems-growing-log.test.mjs — the end of a step is not read from a log that is still growing', () => {
  const ends = [
    ['ended', { type: 'error', message: 'stream lost, reconnecting' }],
    ['declined', { type: 'turn.failed', error: { message: 'This content was flagged for possible cybersecurity risk.' } }],
  ]
  for (const [state, event] of ends) {
    const count = change => {
      const [row] = outputOn('provider-report', JSON.stringify(event) + '\n', change)
      return { [state]: row[state], unknown: row.unknown }
    }
    assert.deepEqual(count({}), { [state]: 1, unknown: 0 }, state + ', the log stands still')
    assert.deepEqual(count({ grow: '{"type":"turn.started"}\n' }), { [state]: 0, unknown: 1 }, state + ', the step goes on')
  }
})
