// endpoint-tests.mjs - what a named endpoint (native-cli.mjs --reproduce-on) leaves behind: its tests, kept apart from every other
// provider's, and its words, which are an unproven model's and may reach a report or a log only as quoted text.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

// In a hunt's state directory: one file F<n> for each finding whose test in repro/F<n> an endpoint wrote, and the tests that were moved
// away, F<n>-<id>, each with its evidence record beside it, F<n>-<id>.json. The file F<n> holds the id of that one test. Its content
// would not do: an endpoint can write the same test twice, and only one of the two was proved.
const FOLDER = 'endpoint-tests'
const paths = (stateDir, id) => ({ test: join(stateDir, 'repro', id), record: join(stateDir, 'evidence', `${id}.json`), mark: join(stateDir, FOLDER, id) })

// Before an endpoint's step for the finding `id`. Returns the id of the test it is about to write, for the ledger.
export function markEndpointTest(stateDir, id) {
  const testId = randomUUID()
  mkdirSync(join(stateDir, FOLDER), { recursive: true })
  writeFileSync(paths(stateDir, id).mark, testId)
  return testId
}
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
function testInPlace(stateDir, id) {
  const { mark } = paths(stateDir, id), testId = existsSync(mark) ? readFileSync(mark, 'utf8') : ''
  return UUID.test(testId) ? testId : null
}

// A record without its test would block every repair of the finding (evidence.mjs reproFor), so the two move together.
function moveAside(stateDir, id) {
  const { test, record } = paths(stateDir, id)
  if (!existsSync(test) && !existsSync(record)) return
  const kept = join(stateDir, FOLDER, `${id}-${testInPlace(stateDir, id) ?? randomUUID()}`)
  if (existsSync(record)) renameSync(record, `${kept}.json`)
  if (existsSync(test)) renameSync(test, kept)
  else mkdirSync(kept)
}

// A kill between the two moves, in either direction, leaves the record there and its test here: the test follows.
function joinHalves(stateDir) {
  const dir = join(stateDir, FOLDER)
  for (const name of readdirSync(dir)) {
    const [, kept, id] = /^((F[1-9][0-9]*)-.*)\.json$/.exec(name) ?? []
    if (!kept || existsSync(join(dir, kept))) continue
    const { test, record } = paths(stateDir, id)
    if (existsSync(test) && !existsSync(record)) renameSync(test, join(dir, kept))
  }
}

// Before a new hunt, so that no reproducer finds such a test in its folder and hands it in as its own. The one that proves a bug at
// this head stays: the recheck runs it, and the bug is not tested again there.
export function setAsideEndpointTests(stateDir, findings, head) {
  restoreEndpointTests(stateDir, findings) // what a hunt that was killed left undone
  const dir = join(stateDir, FOLDER)
  for (const id of existsSync(dir) ? readdirSync(dir).filter(name => /^F[1-9][0-9]*$/.test(name)) : []) {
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
    const testId = artifact?.test_id
    if (!UUID.test(testId)) continue
    const { test, record, mark } = paths(stateDir, id), kept = join(dir, `${id}-${testId}`)
    if (!existsSync(kept)) continue // it is in place, or gone
    moveAside(stateDir, id)
    writeFileSync(mark, testId)
    mkdirSync(join(stateDir, 'evidence'), { recursive: true })
    renameSync(kept, test)
    if (existsSync(`${kept}.json`)) renameSync(`${kept}.json`, record)
  }
}

// An endpoint's words as one short line of quoted text: no mention, link or heading for a page that shows the report, no control
// character for a terminal.
export const quoted = words => `\`${String(words ?? '').replace(/[\p{C}\p{Z}\s`]+/gu, ' ').trim().slice(0, 200)}\``
