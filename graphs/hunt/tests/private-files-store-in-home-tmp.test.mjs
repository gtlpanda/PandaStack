// A run sees pnpm's store and can write in its view of it, wherever the store lies: shown by the view of the home folder,
// in a shared folder in the home folder, which is an empty private one for the run and so hides it, or outside.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { limitFiles, sandboxEnv, wrapIsolation } from '../skills/bughunt/evidence.mjs'
import { NO_OVERLAY, ROOTS } from './file-limit.mjs'

const SCRIPT = `const fs = require('fs'), result = work => { try { return work() } catch (error) { return error.code } }
const [store, hidden] = process.argv.slice(1)
console.log(JSON.stringify({ read: result(() => fs.readFileSync(store + '/package', 'utf8')), wrote: result(() => { fs.writeFileSync(store + '/new', 'x'); return 'yes' }), hidden: fs.existsSync(hidden) }))`
const PLACES = { 'in the home folder': 'home/pnpm', 'in a temporary folder in the home folder': 'home/tmp/pnpm', 'in the state folder in the home folder': 'home/.local/state/pnpm', 'outside the home folder': 'elsewhere/pnpm' }

for (const [place, folder] of Object.entries(PLACES)) for (const [root, missing] of Object.entries(ROOTS)) await test(`a run sees and can write in a pnpm store ${place} (${root} root)`, { skip: missing || NO_OVERLAY }, () => {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'private-files-store-')))
  const kept = Object.fromEntries(['HOME', 'TMPDIR', 'PNPM_HOME'].map(name => [name, process.env[name]]))
  try {
    const home = join(base, 'home'), own = join(base, 'export'), repo = join(base, 'repo')
    const temporary = join(home, 'tmp'), pnpm = join(base, folder), store = join(pnpm, 'store'), neighbour = join(temporary, 'of-the-user')
    for (const made of [own, repo, store, temporary]) fs.mkdirSync(made, { recursive: true })
    fs.writeFileSync(join(store, 'package'), 'a package')
    fs.writeFileSync(neighbour, '')
    Object.assign(process.env, { HOME: home, TMPDIR: temporary, PNPM_HOME: pnpm }) // PNPM_HOME is not on PATH

    const files = limitFiles([own], repo, [root])
    assert.ok(files.args, files.problem)
    assert.equal(files.store, store, 'the run is told to use this store')
    const [program, ...args] = wrapIsolation([process.execPath, '-e', SCRIPT, files.store, neighbour], 20_000, files.args)
    const run = spawnSync(program, args, { cwd: own, env: { ...sandboxEnv(), ...files.env }, encoding: 'utf8', timeout: 30_000 })
    assert.equal(run.status, 0, run.stdout + run.stderr)
    const seen = JSON.parse(run.stdout)
    assert.deepEqual({ ...seen, storeView: files.storeView }, { read: 'a package', wrote: 'yes', hidden: false, storeView: true }, JSON.stringify(files.args))
    assert.deepEqual(fs.readdirSync(store), ['package'], 'nothing that the run writes comes out')
  } finally {
    for (const [name, value] of Object.entries(kept)) if (value === undefined) delete process.env[name]; else process.env[name] = value
    fs.rmSync(base, { recursive: true, force: true })
  }
})
