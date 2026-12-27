// A failed or retried `agent start --prepare` removes only what that preparation made: never another worker's
// checkout nested in its folder, never a file it does not know.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { checkCloneClaim, withCloneClaim } from '../scripts/agent-start-claim.mjs'

const MODULE = new URL('../scripts/agent-start-claim.mjs', import.meta.url).href
const MARKER = '.pandastack-prepare.json', STAGE = '.pandastack-checkout'
const DEAD = 2147483647
const NONCE = '11111111-1111-4111-8111-111111111111'
const boxed = run => async () => {
  const box = realpathSync(mkdtempSync(join(tmpdir(), 'agent-claim-')))
  try { await run({ box, outer: join(box, 'outer'), claim: (destination, worker = 'a') => ({ destination, source: join(box, 'source'), worker }) }) }
  finally { rmSync(box, { recursive: true, force: true }) }
}
const checkout = files => ({ stage }) => { mkdirSync(stage); for (const name of files) writeFileSync(join(stage, name), 'mine') }
const patched = async (name, make, run) => {
  const original = fs[name]
  fs[name] = make(original); syncBuiltinESMExports()
  try { return await run() } finally { fs[name] = original; syncBuiltinESMExports() }
}
// Runs `work` with console.error collected.
const errorsOf = async work => {
  const original = console.error, lines = []
  console.error = line => lines.push(line)
  try { await work() } finally { console.error = original }
  return lines.join('\n')
}
const staleClaim = ({ outer, claim }) => {
  mkdirSync(outer, { mode: 0o700 })
  writeFileSync(join(outer, MARKER), JSON.stringify({ ...claim(outer), version: 1, pid: DEAD, childPid: null, nonce: NONCE }), { mode: 0o600 })
}

console.log('== agent start claim: another worker is never touched')
await test("F1: a preparation that fails keeps a checkout another worker made inside its folder", boxed(async ({ outer, claim }) => {
  const nested = join(outer, 'worker-b')
  let made = true
  await errorsOf(() => withCloneClaim(claim(outer), async tools => {
    try { await withCloneClaim(claim(nested, 'b'), checkout(['edited'])) } catch { made = false }
    checkout(['worker-b'])(tools)
  }).catch(() => {}))
  if (made) assert.equal(existsSync(join(nested, 'edited')), true, "the other worker's checkout was deleted")
  else assert.equal(readFileSync(nested, 'utf8'), 'mine')
}))
await test('a destination anywhere inside a folder being prepared is refused, and works once that is done', boxed(async ({ outer, claim }) => {
  await withCloneClaim(claim(outer), async tools => {
    checkout(['kept'])(tools)
    mkdirSync(join(tools.stage, 'deep'))
    for (const inside of [join(outer, 'b'), join(tools.stage, 'b'), join(tools.stage, 'deep', 'b')]) {
      assert.throws(() => checkCloneClaim(claim(inside, 'b')), /inside another worker checkout/)
      await assert.rejects(withCloneClaim(claim(inside, 'b'), checkout(['x'])), /inside another worker checkout/)
      assert.equal(existsSync(inside), false)
    }
  })
  assert.equal(lstatSync(outer).mode & 0o777, 0o700)
  await withCloneClaim(claim(join(outer, 'b'), 'b'), checkout(['x']))
  assert.deepEqual(readdirSync(outer).sort(), ['b', 'deep', 'kept'])
}))
for (const [kind, add] of [
  ['folder', path => { mkdirSync(path); writeFileSync(join(path, 'edited'), 'theirs') }], ['file', path => writeFileSync(path, 'theirs')]]) {
  await test(`an unknown ${kind} in the destination is kept, not overwritten, and named; the rest is cleaned`, boxed(async ({ outer, claim }) => {
    const said = await errorsOf(() => assert.rejects(withCloneClaim(claim(outer), tools => { checkout(['aaa', 'theirs'])(tools); add(join(outer, 'theirs')) }), /did not make/))
    assert.deepEqual(readdirSync(outer), ['theirs'])
    assert.equal(readFileSync(kind === 'file' ? join(outer, 'theirs') : join(outer, 'theirs', 'edited'), 'utf8'), 'theirs')
    assert.ok(said.includes(outer) && said.includes('theirs'), said)
  }))
}
await test('the checkout takes its final name whole or not at all, and never over a folder someone else made there', boxed(async ({ box, outer, claim }) => {
  const atPublish = act => original => (from, to) => { if (to === outer && from.endsWith(STAGE)) act(); return original(from, to) }
  const io = () => { throw Object.assign(new Error('fixture'), { code: 'EIO' }) }
  await patched('renameSync', atPublish(io), () => assert.rejects(withCloneClaim(claim(outer), checkout(['a', 'b'])), { code: 'EIO' }))
  assert.deepEqual(readdirSync(box), [])
  const take = () => { mkdirSync(outer); writeFileSync(join(outer, 'theirs'), '') }
  await patched('renameSync', atPublish(take), () => assert.rejects(withCloneClaim(claim(outer), checkout(['a', 'b'])), /already exists/))
  assert.deepEqual([readdirSync(box), readdirSync(outer)], [['outer'], ['theirs']])
}))
await test('an empty folder that appears while the claim is written is not taken over', boxed(async ({ box, outer, claim }) => {
  const appear = original => prefix => { if (!existsSync(outer)) mkdirSync(outer); return original(prefix) }
  await patched('mkdtempSync', appear, () => assert.rejects(withCloneClaim(claim(outer), checkout(['a'])), /already exists/))
  assert.deepEqual([readdirSync(box), readdirSync(outer)], [['outer'], []])
}))
await test('a preparer killed while it publishes leaves the destination whole or free', boxed(async ({ outer, claim }) => {
  for (const nth of [2, 3]) {
    const code = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'
      const { withCloneClaim } = await import(${JSON.stringify(MODULE)}), rename = fs.renameSync; let n = 0
      fs.renameSync = (...a) => { if (++n === ${nth}) { process.kill(process.pid, 'SIGKILL'); for (;;); } return rename(...a) }; syncBuiltinESMExports()
      await withCloneClaim(${JSON.stringify(claim(outer))}, ({ stage }) => fs.mkdirSync(stage))`
    assert.equal(spawnSync(process.execPath, ['--input-type=module', '--eval', code], { timeout: 30_000 }).signal, 'SIGKILL', String(nth))
    await withCloneClaim(claim(outer), checkout(['ready']))
    assert.deepEqual(readdirSync(outer), ['ready'])
    rmSync(outer, { recursive: true })
  }
}))
await test('a folder whose claim changed hands is left alone, and the message says so', boxed(async ({ outer, claim }) => {
  const said = await errorsOf(() => assert.rejects(withCloneClaim(claim(outer), tools => {
    checkout(['x'])(tools)
    const file = join(outer, MARKER)
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), nonce: NONCE }))
  }), /claim changed/))
  assert.deepEqual(readdirSync(outer).sort(), [STAGE, MARKER].sort())
  assert.ok(said.includes(outer), said)
}))

console.log('== agent start claim: retries')
await test('a retry over a stale claim removes the interrupted checkout, but refuses when anything else is there', boxed(async f => {
  staleClaim(f)
  mkdirSync(join(f.outer, STAGE)); writeFileSync(join(f.outer, STAGE, 'partial'), 'x'); writeFileSync(join(f.outer, '.pandastack-git.log'), 'x')
  mkdirSync(join(f.outer, 'worker-b')); writeFileSync(join(f.outer, 'worker-b', 'edited'), 'theirs')
  const before = readdirSync(f.outer).sort()
  await assert.rejects(withCloneClaim(f.claim(f.outer), checkout(['new'])), /worker-b/)
  assert.deepEqual(readdirSync(f.outer).sort(), before, 'nothing was moved or removed')
  assert.deepEqual(readdirSync(f.box), ['outer'])
  rmSync(join(f.outer, 'worker-b'), { recursive: true })
  await withCloneClaim(f.claim(f.outer), checkout(['new']))
  assert.deepEqual(readdirSync(f.outer), ['new'])
  assert.deepEqual(readdirSync(f.box), ['outer'])
}))
await test('something that appears while a stale claim is recovered is kept, and the message says where', boxed(async f => {
  staleClaim(f)
  const addLate = original => (from, to) => { if (from === f.outer) writeFileSync(join(f.outer, 'late'), 'theirs'); return original(from, to) }
  let error
  await patched('renameSync', addLate, () => withCloneClaim(f.claim(f.outer), checkout(['new'])).catch(e => { error = e }))
  const kept = readdirSync(f.box).find(name => name.startsWith('.pandastack-recover-'))
  assert.equal(readFileSync(join(f.box, kept, 'claim', 'late'), 'utf8'), 'theirs')
  assert.ok(error.message.includes(kept), error.message)
}))
await test('F6: a preparer killed while it creates its claim does not block the next one', boxed(async ({ outer, claim }) => {
  for (const call of ['openSync', 'writeFileSync', 'renameSync']) {
    const code = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'
      const { withCloneClaim } = await import(${JSON.stringify(MODULE)})
      fs[${JSON.stringify(call)}] = () => { process.kill(process.pid, 'SIGKILL'); for (;;); }; syncBuiltinESMExports()
      await withCloneClaim(${JSON.stringify(claim(outer))}, () => {})`
    assert.equal(spawnSync(process.execPath, ['--input-type=module', '--eval', code], { timeout: 30_000 }).signal, 'SIGKILL', call)
    await withCloneClaim(claim(outer), checkout(['ready']))
    assert.deepEqual(readdirSync(outer), ['ready'], call)
    rmSync(outer, { recursive: true })
  }
}))
await test('F4: a claim too large to read back is refused before anything is created', boxed(async ({ box, outer }) => {
  await assert.rejects(withCloneClaim({ destination: outer, source: '/' + '"'.repeat(4090), worker: 'a' }, checkout(['x'])), /too long/)
  assert.deepEqual(readdirSync(box), [])
}))
await test('a folder that already exists is refused and kept, an empty one included', boxed(async ({ box, outer, claim }) => {
  mkdirSync(outer)
  await assert.rejects(withCloneClaim(claim(outer), checkout(['x'])), /already exists/)
  writeFileSync(join(outer, 'theirs'), '')
  await assert.rejects(withCloneClaim(claim(outer), checkout(['x'])), /already exists/)
  assert.deepEqual([readdirSync(box), readdirSync(outer)], [['outer'], ['theirs']])
}))

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
