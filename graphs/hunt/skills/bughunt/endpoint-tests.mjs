// endpoint-tests.mjs - what a named endpoint (native-cli.mjs --reproduce-on) leaves behind: its tests, kept apart from every other
// provider's, and its words, which are an unproven model's and may reach a report or a log only as quoted text.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

// In a hunt's state directory: one file F<n> for each finding whose test in repro/F<n> an endpoint wrote, and the tests that were moved
// away, F<n>-<id>, each with its evidence record beside it, F<n>-<id>.json. The file F<n> holds the id of that one test. Its content
// would not do: an endpoint can write the same test twice, and only one of the two was proved. F<n>-own is the test another model wrote,
// kept while an endpoint writes its own for the same finding.
const FOLDER = 'endpoint-tests'
const paths = (stateDir, id) => ({ test: join(stateDir, 'repro', id), record: join(stateDir, 'evidence', `${id}.json`), mark: join(stateDir, FOLDER, id) })

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const OWN = 'own'
function testInPlace(stateDir, id) {
  const { mark } = paths(stateDir, id), testId = existsSync(mark) ? readFileSync(mark, 'utf8') : ''
  return UUID.test(testId) ? testId : null
}

// A record without its test would block every repair of the finding (evidence.mjs reproFor), so the two move together.
function moveAside(stateDir, id, unmarked = randomUUID()) {
  const { test, record } = paths(stateDir, id)
  if (existsSync(test)) chmodSync(test, 0o700) // a model that worked in it may have locked it, and then it can be neither listed nor moved
  if (!existsSync(record) && !(existsSync(test) && readdirSync(test).length)) return
  moveBoth(test, record, join(stateDir, FOLDER, `${id}-${testInPlace(stateDir, id) ?? unmarked}`))
}
function moveBoth(test, record, kept) {
  if (existsSync(record)) renameSync(record, `${kept}.json`)
  if (existsSync(test)) renameSync(test, kept)
  else mkdirSync(kept)
}

// Before an endpoint's step for the finding `id`: makes room where its test will be kept. A test that is there is not the endpoint's. Returns
// the id of the test it is about to write, for the ledger.
export function markEndpointTest(stateDir, id) {
  const { test, mark } = paths(stateDir, id), testId = randomUUID()
  mkdirSync(join(stateDir, FOLDER), { recursive: true })
  moveAside(stateDir, id, existsSync(join(stateDir, FOLDER, `${id}-${OWN}`)) ? undefined : OWN)
  mkdirSync(test, { recursive: true })
  writeFileSync(mark, testId)
  return testId
}

// Writes the test that evidence.mjs accepted from an endpoint's step where the hunt looks for it. The endpoint works in a folder of its own.
export function keepEndpointTest(stateDir, id, { testFile, text }) {
  const { test } = paths(stateDir, id), file = join(test, 'files', testFile)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, { flag: 'wx' })
  writeFileSync(join(test, 'repro.json'), JSON.stringify({ test_file: testFile }), { flag: 'wx' })
}

// After an endpoint's step: everything in its folder goes. It may hold folders that are locked or too deep for Node, or a million files, so
// the system's own tools do it, while the hunt goes on. Only folders are unlocked: a file can be another name of one that lies elsewhere.
// The folder itself is unlocked here, because the find of macOS does nothing for a start folder it cannot open; it unlocks each one below
// before it goes into it. Resolves to whether all is gone; what stays is in no one's way.
export async function removeEndpointFolder(folder) {
  const tool = (name, ...args) => new Promise(done => execFile(name, args, { timeout: 30_000, killSignal: 'SIGKILL' }, () => done()))
  await tool('rm', '-rf', '--', folder)
  if (!existsSync(folder)) return true
  try { chmodSync(folder, 0o700) } catch { /* Not ours to unlock: the tools below try, and the answer says what came of it. */ }
  await tool('find', folder, '-type', 'd', '!', '-perm', '-700', '-exec', 'chmod', '700', '{}', ';')
  await tool('rm', '-rf', '--', folder)
  return !existsSync(folder)
}

// A kill between the two moves, in either direction, leaves the record there and its test here: the test follows.
function joinHalves(stateDir) {
  const dir = join(stateDir, FOLDER)
  for (const name of readdirSync(dir)) {
    const [, kept, id] = /^((F[1-9][0-9]*)-.*)\.json$/.exec(name) ?? []
    if (!kept || existsSync(join(dir, kept))) continue
    const { test, record } = paths(stateDir, id)
    if (!existsSync(test) || existsSync(record)) continue
    chmodSync(test, 0o700)
    renameSync(test, join(dir, kept))
  }
}

// Before a new hunt, so that no reproducer finds such a test in its folder and hands it in as its own. The one that proves a bug at
// this head stays: the recheck runs it, and the bug is not tested again there.
export function setAsideEndpointTests(stateDir, findings, head) {
  restoreEndpointTests(stateDir, findings) // what a hunt that was killed left undone
  const dir = join(stateDir, FOLDER)
  if (!existsSync(dir)) return
  // One that did not come back is not what the ledger names, so a test that model writes later must not be taken for it.
  for (const name of readdirSync(dir).filter(name => /^F[1-9][0-9]*-own$/.test(name))) {
    const own = join(dir, name)
    moveBoth(own, `${own}.json`, join(dir, `${name.slice(0, -OWN.length)}${randomUUID()}`))
  }
  for (const id of readdirSync(dir).filter(name => /^F[1-9][0-9]*$/.test(name))) {
    const finding = findings.find(f => f.finding_id === id)
    if (finding?.verification_status === 'reproduced' && typeof head === 'string' && finding.head === head) continue
    moveAside(stateDir, id)
    rmSync(join(dir, id))
  }
}

// After a hunt: puts back each test that was set aside and that the ledger still names for its finding, because the hunt did not finish
// or did not test that finding again. What an unfinished hunt left in its place is set aside instead.
export function restoreEndpointTests(stateDir, findings) {
  const dir = join(stateDir, FOLDER)
  if (!existsSync(dir)) return
  joinHalves(stateDir)
  for (const { finding_id: id, reproduction_artifact: artifact } of findings) {
    const { test, record, mark } = paths(stateDir, id), own = join(dir, `${id}-${OWN}`), testId = artifact?.test_id
    const kept = UUID.test(testId) ? join(dir, `${id}-${testId}`) : artifact?.written === true && !artifact.endpoint ? own : null
    if (!kept || !existsSync(kept)) continue // none to bring back: it is in place, or gone
    moveAside(stateDir, id)
    if (kept === own) rmSync(mark, { force: true })
    else writeFileSync(mark, testId)
    mkdirSync(join(stateDir, 'evidence'), { recursive: true })
    renameSync(kept, test)
    if (existsSync(`${kept}.json`)) renameSync(`${kept}.json`, record)
  }
}
