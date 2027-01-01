// open-hunts.mjs - who still needs a hunt's checkout, and whether one is being removed right now.
// <state dir>/open-hunts/<time of its intake>: a hunt that began. Two hunts of one branch read the same checkout, so the first to end must
// not take it. The hunt's own end closes it; one that crashed lapses after a day.
// <git common dir>/hunt-cleanup/<pid>-<id>: a removal at work. A hunt writes its mark or takes its lock first and then looks here, and a
// removal writes its file first and then looks for those, so one of the two always sees the other. One whose process is gone counts for
// nothing, so a removal that was killed stops no later hunt.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const DAY_MS = 24 * 60 * 60 * 1000, REMOVAL_LIMIT_MS = 15 * 60 * 1000, WAIT_MS = 60 * 1000
const hunts = stateDir => join(stateDir, 'open-hunts'), removals = common => join(common, 'hunt-cleanup')
function names(dir) {
  try { return readdirSync(dir) } catch (e) { if (e.code === 'ENOENT') return []; throw e }
}
export function processGone(pid) {
  try { process.kill(pid, 0); return false } catch (e) { return e.code === 'ESRCH' }
}

export function openHunt(stateDir, at) {
  const open = openHunts(stateDir)
  for (const name of names(hunts(stateDir))) if (!open.includes(name)) closeHunt(stateDir, name)
  mkdirSync(hunts(stateDir), { recursive: true })
  writeFileSync(join(hunts(stateDir), at), '')
}
// `at` can come from a result file, so only a name that is there is removed.
export function closeHunt(stateDir, at) {
  if (names(hunts(stateDir)).includes(at)) rmSync(join(hunts(stateDir), at), { force: true })
}
// The intake times of the hunts that began in the last day and did not end.
export const openHunts = (stateDir, now = Date.now()) => names(hunts(stateDir)).filter(at => now - Date.parse(at) < DAY_MS)

// Says that this process removes a checkout, until the function it returns is called.
export function beginRemoval(common) {
  const file = join(removals(common), `${process.pid}-${randomUUID()}`)
  mkdirSync(removals(common), { recursive: true })
  writeFileSync(file, '')
  return () => rmSync(file, { force: true })
}
// Git may take ten minutes for one removal. An older file is a leftover whose pid another process has by now.
function removalAtWork(common) {
  return names(removals(common)).some(name => {
    const file = join(removals(common), name)
    try { if (!processGone(Number.parseInt(name, 10)) && Date.now() - statSync(file).mtimeMs < REMOVAL_LIMIT_MS) return true } catch (e) { if (e.code !== 'ENOENT') throw e }
    rmSync(file, { force: true })
    return false
  })
}
// Waits until no checkout is being removed: a few seconds, and never much over a minute.
const waiting = common => {
  const end = Date.now() + WAIT_MS
  return () => {
    if (!removalAtWork(common)) return false
    if (Date.now() >= end) throw new Error(`the checkout of another hunt is still being removed (${removals(common)}); try again in a moment`)
    return true
  }
}
export async function waitForRemoval(common) {
  for (const busy = waiting(common); busy();) await sleep(50)
}
export function waitForRemovalSync(common) {
  for (const busy = waiting(common), cell = new Int32Array(new SharedArrayBuffer(4)); busy();) Atomics.wait(cell, 0, 0, 50)
}
