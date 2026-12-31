// A folder that a run needs can be the temporary folder itself: the private one must stay in its place.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { delimiter, join } from 'node:path'
import { test } from '../../../scripts/workflow-harness.mjs'
import { limitFiles, sandboxEnv, wrapIsolation } from '../skills/bughunt/evidence.mjs'
import { NO_ISOLATION } from './isolation.mjs'

// Whether this machine can make such mounts, asked without the code under test: a fault there must fail, not skip.
const MOUNTS = `mount -n -t tmpfs tmpfs /tmp && grep ' / / ' /proc/self/mountinfo | { read -r _ _ _ _ _ options _; mount -n -o "remount,bind,ro\${options#rw}" /; }`
const NO_LIMIT = NO_ISOLATION || (spawnSync('unshare', ['-cnpf', '--keep-caps', '--mount-proc', 'sh', '-c', MOUNTS]).status === 0
  ? false : 'this machine cannot make mounts read-only without root')

const cases = {
  'its bin folder is on PATH': ({ work }) => { process.env.PATH += delimiter + join(work, 'bin') },
  'the way to it goes through a link': ({ root, work }) => {
    fs.symlinkSync(work, join(root, 'link'))
    process.env.TMPDIR = join(root, 'link')
  },
  'node_modules is a link to it': ({ repo, work }) => fs.symlinkSync(work, join(repo, 'node_modules')),
}
for (const [name, arrange] of Object.entries(cases)) await test(`a run is limited when TMPDIR is a folder in /tmp and ${name}`, { skip: NO_LIMIT }, () => {
  // In /tmp whatever TMPDIR is now: the temporary folder has to lie in another shared folder.
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/private-files-tmpdir-'))
  const kept = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR }
  try {
    const work = join(root, 'work'), own = join(work, 'export'), repo = join(root, 'repo')
    for (const folder of [own, repo, join(work, 'bin')]) fs.mkdirSync(folder, { recursive: true })
    process.env.TMPDIR = work
    const before = limitFiles([own], repo)
    assert.ok(before.args, `the same folders without the needed one: ${before.problem}`)

    arrange({ root, work, repo })
    const { args, problem } = limitFiles([own], repo)
    assert.ok(args, `the limit is dropped: ${problem}`)
    const script = `const fs = require('fs'), path = require('path')
      const wrote = folder => { try { fs.writeFileSync(path.join(folder, 'probe'), 'x'); return 'yes' } catch (error) { return error.code } }
      console.log(JSON.stringify(process.argv.slice(1).map(wrote)))`
    const [program, ...rest] = wrapIsolation([process.execPath, '-e', script, work, own, repo], 20_000, args)
    const run = spawnSync(program, rest, { cwd: own, env: sandboxEnv(), encoding: 'utf8', timeout: 30_000 })
    assert.equal(run.status, 0, run.stdout + run.stderr)
    assert.deepEqual(JSON.parse(run.stdout), ['yes', 'yes', 'EROFS'])
    assert.equal(fs.existsSync(join(work, 'probe')), false, 'the temporary folder of the run is private')
  } finally {
    for (const [key, value] of Object.entries(kept)) if (value === undefined) delete process.env[key]; else process.env[key] = value
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await test('a temporary folder in the repo that a commit makes a link does not lift the limit', { skip: NO_LIMIT }, () => {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/private-files-tmpdir-')), TMPDIR = process.env.TMPDIR
  try {
    const own = join(root, 'export'), repo = join(root, 'repo'), link = join(repo, 'tmp')
    for (const folder of [own, repo]) fs.mkdirSync(folder)
    for (const target of ['.', '/', '/usr', '..', null]) {
      process.env.TMPDIR = target ? link : 'tmp' // a relative path at last, to a folder
      if (target) fs.symlinkSync(target, link); else fs.mkdirSync(link)
      const { args, env, problem } = limitFiles([own], repo)
      assert.ok(args, `${target}: ${problem}`)
      const script = `const fs = require('fs'), wrote = folder => { try { fs.writeFileSync(folder + '/probe', 'x'); return 'yes' } catch (error) { return error.code } }
        console.log(JSON.stringify([require('os').tmpdir(), ...process.argv.slice(1)].map(wrote)))`
      const [program, ...rest] = wrapIsolation([process.execPath, '-e', script, own, repo], 20_000, args)
      const run = spawnSync(program, rest, { cwd: own, env: { ...sandboxEnv(), ...env }, encoding: 'utf8', timeout: 30_000 })
      assert.equal(run.stdout.trim(), '["yes","yes","EROFS"]', target + run.stderr)
      fs.renameSync(link, join(root, `was-${fs.readdirSync(root).length}`))
    }
  } finally {
    if (TMPDIR === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = TMPDIR
    fs.rmSync(root, { recursive: true, force: true })
  }
})
