// A limited run can write settings in ~/.config, and none of it reaches the user. Chromium ends at its start where it cannot
// make a folder there. The home folder is a new one in every case: the settings of a used one would hide a fault.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_LIMIT, NO_OVERLAY, ROOTS } from './file-limit.mjs'


// Runs `prepare` and then a limited run in a namespace of its own, where the home folder is /mnt/home. `script` runs in the
// limit and prints JSON; `later` runs outside it, after the limit is tried. Returns that and what the home folder of the user holds afterwards.
function run({ prepare = '', later = '', script, env = {}, noOverlay = false, root = null }) {
  const inner = `import { limitFiles, wrapIsolation, sandboxEnv } from ${JSON.stringify(join(REPO, 'graphs/hunt/skills/bughunt/evidence.mjs'))}
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
const home = '/mnt/home', own = '/mnt/export', repo = '/mnt/repo', path = process.env.PATH
for (const folder of [home, own, repo]) fs.mkdirSync(folder)
Object.assign(process.env, { HOME: home }, ${JSON.stringify(env)})
${prepare}
if (${noOverlay}) {
  fs.mkdirSync('/mnt/bin')
  fs.writeFileSync('/mnt/bin/mount', "#!/bin/sh\\ncase \\"$*\\" in *overlay*) exit 32;; esac\\nPATH='" + path + "' exec mount \\"$@\\"\\n", { mode: 0o755 })
  process.env.PATH = '/mnt/bin:' + path
}
const { args, problem } = limitFiles([own], repo, ${root ? JSON.stringify([root]) : 'undefined'})
if (!args) throw Error(problem)
${later}
const [program, ...rest] = wrapIsolation([process.execPath, '-e', ${JSON.stringify(`const fs = require('fs'), path = require('path'), { HOME, XDG_CONFIG_HOME: xdg, CHROME_CONFIG_HOME: chrome } = process.env
const settings = xdg ?? HOME + '/.config', make = folder => { try { fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(folder + '/new', 'x'); return 'yes' } catch { return 'no' } }
${script}`)}], 20000, args)
const result = spawnSync(program, rest, { cwd: own, env: sandboxEnv(), encoding: 'utf8' })
if (result.status !== 0) throw Error(result.stderr)
console.log(JSON.stringify({ seen: JSON.parse(result.stdout), home: fs.readdirSync(home, { recursive: true }).sort() }))
process.exit()`
  const setup = 'mount -n -t tmpfs tmpfs /mnt && exec setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all "$@"'
  const result = spawnSync('unshare', ['-cm', '--keep-caps', 'sh', '-c', setup, 'sh', process.execPath, '--input-type=module', '-e', inner], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return JSON.parse(result.stdout)
}
const settings = "fs.mkdirSync(home + '/.config/tool', { recursive: true }); fs.writeFileSync(home + '/.config/tool/rc', 'of the user')"
const writes = "console.log(JSON.stringify({ browser: make((chrome ?? settings) + '/a-browser/Crash Reports'), any: make(settings + '/a-tool'), rc: fs.existsSync(settings + '/tool/rc') ? fs.readFileSync(settings + '/tool/rc', 'utf8') : null }))"
const untouched = ['.config', '.config/tool', '.config/tool/rc']

for (const [root, missing] of Object.entries(ROOTS)) await test(`a run reads the settings of the user and can add its own, which end with it (${root} root)`, { skip: missing || NO_OVERLAY }, () => {
  assert.deepEqual(run({ prepare: settings, script: writes, root }), { seen: { browser: 'yes', any: 'yes', rc: 'of the user' }, home: untouched })
})

// With a view of the whole home folder, any program can make its ~/.config there.
for (const [root, any] of [['own', 'yes'], ['machine', 'no']]) await test(`Chromium gets a private folder where the home folder has no ~/.config, and nothing is made there (${root} root)`, { skip: ROOTS[root] }, () => {
  assert.deepEqual(run({ script: writes, root }), { seen: { browser: 'yes', any, rc: null }, home: [] })
})

await test('without an overlay the settings of the user stay readable, and Chromium still gets a folder', { skip: NO_LIMIT }, () => {
  assert.deepEqual(run({ prepare: settings, script: writes, noOverlay: true }), { seen: { browser: 'yes', any: 'no', rc: 'of the user' }, home: untouched })
  assert.deepEqual(run({ script: writes, noOverlay: true }), { seen: { browser: 'yes', any: 'no', rc: null }, home: [] })
})

await test('an XDG_CONFIG_HOME of the user is not passed on: the run uses ~/.config, as before the limit', { skip: NO_OVERLAY }, () => {
  const prepare = `${settings}; fs.mkdirSync('/mnt/elsewhere')`
  assert.deepEqual(run({ prepare, env: { XDG_CONFIG_HOME: '/mnt/elsewhere' }, script: `const elsewhere = make('/mnt/elsewhere/a-tool'); ${writes.replace('{ browser', '{ xdg: xdg ?? null, elsewhere, browser')}` }),
    { seen: { xdg: null, elsewhere: 'no', browser: 'yes', any: 'yes', rc: 'of the user' }, home: untouched })
})

await test('a test in the run that sets a HOME of its own finds the settings in it', { skip: NO_LIMIT }, () => {
  const script = `fs.mkdirSync('home/.config/git', { recursive: true }); fs.writeFileSync('home/.config/git/config', '[user]\\n\\tname = of the test\\n')
const { GIT_CONFIG_GLOBAL, ...env } = process.env, git = require('child_process').spawnSync('git', ['config', '--global', 'user.name'], { env: { ...env, HOME: process.cwd() + '/home' }, encoding: 'utf8' })
console.log(JSON.stringify(git.stdout.trim()))`
  for (const prepare of ['', settings]) assert.equal(run({ prepare, script }).seen, 'of the test')
})

await test('a link in the repo at ~/.config does not choose what a run can write', { skip: NO_LIMIT }, () => {
  // The home folder lies in the repo, and a commit makes ~/.config a link to another folder of the user.
  const prepare = `process.env.HOME = repo + '/home'; fs.mkdirSync(repo + '/home'); fs.mkdirSync(home + '/documents'); fs.symlinkSync(home + '/documents', repo + '/home/.config')`
  assert.deepEqual(run({ prepare, script: "console.log(JSON.stringify([make('/mnt/home/documents'), make((chrome ?? settings) + '/a-browser')]))" }), { seen: ['no', 'yes'], home: ['documents'] })
})

for (const [root, missing] of Object.entries(ROOTS)) await test(`a socket in ~/.config leads nowhere, also one that is made later (${root} root)`, { skip: missing || NO_OVERLAY }, () => {
  const listen = "await new Promise(done => net.createServer().listen(home + '/.config/tool/socket', done))"
  const script = "require('net').connect(HOME + '/.config/tool/socket').on('connect', () => { console.log('\"reached\"'); process.exit() }).on('error', error => console.log(JSON.stringify(error.code)))"
  for (const when of [{ prepare: settings + ';' + listen }, { prepare: settings, later: listen }]) {
    assert.deepEqual(run({ ...when, script, root }), { seen: 'ECONNREFUSED', home: [...untouched, '.config/tool/socket'] })
  }
})
