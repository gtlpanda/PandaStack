// Exercise serialized replay admission, package sharing, and stop cleanup.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { copyRevision, runReplayPairs } from '../scripts/evals/hunt-replay-pair.mjs'
import { gitRead } from '../scripts/evals/hunt-replay-plan.mjs'

const item = index => ({ branchKey: 'a' + index, headKey: 'b' + index, findingId: 'F1' })
const done = { finished: true, declined: false }
const fixture = t => {
  const root = mkdtempSync(join(tmpdir(), 'hunt-pair-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
const planAt = (root, items) => ({ items, out: join(root, 'out'), state: join(root, 'state'),
  options: { maxSteps: items.length * 2 } })

test('awaits each terminal status and retains declines in both orders', async t => {
  const root = fixture(t)
  const items = [item(0), item(1), item(0), item(2), item(3)]
  const started = []
  const run = (row, side, { admit }) => {
    admit()
    started.push([row.headKey, side])
    if (row.headKey === 'b0') return new Promise(resolve => setImmediate(() => resolve({ declined: true })))
    if (row.headKey === 'b3' && side === 'old') return { declined: true }
    return done
  }
  const results = await runReplayPairs(planAt(root, items), run)
  assert.deepEqual(started, [['b0', 'old'], ['b1', 'new'], ['b1', 'old'], ['b2', 'old'], ['b2', 'new'], ['b3', 'new'], ['b3', 'old']])
  assert.equal(results[0].old.declined, true)
  assert.equal(results[0].new.skipped, 'declined in paired arm')
  assert.equal(results[4].old.declined, true)
  assert.match(results[2].skip, /declined replay/)
  const next = planAt(root, [item(3), item(0)])
  next.out = join(root, 'second')
  assert.deepEqual((await runReplayPairs(next, () => assert.fail('readmitted a decline'))).map(row => row.skip),
    ['declined replay in history', 'declined replay in history'])
})

test('a first-running new arm decline blocks old and an unknown terminal blocks both further dispatches', async t => {
  const root = fixture(t)
  const started = []
  const results = await runReplayPairs(planAt(root, [item(0), item(1), item(2)]), (row, side, { admit }) => {
    admit()
    started.push([row.headKey, side])
    if (row.headKey === 'b1') return { declined: true }
    return row.headKey === 'b2' ? {} : done
  })
  assert.deepEqual(started, [['b0', 'old'], ['b0', 'new'], ['b1', 'new'], ['b2', 'old']])
  assert.equal(results[1].old.skipped, 'declined in paired arm')
  assert.equal(results[2].new.skipped, 'unknown terminal status in paired arm')
})

test('stop signals clean private work and retain logs and the interrupted admission', async t => {
  const exitCode = process.exitCode
  t.after(() => { process.exitCode = exitCode })
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const root = fixture(t)
    const plan = planAt(root, [item(0)])
    let work
    const results = await runReplayPairs(plan, (_item, side, { workspace, logs, stopped, admit }) => {
      assert.equal(side, 'old')
      admit()
      work = workspace
      mkdirSync(work)
      writeFileSync(join(logs, 'test.log'), 'retained')
      process.emit(signal)
      assert.equal(stopped(), true)
      return {}
    })
    assert.equal(results[0].new.skipped, 'unknown terminal status in paired arm')
    assert.equal(existsSync(work), false)
    assert.equal(readFileSync(join(plan.out, '1-old', 'test.log'), 'utf8'), 'retained')
    const again = { ...plan, out: join(root, 'next') }
    const held = await runReplayPairs(again, () => assert.fail('restarted interrupted work'))
    assert.match(held[0].skip, /unconfirmed replay/)
  }
})

test('one private checkout contains the pinned trees and links only installed package directories', t => {
  const root = fixture(t), repo = join(root, 'source'), copy = join(root, 'copy')
  mkdirSync(repo)
  const git = (...args) => gitRead(repo, args)
  git('init', '-q')
  mkdirSync(join(repo, 'pkg', 'node_modules'), { recursive: true })
  for (const file of ['pkg/package.json', 'code.txt']) writeFileSync(join(repo, file), 'base')
  git('add', '.')
  const commit = message => git('-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', message)
  commit('base')
  const base = git('rev-parse', 'HEAD')
  writeFileSync(join(repo, 'code.txt'), 'head')
  git('add', '.')
  commit('head')
  const head = git('rev-parse', 'HEAD')
  writeFileSync(join(repo, 'code.txt'), 'uncommitted')
  const index = readFileSync(join(repo, '.git', 'index'))
  const refs = git('show-ref')
  copyRevision({ root: repo, revision: head }, copy, { base, packages: true })
  assert.equal(readFileSync(join(copy, 'code.txt'), 'utf8'), 'head')
  assert.equal(gitRead(copy, ['show', base + ':code.txt']), 'base')
  assert.equal(readlinkSync(join(copy, 'pkg', 'node_modules')), join(repo, 'pkg', 'node_modules'))
  assert.equal(gitRead(copy, ['status', '--porcelain']), '')
  assert.equal(existsSync(join(copy, '.git', 'objects', 'info', 'alternates')), false)
  assert.deepEqual(readFileSync(join(repo, '.git', 'index')), index)
  assert.equal(git('show-ref'), refs)
  assert.equal(readFileSync(join(repo, 'code.txt'), 'utf8'), 'uncommitted')
})
