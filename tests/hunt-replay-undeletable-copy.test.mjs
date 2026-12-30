// A step may leave a folder without write permission in its copy. That must not cost the replay its answers or its lock.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { runReplayPairs } from '../scripts/evals/hunt-replay-pair.mjs'
import { gitRead } from '../scripts/evals/hunt-replay-plan.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest

await test('a copy with a read-only folder in it is removed, and its answer and the other items are kept', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-replay-undeletable-')))
  const repo = join(root, 'repo'), state = join(root, 'state'), out = join(root, 'out')
  // The commits do not exist, so no item is stacked on another.
  const item = branch => ({ branchKey: `a${branch}`, target: { head: `${branch}`.repeat(40) }, repo: { root: repo },
    hunt: `h${branch}`, findingId: 'F1' })
  const sent = []
  let readOnly = null
  const run = async (row, side, { workspace, admit }) => {
    admit()
    sent.push(`${row.hunt}-${side}`)
    if (!readOnly) {
      readOnly = join(workspace, 'repro')
      mkdirSync(readOnly, { recursive: true })
      writeFileSync(join(readOnly, 'file'), 'left by the step')
      chmodSync(readOnly, 0o555)
    }
    return { finished: true, answered: true }
  }
  try {
    mkdirSync(repo)
    gitRead(repo, ['init', '-q'])
    let outcome
    await assert.doesNotReject(async () => {
      outcome = await runReplayPairs({ items: [item(0), item(1)], out, state, options: { maxSteps: 40 } }, run)
    }, 'BUGHUNT-F16 a read-only folder in one finished step\'s copy must not end the whole replay')
    assert.deepEqual(sent, ['h0-old', 'h0-new', 'h1-new', 'h1-old'], 'BUGHUNT-F16 every version of every item is still replayed')
    assert.deepEqual(outcome.results.map(({ old, new: next }) => [old.finished, next.finished]), [[true, true], [true, true]],
      'BUGHUNT-F16 the finished answers are kept')
    assert.equal(existsSync(join(out, 'result.json')), true, 'BUGHUNT-F16 the record is written')
    assert.deepEqual(readdirSync(join(state, 'holds')), [], 'BUGHUNT-F16 finished items are not left held')
    assert.equal(existsSync(join(state, 'lock')), false, 'BUGHUNT-F16 the lock is removed, so a later replay can start')
  } finally {
    if (readOnly && existsSync(readOnly)) chmodSync(readOnly, 0o700)
    rmSync(root, { recursive: true, force: true })
  }
})

const AS_ROOT = process.getuid?.() === 0 && 'root can remove files from a read-only folder'
await test('a copy that still cannot be removed keeps the answer it gave and ends the replay before the next item', { skip: AS_ROOT }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-replay-stuck-')))
  const repo = join(root, 'repo'), state = join(root, 'state'), out = join(root, 'out')
  const item = branch => ({ branchKey: `a${branch}`, target: { head: `${branch}`.repeat(40) }, repo: { root: repo },
    hunt: `h${branch}`, findingId: 'F1' })
  const run = async (row, side, { workspace, admit }) => {
    if (existsSync(workspace)) throw new Error('the folder is not empty')
    admit()
    mkdirSync(workspace)
    chmodSync(dirname(workspace), 0o555) // the folder around the copy, which its own clean-up does not touch
    return { finished: true, answered: true }
  }
  try {
    mkdirSync(repo)
    gitRead(repo, ['init', '-q'])
    const { results, steps } = await runReplayPairs({ items: [item(0), item(1)], out, state, options: { maxSteps: 40 } }, run)
    assert.equal(steps, 1)
    assert.equal(results[0].old.finished, true)
    assert.equal(results[0].new.finished, false)
    assert.match(results[1].skip, /^a private copy cannot be removed: /)
    assert.equal(existsSync(join(state, 'lock')), false)
  } finally {
    const work = join(state, 'lock/work')
    if (existsSync(work)) chmodSync(work, 0o700)
    rmSync(root, { recursive: true, force: true })
  }
})
