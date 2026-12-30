// Exercise the one-version-at-a-time replay gate, its saved holds, the private copies and stop cleanup.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { copyHunted, copyVersion } from '../scripts/evals/hunt-replay-copy.mjs'
import { runReplayPairs } from '../scripts/evals/hunt-replay-pair.mjs'
import { gitRead } from '../scripts/evals/hunt-replay-plan.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const INTAKE = fileURLToPath(new URL('../graphs/hunt/skills/bughunt/intake.mjs', import.meta.url))
const done = { finished: true, answered: true }
const REPO = fileURLToPath(new URL('..', import.meta.url))
// The commits do not exist, so no item is stacked on another.
const item = (branch, finding = 'F1') => ({ branchKey: `a${branch}`, target: { head: `${branch}`.repeat(40) }, repo: { root: REPO },
  hunt: `h${branch}`, findingId: finding })

const withFolder = fn => async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-pair-')))
  try { await fn(root) } finally { rmSync(root, { recursive: true, force: true }) }
}
// Replays `items` with a scripted answer per step and returns the outcome with the steps in the order they started.
async function replay(root, items, answer = () => done, { out = 'out', maxSteps = 40, prepare } = {}) {
  const sent = []
  const run = async (row, side, context) => {
    context.admit()
    sent.push(`${row.hunt}-${row.findingId}-${side}`)
    return await answer(row, side, context) ?? {}
  }
  const plan = { items, out: join(root, out), state: join(root, 'state'), options: { maxSteps } }
  return { ...await runReplayPairs(plan, run, prepare), sent, plan }
}
const held = root => readdirSync(join(root, 'state', 'holds'))

await test('starts one version at a time, swaps which goes first, and releases finished items', withFolder(async root => {
  let running = 0
  const slow = async (_row, _side, { workspace }) => {
    assert.equal(++running, 1, 'two versions ran at once')
    mkdirSync(workspace) // fails if the version before left its copy
    await new Promise(resolve => setTimeout(resolve, 5))
    running--
    return done
  }
  const skipped = { ...item(9), skip: 'recorded decline in hunt history' }
  const { sent, results, steps } = await replay(root, [item(0), skipped, item(1), item(2)], slow)
  assert.deepEqual(sent, ['h0-F1-old', 'h0-F1-new', 'h1-F1-new', 'h1-F1-old', 'h2-F1-old', 'h2-F1-new'])
  assert.deepEqual(results.map(({ first }) => first), ['old', null, 'new', 'old'])
  assert.deepEqual([steps, held(root)], [6, []])
}))

for (const position of [0, 1]) {
  for (const version of [1, 2]) {
    await test(`a decline of version ${version} of item ${position + 1} is saved first and never sent again`, withFolder(async root => {
      let calls = 0
      const target = item(position), items = [item(0), item(1)]
      const { sent, results } = await replay(root, [...items, item(position, 'F2')], (row, side, { decline }) => {
        if (row.hunt !== target.hunt || ++calls !== version) return done
        decline()
        const [file] = held(root)
        assert.equal(JSON.parse(readFileSync(join(root, 'state', 'holds', file))).status, 'declined')
        throw new Error('nothing after a decline can undo it')
      })
      const mine = sent.filter(step => step.startsWith(target.hunt))
      assert.equal(mine.length, version, 'no other version starts, and no other finding of the hunt')
      const row = results[position], first = row.first, second = first === 'old' ? 'new' : 'old'
      assert.equal(row[version === 1 ? first : second].declined, true)
      if (version === 1) assert.equal(row[second].skipped, 'the other version was declined')
      else assert.equal(row[first].finished, true)
      assert.equal(results[2].skip, 'declined replay in history')
      const again = await replay(root, [target], undefined, { out: 'second' })
      assert.deepEqual([again.sent, again.results[0].skip], [[], 'declined replay in history'])
    }))
  }
}

await test('an unknown answer holds the item, a known failure does not', withFolder(async root => {
  const answers = { h0: {}, h1: { answered: true }, h2: { finished: true, answered: true } }
  const { sent, results } = await replay(root, [item(0), item(1), item(2), item(0, 'F2')], ({ hunt }) => {
    if (hunt === 'h0') throw new Error('lost the log')
    return answers[hunt]
  })
  assert.deepEqual(sent, ['h0-F1-old', 'h1-F1-new', 'h2-F1-old', 'h2-F1-new'])
  assert.deepEqual([results[0].old.error, results[0].new.skipped], ['lost the log', 'the other version did not finish'])
  assert.equal(results[3].skip, 'unconfirmed replay in history')
  assert.deepEqual(held(root), ['a0.json'])
  const again = await replay(root, [item(0), item(1)], undefined, { out: 'second' })
  assert.deepEqual([again.results[0].skip, again.results[1].skip], ['unconfirmed replay in history', null])
}))

await test('a usage limit ends the run without holding anything', withFolder(async root => {
  const { sent, results } = await replay(root, [item(0), item(1)], () => ({ answered: true, endRun: 'usage limit' }))
  assert.deepEqual([sent, results[1].skip, held(root)], [['h0-F1-old'], 'usage limit', []])
}))

await test('no step is sent past the limit, twice for one version, or without admission', withFolder(async root => {
  const { sent, results } = await replay(root, [item(0), item(1)], undefined, { maxSteps: 3 })
  assert.deepEqual([sent.length, results[1].old.error, held(root)], [3, 'Replay dispatch is not permitted', []])
  const twice = await replay(root, [item(2)], (_row, _side, { admit }) => { admit() }, { out: 'twice' })
  assert.deepEqual([twice.steps, twice.results[0].old.error], [1, 'Replay dispatch is not permitted'])
  const plan = { ...twice.plan, items: [item(3)], out: join(root, 'silent') }
  assert.equal((await runReplayPairs(plan, () => done)).results[0].old.finished, false)
}))

await test('prepares once, only for work that will run, and one replay runs at a time', withFolder(async root => {
  let prepared = 0
  const prepare = ({ work }) => { prepared++; writeFileSync(join(work, 'version'), 'x') }
  await replay(root, [{ ...item(0), skip: 'held' }], undefined, { prepare })
  assert.equal(prepared, 0)
  const { plan } = await replay(root, [item(0), item(1)], undefined, { prepare, out: 'second' })
  assert.deepEqual([prepared, existsSync(join(plan.out, 'work'))], [1, false])
  await replay(root, [item(0)], async () => {
    await assert.rejects(replay(root, [item(1)], undefined, { out: 'fourth' }), /Another replay is running/)
    return done
  }, { out: 'third' })
  await assert.rejects(replay(root, [item(0)], undefined, { out: 'fifth', prepare: () => { throw new Error('no copy') } }), /no copy/)
  assert.deepEqual([existsSync(join(root, 'fifth', 'work')), existsSync(join(root, 'state', 'lock'))], [false, false])
}))

await test('a stop signal removes the copies, keeps the logs, and holds only the step it interrupted', withFolder(async root => {
  for (const [index, signal] of ['SIGINT', 'SIGTERM', 'SIGHUP'].entries()) {
    const listeners = process.listenerCount(signal)
    const outcome = await replay(root, [item(index), item(9)], (_row, _side, { workspace, logs, stopped }) => {
      mkdirSync(workspace)
      writeFileSync(join(logs, 'step.log'), 'kept')
      process.emit(signal)
      assert.equal(stopped(), true)
      return {}
    }, { out: signal })
    assert.deepEqual([outcome.signal, outcome.sent.length, outcome.results[1].skip], [signal, 1, 'stopped'])
    assert.equal(existsSync(join(outcome.plan.out, 'work')), false)
    assert.equal(readFileSync(join(outcome.plan.out, '1-old', 'step.log'), 'utf8'), 'kept')
    assert.equal(process.listenerCount(signal), listeners)
  }
  assert.deepEqual(held(root), ['a0.json', 'a1.json', 'a2.json'])
  const between = await replay(root, [item(5)], () => { process.emit('SIGINT'); return done }, { out: 'between' })
  assert.deepEqual([between.sent, between.results[0].new.skipped, held(root).length], [['h5-F1-old'], 'stopped', 3])
}))

await test('a real stop signal ends a replay process with its copies removed', withFolder(async root => {
  const pair = new URL('../scripts/evals/hunt-replay-pair.mjs', import.meta.url)
  const planned = name => JSON.stringify({ items: [item(0)], out: join(root, name), state: join(root, `state-${name}`), options: { maxSteps: 2 } })
  const during = `import { mkdirSync } from 'node:fs'
    import { runReplayPairs } from ${JSON.stringify(pair.href)}
    const { signal } = await runReplayPairs(${planned('during')}, async (item, side, { workspace, admit, stopped }) => {
      admit(); mkdirSync(workspace); process.kill(process.pid, 'SIGTERM')
      while (!stopped()) await new Promise(resolve => setTimeout(resolve, 5))
      return {}
    })
    console.log(signal)`
  const atTheEnd = `import { runReplayPairs } from ${JSON.stringify(pair.href)}
    const { signal } = await runReplayPairs(${planned('end')}, async (item, side, { admit }) => {
      admit()
      if (side === 'new') process.kill(process.pid, 'SIGTERM')
      return { finished: true }
    })
    console.log(signal)`
  for (const [name, script, holds] of [['during', during, ['a0.json']], ['end', atTheEnd, []]]) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 })
    assert.equal(child.stdout, 'SIGTERM\n', child.stderr)
    assert.equal(existsSync(join(root, name, 'work')), false)
    assert.deepEqual(readdirSync(join(root, `state-${name}`, 'holds')), holds)
  }
}))

await test('private copies serve a real intake and leave the source as it was', withFolder(async root => {
  const repo = join(root, 'source'), copy = join(root, 'copy')
  mkdirSync(join(repo, 'pkg', 'node_modules'), { recursive: true })
  mkdirSync(join(repo, 'loose', 'node_modules'), { recursive: true })
  const git = (...args) => gitRead(repo, args)
  const commit = text => {
    writeFileSync(join(repo, 'code.mjs'), `export const value = '${text}'\n`)
    git('add', 'code.mjs', 'pkg/package.json')
    git('-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', text)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'pkg', 'package.json'), '{}')
  const mergeBase = commit('base')
  commit('middle')
  const head = commit('head')
  git('reset', '-q', '--hard', mergeBase) // the hunted commit is no longer on any branch
  writeFileSync(join(repo, 'code.mjs'), 'uncommitted')
  const state = () => [readFileSync(join(repo, '.git', 'index')).toString('hex'), git('show-ref'), readFileSync(join(repo, '.git', 'config'), 'utf8'),
    readFileSync(join(repo, 'code.mjs'), 'utf8'), readdirSync(join(repo, '.git')).sort().join(), git('count-objects')]
  const before = state()
  const source = { root: repo, common: join(repo, '.git'), revision: head }
  copyHunted(source, { head, mergeBase }, copy)
  assert.deepEqual(readdirSync(copy).sort(), ['.git', 'pkg'])
  assert.equal(readlinkSync(join(copy, 'pkg', 'node_modules')), join(repo, 'pkg', 'node_modules'))
  assert.equal(existsSync(join(copy, '.git', 'objects', 'info', 'alternates')), false)
  assert.equal(gitRead(copy, ['remote']), '')
  const intake = spawnSync(process.execPath, [INTAKE, copy, '--branch', 'replay', '--base', 'replay-base'], { encoding: 'utf8' })
  assert.match(intake.stdout, /^INTAKE: OK/m, intake.stdout + intake.stderr)
  const { target, tree } = JSON.parse(readFileSync(intake.stdout.split('\n')[0], 'utf8'))
  assert.deepEqual([target.head, target.mergeBase, target.dirty], [head, mergeBase, false])
  assert.match(readFileSync(join(tree, 'code.mjs'), 'utf8'), /head/)
  copyVersion(source, join(root, 'version'))
  assert.match(readFileSync(join(root, 'version', 'code.mjs'), 'utf8'), /head/)
  assert.deepEqual(state(), before)
  assert.throws(() => copyVersion({ ...source, revision: 'f'.repeat(40) }, join(root, 'none')), /failed at git checkout/)
}))
