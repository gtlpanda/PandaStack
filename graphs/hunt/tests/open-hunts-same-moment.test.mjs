// open-hunts-same-moment.test.mjs - two hunts of one branch that begin at the same moment: neither takes the mark of the other.
import assert from 'node:assert/strict'
import fs, { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { openHunt } from '../skills/bughunt/open-hunts.mjs'

const HOUR = 60 * 60 * 1000
const ago = ms => new Date(Date.now() - ms).toISOString()

// Runs `work`, and `other` once, right after the first time `work` has read the folder `dir`: what another process does at that moment.
function withOtherAfterFirstRead(dir, other, work) {
  const real = fs.readdirSync
  const restore = () => { fs.readdirSync = real; syncBuiltinESMExports() }
  fs.readdirSync = (path, ...rest) => {
    if (path !== dir) return real(path, ...rest)
    restore()
    try { return real(path, ...rest) } finally { other() }
  }
  syncBuiltinESMExports()
  try { work() } finally { restore() }
}

await test('a hunt that begins while another one clears the lapsed marks keeps its own mark', () => {
  const state = mkdtempSync(join(realpathSync(tmpdir()), 'open-hunts-same-moment-')), dir = join(state, 'open-hunts')
  const [lapsed, first, second] = [ago(25 * HOUR), ago(2000), ago(1000)]
  let began = false
  try {
    openHunt(state, lapsed)
    withOtherAfterFirstRead(dir, () => { openHunt(state, second); began = true }, () => openHunt(state, first))
    assert.equal(began, true, 'the second hunt began while the first one did')
    assert.deepEqual(readdirSync(dir).sort(), [first, second], 'BUGHUNT-F5 openHunt deleted the fresh mark of another hunt that began at the same moment')
  } finally { rmSync(state, { recursive: true, force: true }) }
})
