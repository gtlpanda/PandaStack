// Where it can, a limited run gets a "/" of its own: the folders above its files belong to the user, its export lies at
// /work/suite (or beside it, on a machine with a /work of its own), and the whole home folder is a view. All of that or none: else it gets today's limit, and says why.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { limitFiles, sandboxEnv, wrapIsolation } from '../skills/bughunt/evidence.mjs'
import { CHECK_FILES, privateFilesArgs } from '../skills/bughunt/private-files.mjs'
import { NO_LIMIT, NO_OWN_ROOT, ROOTS } from './file-limit.mjs'

const EVIDENCE = join(REPO, 'graphs/hunt/skills/bughunt/evidence.mjs')
// A folder with an export and a repo. The home folder of `work` is `home` in it, when asked for.
async function within(work, { ownHome = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'private-root-'))), kept = { HOME: process.env.HOME, PATH: process.env.PATH }
  const home = join(root, 'home'), own = join(root, 'export'), repo = ownHome ? join(home, 'repo') : join(root, 'repo')
  for (const folder of [home, own, repo]) fs.mkdirSync(folder)
  if (ownHome) process.env.HOME = home
  try { return await work({ root, home, own, repo }) } finally {
    for (const [name, value] of Object.entries(kept)) if (value === undefined) delete process.env[name]; else process.env[name] = value
    fs.rmSync(root, { recursive: true, force: true })
  }
}
const run = (files, argv, cwd) => {
  const [program, ...args] = wrapIsolation(argv, 20_000, files.args)
  return spawnSync(program, args, { cwd, env: { ...sandboxEnv(), ...files.env }, encoding: 'utf8', timeout: 40_000 })
}
// Runs a script in the limit and returns what it prints as JSON.
const inside = (files, script, args, cwd) => {
  const result = run(files, [process.execPath, '-e', script, ...args], cwd)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return JSON.parse(result.stdout)
}
// The folder in which a run with a root of its own works.
const folderOf = files => files.args[1]
const limit = (own, repo, root) => {
  const files = limitFiles(own, repo, root ? [root] : undefined)
  assert.ok(files.args, files.problem)
  return files
}
const WROTE = "const fs = require('fs'), wrote = file => { try { fs.writeFileSync(file, 'by the run'); return 'yes' } catch (error) { return error.code } }\n"
// A tool in front of the real one. It gets the arguments of the call.
const stand = (folder, name, lines) => {
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(join(folder, name), `#!/bin/sh\n${lines}\nPATH='${process.env.PATH}':/usr/sbin:/sbin exec ${name} "$@"\n`, { mode: 0o755 })
  process.env.PATH = folder + delimiter + process.env.PATH
}

await test('the run works in a new folder, and every folder above it and above the home folder belongs to the user', { skip: NO_OWN_ROOT }, () => within(({ own, repo }) => {
  fs.mkdirSync(join(own, 'package'))
  const files = limitFiles([own], repo)
  assert.deepEqual([files.root, files.rootProblem], ['own', undefined], files.rootProblem)
  const work = folderOf(files)
  assert.match(work, /^\/work(-[23])?\/suite$/)
  assert.ok(!fs.existsSync(dirname(work)), 'the machine has no such folder')
  const script = `${WROTE}const { dirname } = require('path'), up = path => path === '/' ? ['/'] : [path, ...up(dirname(path))]
    console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(1), owners: [...new Set([...up(process.cwd()), ...up(require('os').homedir())].map(path => fs.statSync(path).uid))],
      wrote: ['here', '${work}/there', '${dirname(work)}/x', '/x', '/home/x'].map(wrote), top: fs.readdirSync('/') }))`
  const seen = inside(files, script, [join(own, 'package'), own, own + '-2', '--config=' + own, repo], join(own, 'package'))
  assert.equal(seen.cwd, join(work, 'package'))
  // Only an argument that is a path in the export leads to that folder. Any other still names the export, which is there too.
  assert.deepEqual(seen.args, [join(work, 'package'), work, own + '-2', '--config=' + own, repo])
  assert.deepEqual(seen.owners, [process.getuid()])
  assert.deepEqual(seen.wrote, ['yes', 'yes', 'EROFS', 'EROFS', fs.existsSync('/home') ? 'EROFS' : 'ENOENT'])
  assert.deepEqual([join(own, 'package/here'), join(own, 'there')].map(file => fs.readFileSync(file, 'utf8')), ['by the run', 'by the run'])
  const top = fs.readdirSync('/', { withFileTypes: true }).filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => entry.name)
  assert.deepEqual(top.filter(name => !seen.top.includes(name)), [], 'every folder of the machine is there')
}))

await test('the home folder is a view: the run writes anywhere in it, nothing comes out, and the repo in it is read-only', { skip: NO_OWN_ROOT }, () => within(({ home, own, repo }) => {
  fs.writeFileSync(join(home, 'mine'), 'of the user')
  fs.writeFileSync(join(repo, 'code'), 'the code')
  fs.mkdirSync(join(home, '.local/state'), { recursive: true })
  fs.writeFileSync(join(home, '.local/state/records'), '')
  const script = `${WROTE}const [home, repo] = process.argv.slice(1)
    const result = [home + '/mine', home + '/new', repo + '/code', repo + '/new'].map(wrote)
    // Taking the view away must not lead to the folder of the user.
    require('child_process').spawnSync('sh', ['-c', 'umount "$1"; umount -l "$1"; unshare -rm sh -c \\'umount -l "$1"; echo x > "$1/taken"\\' sh "$1"; echo x > "$1/taken"', 'sh', home])
    console.log(JSON.stringify([...result, fs.readFileSync(home + '/mine', 'utf8'), fs.readFileSync(repo + '/code', 'utf8'), fs.readdirSync(home + '/.local/state')]))`
  assert.deepEqual(inside(limit([own], repo, 'own'), script, [home, repo], own), ['yes', 'yes', 'EROFS', 'EROFS', 'by the run', 'the code', []])
  assert.deepEqual([fs.readFileSync(join(home, 'mine'), 'utf8'), fs.readdirSync(home).sort(), fs.readdirSync(repo)], ['of the user', ['.local', 'mine', 'repo'], ['code']])
}, { ownHome: true }))

// The user's sockets and pipes, held open by a program outside the run. Both sides use the file system only.
const HOLDS = `const net = require('net'), fs = require('fs'), folder = process.argv[1]
  require('child_process').execFileSync('mkfifo', [folder + '/pipe'])
  fs.openSync(folder + '/pipe', 'r+')
  net.createServer().listen(folder + '/socket', () => console.log('ready'))`
async function held(folders, work) {
  const { spawn } = await import('node:child_process'), programs = folders.map(folder => spawn(process.execPath, ['-e', HOLDS, folder], { stdio: ['ignore', 'pipe', 'inherit'] }))
  try {
    await Promise.all(programs.map(program => new Promise((done, failed) => { program.stdout.once('data', done); program.once('exit', code => failed(Error(`the program outside ended: ${code}`))) })))
    return work()
  } finally { for (const program of programs) program.kill('SIGKILL') }
}
const REACH = `const fs = require('fs'), net = require('net')
  const pipe = path => { try { fs.closeSync(fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)); return 'reached' } catch (error) { return error.code } }
  Promise.all(process.argv.slice(1).map(folder => new Promise(done => net.connect(folder + '/socket').on('connect', () => done('reached')).on('error', error => done(error.code))).then(socket => [socket, pipe(folder + '/pipe')])))
    .then(all => { console.log(JSON.stringify(all)); process.exit() })`
await test('sockets and pipes in the home folder and the shared folders lead nowhere, also ones that are made later', { skip: NO_OWN_ROOT || (spawnSync('mkfifo', ['--version']).status !== 0 && 'mkfifo is not installed') }, () => within(async ({ home, own, repo }) => {
  const made = []
  const folder = parent => { const path = fs.mkdtempSync(join(parent, 'private-root-')); made.push(path); return path }
  const shared = ['/tmp', '/dev/shm', `/run/user/${process.getuid()}`, '/mnt/wsl', '/mnt/wslg'].filter(path => { try { fs.accessSync(path, fs.constants.W_OK); return true } catch { return false } })
  try {
    for (const when of ['before', 'later']) {
      const inHome = folder(home), inRepo = folder(repo), others = shared.map(folder)
      let files = when === 'later' ? limit([own], repo, 'own') : null
      await held([inHome, inRepo, ...others], () => {
        files ??= limit([own], repo, 'own')
        const [homeSeen, repoSeen, ...rest] = inside(files, REACH, [inHome, inRepo, ...others], own)
        assert.deepEqual([homeSeen, repoSeen], [['ECONNREFUSED', 'ENXIO'], ['ECONNREFUSED', 'ENXIO']], when)
        assert.deepEqual(rest, others.map(() => ['ENOENT', 'ENOENT']), `${when}: ${others}`)
      })
    }
  } finally { for (const path of made) fs.rmSync(path, { recursive: true, force: true }) }
}, { ownHome: true }))

// A home folder that is an overlay itself, as in a container or a run, must not be taken for the view.
const HOMES = { 'on a disk': 'mkdir -p /mnt/home/disk', 'an overlay': 'mkdir -p /mnt/home /mnt/lower/disk /mnt/upper /mnt/work && mount -n -t overlay -o userxattr,lowerdir=/mnt/lower,upperdir=/mnt/upper,workdir=/mnt/work overlay /mnt/home' }
for (const [kind, makeHome] of Object.entries(HOMES)) await test(`a mount in the home folder means no root of its own: the run says so, and that mount is read-only (${kind})`, { skip: NO_OWN_ROOT }, () => {
  const inner = `import { limitFiles, wrapIsolation, sandboxEnv } from ${JSON.stringify(EVIDENCE)}
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
for (const folder of ['/mnt/export', '/mnt/repo']) fs.mkdirSync(folder)
process.env.HOME = '/mnt/home'
const files = limitFiles(['/mnt/export'], '/mnt/repo')
const script = ${JSON.stringify(WROTE + "console.log(JSON.stringify(['/mnt/home/x', '/mnt/home/disk/x'].map(wrote)))")}
const [program, ...args] = wrapIsolation([process.execPath, '-e', script], 20000, files.args)
console.log(JSON.stringify([files.root, files.rootProblem, JSON.parse(spawnSync(program, args, { cwd: '/mnt/export', env: sandboxEnv(), encoding: 'utf8' }).stdout)]))`
  const setup = 'mount -n -t tmpfs tmpfs /mnt && ' + makeHome + ' && mount -n -t tmpfs tmpfs /mnt/home/disk && exec setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all "$@"'
  const result = spawnSync('unshare', ['-cm', '--keep-caps', 'sh', '-c', setup, 'sh', process.execPath, '--input-type=module', '-e', inner], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), ['machine', 'the run got no view of /mnt/home', ['EROFS', 'EROFS']])
})

await test('first a root of its own, then the limit on that of the machine, then none, each with the reason', { skip: NO_OWN_ROOT }, () => within(({ root, home, own, repo }) => {
  const PATH = process.env.PATH, bind = 'for last; do :; done; case " $* " in'
  const cases = {
    'pivot_root fails': ['pivot_root', 'exit 1', 'machine', 'the files outside the run could not be made read-only: the new root'],
    'pivot_root does nothing': ['pivot_root', 'exit 0', 'machine', /./],
    'the machine makes no overlay': ['mount', `${bind} *" overlay "*) exit 32;; esac`, 'machine', `the run got no view of ${home}`],
    'the home folder itself in place of the view': ['mount', `${bind} *userxattr*) PATH='${PATH}' exec mount -n --bind "$last" "$last";; esac`, 'machine', `${home} is still writable`],
    'a writable folder in place of the view': ['mount', `${bind} *userxattr*) PATH='${PATH}' exec mount -n -t tmpfs tmpfs "$last";; esac`, 'machine', `${home} is still writable`],
    'no mount is made read-only': ['mount', `${bind} *remount*) exit 0;; esac`, null, / is still writable$/],
    'one folder of the machine is missing': ['mount', `${bind} *" /usr "*) exit 32;; esac`, 'machine', 'the files outside the run could not be made read-only: /usr (ro in the new root)'],
  }
  for (const [i, [name, [tool, lines, expected, reason]]] of Object.entries(cases).entries()) {
    // A shorter path than the home folder: the run gets this tool back before it makes the view.
    stand(join(root, String(i)), tool, lines)
    const { args, root: given, rootProblem, problem } = limitFiles([own], repo)
    process.env.PATH = PATH
    assert.equal(args ? given : null, expected, `${name}: ${rootProblem ?? problem}`)
    const says = expected ? rootProblem : problem
    if (typeof reason === 'string') assert.equal(says, reason, name); else assert.match(says, reason, name)
  }
}, { ownHome: true }))

await test('the trial refuses a root of another user, a home folder that is no view, and a run that starts elsewhere', { skip: NO_OWN_ROOT }, () => within(({ home, own, repo }) => {
  const config = join(home, '.config')
  fs.mkdirSync(config)
  // What the trial says in the root of the machine or the own one, when it is told to expect `root`.
  const trial = (ownRoot, root, folder) => {
    const { args, env, open, views } = privateFilesArgs([own], repo, ownRoot)
    const { status, stderr } = run({ args, env }, ['sh', '-c', 'cd "$1" && shift && exec "$@"', 'sh', folder, process.execPath, '-e', CHECK_FILES, JSON.stringify({ repo, open, views, root, asked: [] })], own)
    return [status, stderr.trim()]
  }
  const work = folderOf(privateFilesArgs([own], repo, true)), real = { run: work, home }
  assert.deepEqual([trial(false, null, own), trial(true, real, work)], [[0, ''], [0, '']])
  // On the machine's "/" all is in order but its owner, root, whom nobody in the namespace is. A view there is ~/.config.
  assert.deepEqual(trial(false, { run: own, home: config }, own), [1, 'the new root belongs to another user'])
  assert.deepEqual(trial(true, { ...real, home: own }, work), [1, `the run got no view of ${own}`])
  assert.deepEqual(trial(true, real, '/'), [1, `the run does not start in ${work}`])
}, { ownHome: true }))

await test('a home folder that cannot be a view as a whole gives no root of its own', { skip: NO_LIMIT }, () => within(({ root, own, repo }) => {
  for (const [home, reason] of [['/', /no home folder/], ['/tmp', /shared folder/], [repo, /lies in the repo/], [join(repo, 'inside'), /lies in the repo/], [own, /lies in the repo/], [join(root, 'missing'), /no home folder/]]) {
    if (home.startsWith(repo + '/')) fs.mkdirSync(home)
    process.env.HOME = home
    const files = limitFiles([own], repo)
    assert.equal(files.root, 'machine', home)
    assert.match(files.rootProblem, reason, home)
  }
}))

for (const [root, missing] of Object.entries(ROOTS)) await test(`an ended process is gone, whoever started it, and Ctrl-C works in a run (${root} root)`, { skip: missing }, () => within(({ own, repo }) => {
  const script = `const { spawnSync } = require('child_process')
    // The shell ends before the process it started, which then belongs to the first process of the namespace.
    const pid = Number(spawnSync('sh', ['-c', 'sleep 0.2 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' }).stdout), until = Date.now() + 5000
    const there = () => { try { process.kill(pid, 0); return true } catch { return false } }
    const first = there()
    while (there() && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    console.log(JSON.stringify([first, there()]))`
  const files = limit([own], repo, root)
  assert.deepEqual(inside(files, script, [], own), [true, false])
  // Not asked by node, which sets its signals back when it starts.
  const { stdout } = run(files, ['grep', 'SigIgn', '/proc/self/status'], own)
  assert.equal(parseInt(/^SigIgn:\s*([0-9a-f]+)$/m.exec(stdout)[1], 16) & 0b110, 0, 'SIGINT and SIGQUIT are not ignored')
}))
for (const [root, missing] of Object.entries(ROOTS)) await test(`a run ends with the exit code of its command, and at its time limit with 137 (${root} root)`, { skip: missing }, () => within(({ own, repo }) => {
  const files = limit([own], repo, root)
  assert.deepEqual(['exit 0', 'exit 7', 'kill -TERM $$'].map(command => run(files, ['sh', '-c', command], own).status), [0, 7, 143])
  const [program, ...args] = wrapIsolation(['sleep', '30'], 1000, files.args), started = Date.now()
  assert.equal(spawnSync(program, args, { cwd: own, env: sandboxEnv(), timeout: 20_000 }).status, 137)
  assert.ok(Date.now() - started < 10_000)
}))

await test('a run in a run gets a folder of its own beside the one of the other', { skip: NO_OWN_ROOT }, () => within(({ own, repo }) => {
  const script = `const fs = require('fs')
fs.mkdirSync('/tmp/inner/home', { recursive: true }); fs.mkdirSync('/tmp/inner/export'); fs.mkdirSync('/tmp/inner/repo')
process.env.HOME = '/tmp/inner/home'
import(${JSON.stringify(EVIDENCE)}).then(({ limitFiles }) => { const { root, rootProblem, args } = limitFiles(['/tmp/inner/export'], '/tmp/inner/repo'); console.log(JSON.stringify([root, rootProblem ?? null, args[1]])) })`
  const files = limit([own], repo, 'own'), [root, problem, inner] = inside(files, script, [], own)
  assert.deepEqual([root, problem], ['own', null])
  assert.match(inner, /^\/work-[23]\/suite$/)
  assert.notEqual(inner, folderOf(files))
}))

await test('an entry of the machine that went away since the trial does not stop the run', { skip: NO_OWN_ROOT }, () => within(({ own, repo }) => {
  const files = limit([own], repo, 'own')
  assert.match(files.args[3], /^ro \/usr$/m, 'the entries of the new root')
  files.args[3] += '\nro /gone-folder\nrw /gone-writable\nfile /gone-file\nlink /gone-link'
  const seen = inside(files, `${WROTE}console.log(JSON.stringify([...['/gone-folder/x', '/gone-writable/x'].map(wrote), ...['/gone-file', '/gone-link'].map(path => fs.existsSync(path)), wrote('here')]))`, [], own)
  assert.deepEqual(seen, ['EROFS', 'EROFS', false, false, 'yes'])
}))

for (const [root, missing] of Object.entries(ROOTS)) await test(`no process outlives its run, also one that left its session (${root} root)`, { skip: missing }, () => within(async ({ own, repo }) => {
  const files = limit([own], repo, root), beats = join(own, 'beats')
  const start = `setsid sh -c 'while :; do echo >> beats; sleep 0.05; done' >/dev/null 2>&1 & until [ -s beats ]; do sleep 0.05; done`
  for (const [end, status] of [['exit 0', 0], ['sleep 30', 137]]) {
    fs.rmSync(beats, { force: true })
    const [program, ...args] = wrapIsolation(['sh', '-c', `${start}; ${end}`], 2000, files.args)
    assert.equal(spawnSync(program, args, { cwd: own, env: { ...sandboxEnv(), ...files.env }, timeout: 20_000 }).status, status, end)
    const size = fs.statSync(beats).size
    await new Promise(done => setTimeout(done, 500))
    assert.equal(fs.statSync(beats).size, size, `${end}: the process still writes`)
  }
}))

await test('a home folder that is a link, or has odd characters in its name, is a view too', { skip: NO_OWN_ROOT }, () => within(({ root, home, own, repo }) => {
  const odd = join(root, `-h o'm"e\\ $x*[a]:,=`), link = join(root, 'link')
  fs.mkdirSync(odd)
  fs.symlinkSync(home, link)
  for (const [named, real] of [[odd, odd], [link, home]]) {
    process.env.HOME = named
    assert.deepEqual(inside(limit([own], repo, 'own'), `${WROTE}console.log(JSON.stringify([wrote(process.argv[1] + '/new'), wrote('here')]))`, [real], own), ['yes', 'yes'], named)
    assert.deepEqual(fs.readdirSync(real), [], `${named}: nothing comes out`)
  }
}))
