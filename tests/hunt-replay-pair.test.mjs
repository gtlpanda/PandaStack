// Exercise the one-version-at-a-time replay gate, its saved holds, the private copies and stop cleanup.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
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
const REPO = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-pair-repo-')))
gitRead(REPO, ['init', '-q'])
process.on('exit', () => rmSync(REPO, { recursive: true, force: true }))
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
const holdOf = branch => `a${branch}-${`${branch}`.repeat(40)}.json`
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

for (const version of [1, 2]) {
  await test(`version ${version} without a test ends the item, is saved at once, and leaves other hunts alone`, withFolder(async root => {
    let calls = 0
    const { sent, results } = await replay(root, [item(0), item(0, 'F2'), item(1)], (row, side, { leaveOut }) => {
      if (row.hunt !== 'h0' || ++calls !== version) return done
      leaveOut('no way in')
      assert.equal(JSON.parse(readFileSync(join(root, 'state', 'holds', holdOf(0)))).status, 'unwritten')
      return done
    })
    const [{ old, new: next }, second, other] = results, mine = version === 1 ? old : next
    assert.deepEqual([sent.length, mine.finished, mine.declined, mine.unwritten], [version + 2, false, false, 'no way in'])
    if (version === 1) assert.equal(next.skipped, 'the other version wrote no test')
    assert.deepEqual([second.skip, other.old.finished, other.new.finished], ['replay without a test in history', true, true])
    assert.deepEqual(held(root), [holdOf(0)])
  }))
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
  assert.deepEqual(held(root), [holdOf(0)])
  const again = await replay(root, [item(0), item(1)], undefined, { out: 'second' })
  assert.deepEqual([again.results[0].skip, again.results[1].skip], ['unconfirmed replay in history', null])
}))

await test('a usage limit after an answer without a test holds the item and still ends the run', withFolder(async root => {
  const { sent, results } = await replay(root, [item(0), item(1)], (row, side, { leaveOut }) => {
    leaveOut('no way in')
    return { endRun: 'usage limit' }
  })
  assert.deepEqual([sent.length, results[1].skip, held(root)], [1, 'usage limit', [holdOf(0)]])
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
  assert.deepEqual([prepared, readdirSync(plan.out).sort()], [1, ['1-new', '1-old', '2-new', '2-old', 'pairs.json', 'result.json']])
  await replay(root, [item(0)], async () => {
    await assert.rejects(replay(root, [item(1)], undefined, { out: 'fourth' }), /Another replay is running/)
    return done
  }, { out: 'third' })
  await assert.rejects(replay(root, [item(0)], undefined, { out: 'fifth', prepare: () => { throw new Error('no copy') } }), /no copy/)
  assert.equal(existsSync(join(root, 'state', 'lock')), false)
  await assert.rejects(replay(root, [item(0)], () => assert.fail('sent'), { out: 'third' }), /^Error: EEXIST/)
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
    assert.equal(existsSync(join(outcome.plan.state, 'lock')), false)
    assert.equal(readFileSync(join(outcome.plan.out, '1-old', 'step.log'), 'utf8'), 'kept')
    assert.equal(process.listenerCount(signal), listeners)
  }
  assert.deepEqual(held(root), [0, 1, 2].map(holdOf))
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
  for (const [name, script, holds] of [['during', during, [holdOf(0)]], ['end', atTheEnd, []]]) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 })
    assert.equal(child.stdout, 'SIGTERM\n', child.stderr)
    assert.equal(existsSync(join(root, `state-${name}`, 'lock')), false)
    assert.deepEqual(readdirSync(join(root, `state-${name}`, 'holds')), holds)
  }
}))

await test('a stop signal after the last look still removes the lock, and stops nothing', withFolder(async root => {
  const pair = new URL('../scripts/evals/hunt-replay-pair.mjs', import.meta.url)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const state = join(root, signal), plan = { items: [item(0)], out: join(root, `out-${signal}`), state, options: { maxSteps: 2 } }
    const script = `import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const remove = fs.rmSync
      fs.rmSync = (path, options) => {
        if (path === ${JSON.stringify(join(state, 'lock'))}) process.kill(process.pid, '${signal}')
        return remove(path, options)
      }
      syncBuiltinESMExports()
      const { runReplayPairs } = await import(${JSON.stringify(pair.href)})
      const { signal } = await runReplayPairs(${JSON.stringify(plan)}, (item, side, { admit }) => { admit(); return { finished: true, answered: true } })
      console.log(signal)`
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 })
    assert.equal(child.stdout, 'null\n', `${child.signal} ${child.stderr}`)
    assert.equal(existsSync(join(state, 'lock')), false)
    const { steps, signal: stoppedBy } = JSON.parse(readFileSync(join(plan.out, 'result.json'), 'utf8'))
    assert.deepEqual([steps, stoppedBy], [2, null])
  }
}))

await test('only a stop hides a failed preparation, and neither leaves an --out that blocks the next replay', withFolder(async root => {
  const failed = signal => () => { if (signal) process.emit(signal); throw new Error('no copy') }
  const stopped = await replay(root, [item(0)], undefined, { prepare: failed('SIGINT') })
  assert.deepEqual([stopped.signal, stopped.sent, stopped.results[0].skip], ['SIGINT', [], 'stopped'])
  await assert.rejects(replay(root, [item(0)], undefined, { prepare: failed() }), /^Error: no copy$/)
  assert.equal(existsSync(join(root, 'out')), false)
  // A real signal, which is seen only when the host next waits, that arrives while the items are looked at.
  const signalled = { ...item(0), get skip() { process.kill(process.pid, 'SIGINT'); return 'held' } }
  assert.equal((await replay(root, [signalled])).signal, 'SIGINT')
  assert.equal(existsSync(join(root, 'out')), false)
  assert.equal((await replay(root, [item(0)])).sent.length, 2)
}))

await test('nothing is in --out while a step can run, and logs that cannot be put there are kept', withFolder(async root => {
  const { plan } = await replay(root, [item(0)], (_row, _side, { workspace, logs }) => {
    assert.equal(existsSync(join(root, 'out')), false)
    for (const path of [workspace, logs]) assert.ok(path.startsWith(join(root, 'state', 'lock')))
    return done
  })
  assert.equal(existsSync(join(plan.out, '1-old')), true)
  // What a step could do to a later write of the host.
  const planted = replay(root, [item(1)], () => { symlinkSync(join(root, 'elsewhere'), join(root, 'planted')); return done }, { out: 'planted' })
  const kept = /^Cannot write .*planted: .* The logs are in (.+)$/.exec(await planted.catch(error => error.message))[1]
  assert.deepEqual([existsSync(join(kept, 'pairs.json')), existsSync(join(root, 'elsewhere')), existsSync(join(root, 'state', 'lock'))], [true, false, false])
}))

await test('a hold that cannot be saved sends nothing and leaves nothing behind', withFolder(async root => {
  // With a file size limit of 0 a file can be made but not filled, as on a full disk.
  const pair = new URL('../scripts/evals/hunt-replay-pair.mjs', import.meta.url)
  const plan = { items: [item(0)], out: join(root, 'full'), state: join(root, 'state'), options: { maxSteps: 2 } }
  const script = `import { runReplayPairs } from ${JSON.stringify(pair.href)}
    const run = (item, side, { admit }) => { try { admit(); console.log('admitted') } catch (error) { console.log(error.code) } return {} }
    try { await runReplayPairs(${JSON.stringify(plan)}, run) } catch {}`
  const child = spawnSync('sh', ['-c', 'ulimit -f 0 && exec "$@"', 'sh', process.execPath, '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 })
  assert.deepEqual([child.stdout, held(root)], ['EFBIG\n', []], child.stderr)
  assert.equal((await replay(root, [item(0)])).sent.length, 2)
}))

await test('a decline that cannot be saved still holds its hunt, now and later', withFolder(async root => {
  const blocked = join(root, 'state', 'holds', `${holdOf(0)}.tmp`)
  const { sent, results } = await replay(root, [item(0), item(0, 'F2')], (_row, _side, { decline }) => {
    mkdirSync(blocked) // the next write of this hold fails
    try { decline() } catch { /* the hunt runner goes on after an error in a step */ }
    rmSync(blocked, { recursive: true, force: true })
    return {}
  })
  assert.deepEqual([sent, results[0].old.declined, results[1].skip], [['h0-F1-old'], true, 'declined replay in history'])
  assert.deepEqual((await replay(root, [item(0)], undefined, { out: 'later' })).sent, [])
}))

// A folder on another disk than the temporary folder, or undefined on a machine without one.
const OTHER_DISK = ['/dev/shm', '/tmp', homedir()].find(dir => {
  try { accessSync(dir, constants.W_OK | constants.X_OK); return statSync(dir).dev !== statSync(tmpdir()).dev } catch { return false }
})
await test('copies to another disk, where files cannot be linked', { skip: OTHER_DISK ? false : 'this machine has one disk' }, withFolder(async root => {
  const repo = join(root, 'source'), out = mkdtempSync(join(OTHER_DISK, 'hunt-pair-'))
  try {
    gitRead(root, ['init', '-q', repo])
    gitRead(repo, ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', 'one', '--allow-empty'])
    const revision = gitRead(repo, ['rev-parse', 'HEAD']), source = { root: repo, common: join(repo, '.git'), revision }
    copyVersion(source, join(out, 'version'))
    copyHunted(source, { head: revision, mergeBase: revision }, join(out, 'hunted'))
    for (const copy of ['version', 'hunted']) assert.equal(gitRead(join(out, copy), ['rev-parse', 'HEAD']), revision)
  } finally { rmSync(out, { recursive: true, force: true }) }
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
  git('init', '-q', '-b', 'replay/fix-1') // the copy makes a branch named replay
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
  assert.deepEqual(gitRead(copy, ['for-each-ref', '--format=%(refname)']).split('\n'), ['refs/heads/replay', 'refs/heads/replay-base'])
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
