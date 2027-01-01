// endpoint-tests.mjs - what a named endpoint (native-cli.mjs --reproduce-on) leaves behind: its tests, kept apart from every other
// provider's, and its words, which are an unproven model's and may reach a report or a log only as quoted text.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readRegularFile } from '../../../../core/skills/findings/findings.mjs'

// In a hunt's state directory: one file F<n> for each finding whose test in repro/F<n> an endpoint wrote (it holds the endpoint's
// name), and the tests that were moved away, F<n>-<time>, each with its evidence record beside it, F<n>-<time>.json.
const FOLDER = 'endpoint-tests'
const paths = (stateDir, id) => ({ test: join(stateDir, 'repro', id), record: join(stateDir, 'evidence', `${id}.json`), mark: join(stateDir, FOLDER, id) })

export function markEndpointTest(stateDir, id, endpoint) {
  mkdirSync(join(stateDir, FOLDER), { recursive: true })
  writeFileSync(paths(stateDir, id).mark, endpoint)
}

// A record without its test would block every repair of the finding (evidence.mjs reproFor), so the two move together.
function moveAside(stateDir, id) {
  const { test, record } = paths(stateDir, id)
  if (!existsSync(test) && !existsSync(record)) return
  let time = Date.now(), kept
  do kept = join(stateDir, FOLDER, `${id}-${time++}`); while (existsSync(kept) || existsSync(`${kept}.json`))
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

// The sha256 of the test in a finding's folder, or null when there is none to read. The runner puts it in the ledger with the
// endpoint's answer, so a name two tests share, or a recheck at another commit, never makes one pass for the other.
export function testSha256(folder, testFile) {
  try { return createHash('sha256').update(readRegularFile(join(folder, 'files', testFile))).digest('hex') } catch { return null }
}

// After a hunt: puts back each test that was set aside and that the ledger still names for its finding, because the hunt did not finish
// or did not test that finding again. What an unfinished hunt left in its place is set aside instead.
export function restoreEndpointTests(stateDir, findings) {
  const dir = join(stateDir, FOLDER)
  if (!existsSync(dir)) return
  joinHalves(stateDir)
  for (const { finding_id: id, reproduction_artifact: artifact } of findings) {
    if (!artifact?.endpoint || !artifact.test_sha256) continue
    const { test, record, mark } = paths(stateDir, id)
    const named = folder => testSha256(folder, artifact.test_file) === artifact.test_sha256
    if (!named(test)) {
      const kept = readdirSync(dir).find(name => name.startsWith(`${id}-`) && named(join(dir, name)))
      if (!kept) continue
      moveAside(stateDir, id)
      mkdirSync(join(stateDir, 'evidence'), { recursive: true })
      renameSync(join(dir, kept), test)
      if (existsSync(join(dir, `${kept}.json`))) renameSync(join(dir, `${kept}.json`), record)
    }
    writeFileSync(mark, artifact.endpoint)
  }
}

// An endpoint's words as one short line of quoted text: no mention, link or heading for a page that shows the report, no control
// character for a terminal.
export const quoted = words => `\`${String(words ?? '').replace(/[\p{C}\p{Z}\s`]+/gu, ' ').trim().slice(0, 200)}\``
