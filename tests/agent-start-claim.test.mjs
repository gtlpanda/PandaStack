// `agent start --prepare` takes a destination only by creating it, and never deletes anything it cannot show to be
// its own: no scan proves that a folder is unused, so an existing one stops it with a line for a person.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { checkCloneClaim, withCloneClaim } from '../scripts/agent-start-claim.mjs'

const MODULE = new URL('../scripts/agent-start-claim.mjs', import.meta.url).href
const NONCE = '11111111-1111-4111-8111-111111111111'
const MARKER = `.pandastack-prepare-${NONCE}.json`
const claimsIn = dir => readdirSync(dir).filter(name => name.startsWith('.pandastack-prepare'))
const boxed = run => async () => {
  const box = realpathSync(mkdtempSync(join(tmpdir(), 'agent-claim-')))
  try { await run({ box, outer: join(box, 'outer'), claim: (destination, worker = 'a') => ({ destination, worker, source: 'x' }) }) }
  finally { rmSync(box, { recursive: true, force: true }) }
}
// Everything below a folder, with contents, to show that a refusal changed nothing.
const tree = dir => readdirSync(dir, { recursive: true }).sort().map(name => {
  const path = join(dir, name)
  return lstatSync(path).isFile() ? name + '=' + readFileSync(path, 'utf8') : name
})
const refused = async (options, pattern) => {
  assert.throws(() => checkCloneClaim(options), pattern)
  await assert.rejects(withCloneClaim(options, () => assert.fail('prepared over an existing destination')), pattern)
}
const killedAt = (call, options, body = '() => {}') => spawnSync(process.execPath, ['--input-type=module', '--eval', `
  import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'
  const { withCloneClaim } = await import(${JSON.stringify(MODULE)})
  fs[${JSON.stringify(call)}] = () => { process.kill(process.pid, 'SIGKILL'); for (;;); }; syncBuiltinESMExports()
  await withCloneClaim(${JSON.stringify(options)}, ${body})`], { timeout: 30_000, killSignal: 'SIGKILL' }).signal

console.log('== agent start claim: an existing destination')
await test('a claimed destination is refused with its path, worker, process, host and time, and is left as it was', boxed(async ({ outer, claim }) => {
  assert.equal(killedAt('unlinkSync', claim(outer, 'builder-a')), 'SIGKILL')
  const { pid, time } = JSON.parse(readFileSync(join(outer, claimsIn(outer)[0]), 'utf8'))
  assert.ok(Math.abs(Date.parse(time) - Date.now()) < 60_000)
  const before = tree(outer)
  await refused(claim(outer), error => [outer, 'builder-a', 'process ' + pid, hostname(), time, 'remove it'].every(part => error.message.includes(part)))
  assert.deepEqual(tree(outer), before)
}))
await test('r5 F1, F8: nothing in an existing destination is ever removed, whatever its names and whether its owner lives', boxed(async ({ outer, claim }) => {
  mkdirSync(outer, { mode: 0o700 })
  writeFileSync(join(outer, MARKER), JSON.stringify({ version: 1, ...claim(outer), pid: 2147483647, childPid: null, nonce: NONCE }), { mode: 0o600 })
  for (const name of ['.pandastack-reclaim-22222222-2222-4222-8222-222222222222', '.pandastack-checkout', 'worker-b']) {
    mkdirSync(join(outer, name)); writeFileSync(join(outer, name, 'edited'), 'theirs')
  }
  const before = tree(outer)
  await refused(claim(outer), /already exists/)
  assert.deepEqual(tree(outer), before)
}))
await test('an empty folder, a file or a dangling link at the destination is refused and kept', boxed(async ({ outer, claim }) => {
  for (const make of [() => mkdirSync(outer), () => writeFileSync(outer, 'theirs'), () => symlinkSync('gone', outer)]) {
    make()
    const { ino } = lstatSync(outer)
    await refused(claim(outer), /already exists/)
    assert.equal(lstatSync(outer).ino, ino)
    rmSync(outer, { recursive: true })
  }
}))
await test('r5 F3: an empty folder made between a check and the claim is not taken over', boxed(async ({ outer, claim }) => {
  const original = fs.lstatSync
  for (const nth of [1, 2]) {
    let seen = 0, ino, refusal
    fs.lstatSync = (path, ...rest) => {
      try { return original(path, ...rest) }
      finally { if (path === outer && ++seen === nth) { mkdirSync(outer); ino = original(outer).ino } }
    }
    syncBuiltinESMExports()
    try { await withCloneClaim(claim(outer), () => {}).catch(error => { refusal = error.message }) }
    finally { fs.lstatSync = original; syncBuiltinESMExports() }
    assert.ok(ino !== undefined || nth === 2)
    if (ino !== undefined) assert.match(refusal ?? 'not refused', /already exists/)
    if (ino !== undefined) assert.deepEqual([lstatSync(outer).ino, readdirSync(outer)], [ino, []])
    rmSync(outer, { recursive: true })
  }
}))
await test('an unreadable or hostile claim is reported without repeating its text', boxed(async ({ outer, claim }) => {
  mkdirSync(outer)
  const good = { worker: 'a', pid: 5, host: 'h', time: '2026-12-27T00:00:00.000Z' }
  for (const text of ['', '{', 'null', '[]', ...[{ host: '\u001b[2Jx' }, { worker: 'a\nremoved: /' }, { pid: '5' }, { pid: 0 }, { time: 'now\n' }, { time: 5 }]
    .map(bad => JSON.stringify({ ...good, ...bad })), JSON.stringify({ ...good, more: 'x'.repeat(5000) })]) {
    writeFileSync(join(outer, MARKER), text)
    await refused(claim(outer), error => /no readable claim/.test(error.message) && !/[\x00-\x1f]/.test(error.message))
  }
  rmSync(join(outer, MARKER))
  assert.equal(spawnSync('mkfifo', [join(outer, MARKER)]).status, 0)
  await refused(claim(outer), /no readable claim/)
}))
await test('r5 F4, r4 F6: killed at any step, the next run stops with a clear line and touches nothing', boxed(async ({ outer, claim }) => {
  for (const call of ['writeFileSync', 'unlinkSync', 'rmdirSync']) {
    assert.equal(killedAt(call, claim(outer), "() => { throw new Error('failed') }"), 'SIGKILL', call)
    const before = tree(outer)
    await refused(claim(outer), error => error.message.includes(outer) && /remove it/.test(error.message))
    assert.deepEqual(tree(outer), before, call)
    rmSync(outer, { recursive: true })
  }
}))

console.log('== agent start claim: a failed preparation')
await test('one that left nothing but its own two files frees the destination', boxed(async ({ box, outer, claim }) => {
  await assert.rejects(withCloneClaim(claim(outer), ({ logFile }) => { writeFileSync(logFile, 'x'); throw new Error('clone failed') }), /clone failed/)
  assert.deepEqual(readdirSync(box), [])
}))
await test("r4 F1: one that left anything else deletes nothing, another worker's checkout included, and says so", boxed(async ({ outer, claim }) => {
  const lines = [], original = console.error
  console.error = line => lines.push(line)
  try {
    await assert.rejects(withCloneClaim(claim(outer), async ({ logFile }) => {
      writeFileSync(logFile, 'x')
      await withCloneClaim(claim(join(outer, 'worker-b'), 'b'), () => writeFileSync(join(outer, 'worker-b', 'edited'), 'theirs'))
      throw new Error('checkout failed')
    }), /checkout failed/)
  } finally { console.error = original }
  assert.equal(claimsIn(outer).length, 1)
  assert.equal(readdirSync(outer).length, 3, 'the claim, the log and the other checkout')
  assert.deepEqual(tree(join(outer, 'worker-b')), ['edited=theirs'])
  assert.ok(lines.length === 1 && lines[0].includes(outer) && lines[0].includes('remove it'), lines.join('\n'))
}))
await test('something that appears while the destination is being freed is kept', boxed(async ({ outer, claim }) => {
  const original = fs.rmdirSync, said = console.error
  fs.rmdirSync = path => { writeFileSync(join(outer, 'late'), 'theirs'); return original(path) }
  syncBuiltinESMExports(); console.error = () => {}
  try { await assert.rejects(withCloneClaim(claim(outer), () => { throw new Error('failed') }), /failed/) }
  finally { fs.rmdirSync = original; syncBuiltinESMExports(); console.error = said }
  assert.deepEqual(tree(outer), ['late=theirs'])
}))
await test('r5 F7: a destination too long to hold the claim is left free', boxed(async ({ box, claim }) => {
  const original = fs.writeFileSync
  fs.writeFileSync = (path, ...rest) => { if (String(path).includes('.pandastack-prepare')) throw Object.assign(new Error('long'), { code: 'ENAMETOOLONG' }); return original(path, ...rest) }
  syncBuiltinESMExports()
  try { await assert.rejects(withCloneClaim(claim(join(box, 'long')), () => {}), { code: 'ENAMETOOLONG' }) }
  finally { fs.writeFileSync = original; syncBuiltinESMExports() }
  assert.deepEqual(readdirSync(box), [])
}))
await test('r6 F4: a call whose destination was moved away and claimed again leaves the new claim, log and folder alone', boxed(async ({ box, outer, claim }) => {
  const said = console.error
  console.error = () => {}
  try {
    for (const ends of ['fails', 'succeeds']) {
      let before
      await assert.rejects(withCloneClaim(claim(outer), ({ logFile }) => {
        writeFileSync(logFile, 'first')
        renameSync(outer, join(box, 'aside-' + ends))
        assert.equal(killedAt('unlinkSync', claim(outer, 'second'), '({ logFile }) => fs.writeFileSync(logFile, "second")'), 'SIGKILL')
        before = tree(outer)
        assert.equal(before.length, 2)
        if (ends === 'fails') throw new Error('failed')
      }))
      assert.deepEqual(tree(outer), before, ends)
      rmSync(outer, { recursive: true })
    }
  } finally { console.error = said }
}))
await test('a destination that holds two claims names neither', boxed(async ({ outer, claim }) => {
  mkdirSync(outer)
  for (const digit of ['1', '2']) {
    writeFileSync(join(outer, MARKER.replaceAll('1', digit)), JSON.stringify({ worker: 'w' + digit, pid: 1, host: 'h', time: '2026-01-01T00:00:00.000Z' }))
  }
  await assert.rejects(withCloneClaim(claim(outer), () => {}), /no readable claim/)
}))
await test('r6 F4: an empty folder that replaced the destination is not removed', boxed(async ({ box, outer, claim }) => {
  const said = console.error
  console.error = () => {}
  try {
    await assert.rejects(withCloneClaim(claim(outer), () => { renameSync(outer, join(box, 'aside')); mkdirSync(outer); throw new Error('failed') }), /failed/)
  } finally { console.error = said }
  assert.deepEqual(readdirSync(box).sort(), ['aside', 'outer'])
}))
await test('one interrupted while it prepares fails, even when its last step succeeded', boxed(async ({ box, outer, claim }) => {
  const controller = new AbortController()
  await assert.rejects(withCloneClaim({ ...claim(outer), signal: controller.signal }, () => controller.abort()), /interrupted/)
  await assert.rejects(withCloneClaim({ ...claim(outer), signal: controller.signal }, () => assert.fail('started')), /interrupted/)
  assert.deepEqual(readdirSync(box), [])
}))
await test('a finished one keeps only what it prepared, private to its owner', boxed(async ({ outer, claim }) => {
  await withCloneClaim(claim(outer), ({ logFile }) => {
    assert.equal(claimsIn(outer).length, 1)
    writeFileSync(logFile, 'x'); writeFileSync(join(outer, 'file'), 'ready')
  })
  assert.deepEqual(tree(outer), ['file=ready'])
  assert.equal(lstatSync(outer).mode & 0o777, 0o700)
}))

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
