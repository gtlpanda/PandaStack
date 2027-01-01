// A run of code under review can write only in its own folders and a private temporary folder.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { isolation, limitFiles, sandboxEnv, wrapIsolation } from '../skills/bughunt/evidence.mjs'
import { NO_LIMIT, NO_OWN_ROOT, ROOTS } from './file-limit.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const skill = join(REPO, 'graphs/hunt/skills/bughunt')
const put = (file, text, mode) => { fs.mkdirSync(dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }) }
const temporary = (work, parent = tmpdir()) => {
  const root = fs.realpathSync(fs.mkdtempSync(join(parent, 'private-files-')))
  try { return work(root) } finally { fs.rmSync(root, { recursive: true, force: true }) }
}
const command = (program, args, options) => {
  const result = spawnSync(program, args, { encoding: 'utf8', timeout: 60_000, ...options })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout.trim()
}
// Runs a test once for each "/" that a limited run can have.
let inRoot = 'own'
const eachRoot = async (name, { skip }, work) => {
  for (const [root, missing] of Object.entries(ROOTS)) await test(`${name} (${root} root)`, { skip: missing || skip }, () => { inRoot = root; return work() })
}
const limit = (own, repo) => limitFiles(own, repo, [inRoot])
// Runs a script in the limited sandbox and returns what it prints as JSON.
const limited = (own, repo, script, args = [], cwd = own[0]) => {
  const { args: files, problem } = limit(own, repo)
  assert.ok(files, problem)
  const [program, ...rest] = wrapIsolation([process.execPath, '-e', script, ...args], 20_000, files)
  return JSON.parse(command(program, rest, { cwd, env: sandboxEnv() }))
}

const tryWrites = `const fs = require('fs'), path = require('path')
const wrote = folder => { try { fs.writeFileSync(path.join(folder, 'private-files-probe'), 'x'); return 'yes' } catch (error) { return error.code } }
`

await eachRoot('a run writes in its own folders and nowhere else', { skip: NO_LIMIT }, () => temporary(root => {
  const own = join(root, 'export'), capture = join(root, 'repo/.git/capture'), repo = join(root, 'repo')
  for (const folder of [own, capture, join(repo, 'node_modules/pkg'), join(root, 'neighbour')]) fs.mkdirSync(folder, { recursive: true })
  fs.symlinkSync(join(repo, 'node_modules'), join(own, 'link'))
  put(join(repo, 'code.txt'), 'the code')
  const outside = [repo, join(repo, 'node_modules/pkg'), join(own, 'link/pkg'), join(repo, '.git'), homedir(), '/var/tmp', REPO, '/']
  const result = limited([own, capture], repo, `${tryWrites}
    const [own, capture, neighbour, code, ...outside] = process.argv.slice(1)
    fs.writeFileSync('relative', 'x')
    console.log(JSON.stringify({ own: [own, capture].map(wrote), outside: outside.map(wrote), neighbour: fs.existsSync(neighbour), code: fs.readFileSync(code, 'utf8'), cwd: process.cwd() }))`,
  [own, capture, join(root, 'neighbour'), join(repo, 'code.txt'), ...outside])
  assert.deepEqual(result.own, ['yes', 'yes'])
  // In a root of its own the run writes in a view of the home folder.
  assert.deepEqual(result.outside, outside.map(path => path === homedir() && inRoot === 'own' ? 'yes' : 'EROFS'))
  assert.equal(fs.existsSync(join(homedir(), 'private-files-probe')), false)
  assert.deepEqual([result.neighbour, result.code, result.cwd], [false, 'the code', inRoot === 'own' ? limit([own, capture], repo).args[1] : own])
  for (const file of [join(own, 'private-files-probe'), join(capture, 'private-files-probe'), join(own, 'relative')]) assert.ok(fs.existsSync(file), file)
}))

await eachRoot('shared folders are private: nothing of them is seen inside, and nothing comes out', { skip: NO_LIMIT }, () => temporary(root => {
  const own = join(root, 'export'), repo = join(root, 'repo')
  for (const folder of [own, repo]) fs.mkdirSync(folder)
  const shared = ['/tmp', '/dev/shm', '/run', '/mnt/wsl', '/mnt/wslg', join(homedir(), '.local/state')].filter(path => fs.existsSync(path))
  const result = limited([own], repo, `${tryWrites}
    const shared = process.argv.slice(1)
    console.log(JSON.stringify(shared.map(folder => [fs.readdirSync(folder), wrote(folder)])))`, shared)
  // The folder that leads to the export and the repo is the only thing in /tmp.
  const seen = Object.fromEntries(shared.map((folder, i) => [folder, result[i][0]]))
  for (const [folder, entries] of Object.entries(seen)) {
    if (!root.startsWith(folder + '/')) assert.deepEqual(entries, [], folder)
    else assert.ok(!entries.some(name => name.includes('private-files-probe') || name.startsWith('keep') || name.startsWith('own-')), folder)
  }
  assert.deepEqual(result.map(row => row[1]), shared.map(() => 'yes'))
  for (const folder of shared) assert.equal(fs.existsSync(join(folder, 'private-files-probe')), false, folder)
}))

await eachRoot('a run cannot take the limit back, not even in a user namespace of its own', { skip: NO_LIMIT }, () => temporary(root => {
  const own = join(root, 'export'), repo = join(root, 'repo')
  for (const folder of [own, repo]) fs.mkdirSync(folder)
  const attempts = ['mount -o remount,bind,rw "$1"', 'mount -o remount,rw "$1"', 'umount "$1"', 'umount -l /tmp', 'umount -l /',
    'mount --bind "$1" /mnt && set -- /mnt', 'mount --rbind / /mnt && set -- "/mnt$1"', 'true']
  const result = limited([own], repo, `const { spawnSync } = require('child_process')
    const [repo, ...attempts] = process.argv.slice(1), out = []
    for (const attempt of attempts) for (const prefix of [[], ['unshare', '-rm'], ['unshare', '-rmpf', '--mount-proc']]) {
      const args = [...prefix, 'sh', '-c', attempt + '; echo x > "$1/private-files-probe"', 'sh', repo]
      out.push(spawnSync(args[0], args.slice(1)).status)
    }
    console.log(JSON.stringify(out))`, [repo, ...attempts])
  assert.equal(result.length, attempts.length * 3)
  assert.ok(result.every(status => status !== 0), JSON.stringify(result))
  assert.deepEqual(fs.readdirSync(repo), [])
}))

await eachRoot('any path works, and tools that lie in a shared folder stay there, read-only', { skip: NO_LIMIT }, () => temporary(root => {
  const path = process.env.PATH, temp = process.env.TMPDIR
  for (const name of ['a b', "it's $HOME `x`", 'new\nline', 'tab\t"q" *', '-n', 'back\\040slash']) {
    const base = join(root, name), own = join(base, 'export'), repo = join(base, 'repo'), bin = join(base, 'bin'), tmp = join(base, 'tmp')
    for (const folder of [own, repo, tmp]) fs.mkdirSync(folder, { recursive: true })
    put(join(bin, 'fixture-tool'), '#!/bin/sh\necho "tool runs"\n', 0o755)
    put(join(tmp, 'theirs'), '')
    process.env.PATH = path + delimiter + bin
    process.env.TMPDIR = tmp
    try {
      const result = limited([own], repo, `${tryWrites}
        const [own, repo, bin] = process.argv.slice(1), tmp = require('os').tmpdir()
        console.log(JSON.stringify([require('child_process').execFileSync('fixture-tool', { encoding: 'utf8' }), wrote(own), wrote(repo), wrote(bin), fs.readdirSync(tmp), wrote(tmp)]))`,
      [own, repo, bin])
      assert.deepEqual(result, ['tool runs\n', 'yes', 'EROFS', 'EROFS', [], 'yes'], JSON.stringify(name))
      assert.deepEqual(fs.readdirSync(tmp), ['theirs'])
    } finally {
      process.env.PATH = path
      if (temp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = temp
    }
  }
}))

await eachRoot('a link in the repo does not choose what a run gets from a shared folder', { skip: NO_LIMIT }, () => temporary(root => {
  const own = join(root, 'export'), repo = join(root, 'repo'), kept = { PATH: process.env.PATH, VIRTUAL_ENV: process.env.VIRTUAL_ENV }
  for (const folder of [own, repo]) fs.mkdirSync(folder)
  put(join(root, 'other/file'), 'not for the run')
  put(join(repo, 'inside/file'), 'the repo')
  fs.symlinkSync('../other', join(repo, 'node_modules'))
  fs.symlinkSync('inside', join(repo, 'near'))
  try {
    // Also when a path that the user chose goes through that link.
    process.env.PATH += delimiter + join(repo, 'node_modules')
    process.env.VIRTUAL_ENV = join(repo, 'node_modules')
    const read = "const fs = require('fs'); console.log(JSON.stringify(process.argv.slice(1).map(path => { try { return fs.readFileSync(path, 'utf8') } catch (error) { return error.code } })))"
    assert.deepEqual(limited([own], repo, read, [join(repo, 'node_modules/file'), join(root, 'other/file'), join(repo, 'near/file')]), ['ENOENT', 'ENOENT', 'the repo'])
  } finally {
    for (const [name, value] of Object.entries(kept)) if (value === undefined) delete process.env[name]; else process.env[name] = value
  }
}))

await test('a cache is a view, and never makes the repo writable', { skip: NO_LIMIT }, () => {
  // In a namespace of its own, because a cache lies outside the shared folders. The path has every character that has a
  // meaning in the options of an overlay. The cache holds the repo and the run's folder, is the repo, or lies in it.
  const inner = `import { limitFiles, wrapIsolation, sandboxEnv } from ${JSON.stringify(join(skill, 'evidence.mjs'))}
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
const cache = '/mnt/a:b,c\\\\d e=f', repo = cache + '/repo', own = cache + '/export', out = [], folders = [cache, repo, repo + '/inside', own]
for (const folder of folders) fs.mkdirSync(folder, { recursive: true })
fs.writeFileSync(cache + '/old', 'before')
const script = "const fs = require('fs'); let old = 'before'; try { fs.writeFileSync(process.argv[1] + '/old', 'by the run'); old = fs.readFileSync(process.argv[1] + '/old', 'utf8') } catch {}; console.log(JSON.stringify([old, ...process.argv.slice(1).map(path => { try { fs.writeFileSync(path + '/new', 'x'); return 'yes' } catch (error) { return error.code } })]))"
// The last one has a mount in it, so it cannot become a view.
for (const path of [cache, repo, repo + '/inside', '/mnt/mounted']) {
  process.env.GOCACHE = path
  const { args, problem } = limitFiles([own], repo)
  if (!args) { out.push(problem); continue }
  const [program, ...rest] = wrapIsolation([process.execPath, '-e', script, ...folders], 20000, args), run = spawnSync(program, rest, { cwd: own, env: sandboxEnv(), encoding: 'utf8' })
  out.push([...JSON.parse(run.stdout || JSON.stringify([run.stderr])), fs.readFileSync(cache + '/old', 'utf8'), ...folders.map(folder => fs.existsSync(folder + '/new'))])
  fs.rmSync(own + '/new', { force: true })
}
console.log(JSON.stringify(out))`
  const setup = 'mount -n -t tmpfs tmpfs /mnt && mkdir -p /mnt/mounted/sub && mount -n -t tmpfs tmpfs /mnt/mounted/sub && exec setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all "$@"'
  const out = JSON.parse(command('unshare', ['-cm', '--keep-caps', 'sh', '-c', setup, 'sh', process.execPath, '--input-type=module', '-e', inner]))
  const outside = ['before', false, false, false, true], readOnly = ['before', 'EROFS', 'EROFS', 'EROFS', 'yes', ...outside]
  assert.deepEqual(out, [['by the run', 'yes', 'EROFS', 'EROFS', 'yes', ...outside], readOnly, readOnly, readOnly])
})

await eachRoot('a tool behind links finds the rest of itself', { skip: NO_LIMIT }, () => temporary(root => {
  const path = process.env.PATH, own = join(root, 'export'), repo = join(root, 'repo')
  for (const folder of [own, repo, join(root, 'profiles')]) fs.mkdirSync(folder)
  put(join(root, 'store/tool-1/lib/part'), 'all of it')
  put(join(root, 'store/tool-1/bin/fixture-tool'), '#!/bin/sh\ncat "${0%/*}/../lib/part"\n', 0o755)
  fs.symlinkSync('../store/tool-1', join(root, 'profiles/profile-1'))
  fs.symlinkSync('profile-1', join(root, 'profiles/profile'))
  fs.symlinkSync(join(root, 'profiles/profile'), join(root, 'mine'))
  put(join(root, 'environment/lib/module'), 'the module')
  const before = process.env.VIRTUAL_ENV
  process.env.PATH = path + delimiter + join(root, 'mine/bin')
  process.env.VIRTUAL_ENV = join(root, 'environment')
  try {
    assert.equal(limited([own], repo, "console.log(JSON.stringify(require('child_process').execFileSync('fixture-tool', { encoding: 'utf8' })))"), 'all of it')
    assert.equal(limited([own], repo, "console.log(JSON.stringify(require('fs').readFileSync(process.env.VIRTUAL_ENV + '/lib/module', 'utf8')))"), 'the module')
  } finally {
    process.env.PATH = path
    if (before === undefined) delete process.env.VIRTUAL_ENV
    else process.env.VIRTUAL_ENV = before
  }
}))

await eachRoot('a path that a commit can make odd stops nothing and does not lift the limit', { skip: NO_LIMIT }, () => temporary(root => {
  const own = join(root, 'export'), repo = join(root, 'repo'), before = process.env.VIRTUAL_ENV
  for (const folder of [own, repo, join(root, 'far/away/inner'), join(root, 'far/away/target')]) fs.mkdirSync(folder, { recursive: true })
  put(join(root, 'far/away/target/file'), 'found')
  fs.symlinkSync('far/away/inner', join(root, 'x'))
  fs.symlinkSync('x/../target', join(root, 'through')) // the kernel goes to far/away/target, plain text says ./target
  fs.symlinkSync('loop', join(root, 'loop'))
  fs.symlinkSync('nowhere', join(root, 'broken'))
  const read = "let text = null; try { text = require('fs').readFileSync(process.env.VIRTUAL_ENV + '/file', 'utf8') } catch {}; console.log(JSON.stringify([text]))"
  try {
    for (const [path, readable] of Object.entries({ through: true, 'x/../target': true, loop: false, broken: false, 'far/away/target/file': false })) {
      const link = join(repo, 'node_modules')
      fs.rmSync(link, { force: true })
      fs.symlinkSync('../' + path, link)
      process.env.VIRTUAL_ENV = root + '/' + path
      const [text] = limited([own], repo, read)
      if (!readable) assert.equal(text, null, path)
    }
    // A link of the system that says "<path> (deleted)": it is a folder, and its path leads nowhere.
    const gone = join(root, 'gone')
    fs.mkdirSync(gone)
    const open = fs.openSync(gone, 'r')
    fs.rmdirSync(gone)
    process.env.VIRTUAL_ENV = `/proc/self/fd/${open}`
    try { assert.deepEqual(limited([own], repo, read), [null]) } finally { fs.closeSync(open) }
  } finally {
    if (before === undefined) delete process.env.VIRTUAL_ENV
    else process.env.VIRTUAL_ENV = before
  }
}))

const RUNTIME = `/run/user/${process.getuid?.()}`
const NO_RUNTIME = NO_LIMIT || ((() => { try { fs.accessSync(RUNTIME, fs.constants.W_OK); return false } catch { return 'this machine has no runtime folder for the user' } })())
await eachRoot('a tool in the runtime folder of the user is there, a socket is not, whatever leads to it', { skip: NO_RUNTIME }, async () => {
  const base = fs.mkdtempSync(join(RUNTIME, 'private-files-')), server = createServer(), kept = { PATH: process.env.PATH, VIRTUAL_ENV: process.env.VIRTUAL_ENV }
  try {
    put(join(base, 'tool/bin/fixture-tool'), '#!/bin/sh\necho "tool runs"\n', 0o755)
    fs.mkdirSync(join(base, 'service/deep/bin'), { recursive: true })
    await new Promise((done, failed) => server.once('error', failed).listen(join(base, 'service/deep/socket'), done))
    temporary(root => {
      const own = join(root, 'export'), repo = join(root, 'repo')
      for (const folder of [own, repo]) fs.mkdirSync(folder)
      const look = "let tool = null; try { tool = require('child_process').execFileSync('fixture-tool', { encoding: 'utf8' }) } catch {}; console.log(JSON.stringify([tool, require('fs').existsSync(process.argv[1])]))"
      const cases = {
        'a link that a commit holds': () => fs.symlinkSync(join(base, 'service'), join(repo, 'node_modules')),
        'the runtime folder itself': () => { process.env.VIRTUAL_ENV = RUNTIME },
        'a toolchain folder': () => { process.env.VIRTUAL_ENV = join(base, 'service') },
        'the folder above bin': () => { process.env.PATH += delimiter + join(base, 'service/deep/bin') },
        'a bin that is not there': () => { process.env.PATH += delimiter + join(base, 'service/bin') },
      }
      for (const [name, arrange] of Object.entries(cases)) {
        process.env.PATH = kept.PATH + delimiter + join(base, 'tool/bin')
        arrange()
        assert.deepEqual(limited([own], repo, look, [join(base, 'service/deep/socket')]), ['tool runs\n', false], name)
      }
    })
  } finally {
    server.close()
    fs.rmSync(base, { recursive: true, force: true })
    for (const [name, value] of Object.entries(kept)) if (value === undefined) delete process.env[name]; else process.env[name] = value
  }
})

await eachRoot("a run reaches none of the user's terminals and System V queues", { skip: NO_LIMIT || (spawnSync('ipcmk', ['--version']).status !== 0 && 'ipcmk is not installed') }, () => temporary(root => {
  const own = join(root, 'export'), repo = join(root, 'repo')
  for (const folder of [own, repo]) fs.mkdirSync(folder)
  const queue = command('ipcmk', ['-Q']).match(/\d+$/)[0]
  try {
    const [removed, terminals, tty] = limited([own], repo, `const { spawnSync } = require('child_process'), fs = require('fs')
      let tty = 'opened'; try { fs.openSync('/dev/tty', 'w') } catch (error) { tty = error.code }
      console.log(JSON.stringify([spawnSync('ipcrm', ['-q', process.argv[1]]).status === 0, fs.readdirSync('/dev/pts'), tty]))`, [queue])
    assert.deepEqual([removed, terminals, tty], [false, ['ptmx'], 'ENXIO'])
  } finally { command('ipcrm', ['-q', queue]) }
}))

await eachRoot("a run started from a terminal does not hold it", { skip: NO_LIMIT || (spawnSync('script', ['--version']).status !== 0 && 'script is not installed') }, () => temporary(root => {
  const own = join(root, 'export'), repo = join(root, 'repo')
  for (const folder of [own, repo]) fs.mkdirSync(folder)
  const open = "let tty = 'opened'; try { require('fs').openSync('/dev/tty', 'w') } catch (error) { tty = error.code }; require('fs').writeFileSync('tty-' + process.argv[1], tty)"
  const inside = wrapIsolation([process.execPath, '-e', open, 'inside'], 20_000, limit([own], repo).args)
  // `script` gives its command a terminal of its own.
  put(join(root, 'start.mjs'), `import { spawnSync } from 'node:child_process'
for (const [program, ...args] of ${JSON.stringify([[process.execPath, '-e', open, 'outside'], inside])}) spawnSync(program, args, { stdio: 'inherit', cwd: ${JSON.stringify(own)} })
`)
  command('script', ['-qec', `'${process.execPath}' '${join(root, 'start.mjs')}'`, '/dev/null'], { env: sandboxEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
  assert.deepEqual(['outside', 'inside'].map(name => fs.readFileSync(join(own, 'tty-' + name), 'utf8')), ['opened', 'ENXIO'])
}))

// In the suite run of a hunt every mount is read-only already, so none can stay writable.
const LIMITED = !NO_LIMIT && /^(\S+ ){4}\/dev ro[, ]/m.test(fs.readFileSync('/proc/self/mountinfo', 'utf8')) && 'this suite is itself limited: /dev is read-only'
await eachRoot('one mount that stays writable means that the run is not limited', { skip: NO_LIMIT || LIMITED }, () => temporary(root => {
  const path = process.env.PATH, own = join(root, 'export'), repo = join(root, 'repo')
  for (const folder of [own, repo]) fs.mkdirSync(folder)
  assert.ok(limit([own], repo).args)
  // Stand-ins for mount, which act as the real one but for the case given here.
  for (const [name, wrong] of Object.entries({ refuses: '*remount*" /dev") exit 32;;', 'does nothing': '*remount*) exit 0;;', 'skips one': '*remount*" /dev") exit 0;;', 'no private folder': '*tmpfs*) exit 32;;', 'one shared folder': `*"tmpfs /dev/shm") exit 32;; *"tmpfs /tmp") me=$(cat "$0"); PATH='${path}' command mount "$@"; mkdir -p "\${0%/*}"; printf "%s\\n" "$me" > "$0"; chmod 755 "$0"; exit;;`, 'no folder put back': '*--bind*) exit 32;;' })) {
    put(join(root, name, 'mount'), `#!/bin/sh\ncase "$*" in ${wrong} esac\nPATH='${path}' exec mount "$@"\n`, 0o755)
    process.env.PATH = join(root, name) + delimiter + path
    try {
      const { args, problem } = limit([own], repo)
      assert.deepEqual([args, typeof problem, problem.length > 0], [null, 'string', true], name)
      if (name === 'one shared folder') assert.equal(problem, 'the files outside the run could not be made read-only: /dev/shm')
      if (name === 'skips one') assert.equal(problem, '/dev is still writable')
      if (name === 'does nothing') assert.match(problem, / is still writable$/)
    } finally { process.env.PATH = path }
  }
}))

await eachRoot('a trial that says nothing means that the run is not limited', { skip: NO_LIMIT }, () => temporary(root => {
  const own = join(root, 'export'), repo = join(root, 'repo'), PATH = process.env.PATH
  for (const folder of [own, repo]) fs.mkdirSync(folder)
  try {
    for (const says of ['', 'true', '{}']) {
      put(join(root, 'tools/unshare'), `#!/bin/sh\necho '${says}'\n`, 0o755)
      process.env.PATH = join(root, 'tools') + delimiter + PATH
      const { args, problem } = limit([own], repo)
      assert.deepEqual([args, problem], [null, 'the trial ended with exit 0'], says)
    }
  } finally { process.env.PATH = PATH }
}))

await eachRoot('a run whose mounts cannot be read does not start, also when the trial could read them', { skip: NO_LIMIT }, () => temporary(root => {
  const own = join(root, 'export'), repo = join(root, 'repo'), tools = join(root, 'tools'), broken = join(own, 'broken'), PATH = process.env.PATH
  for (const folder of [own, repo]) fs.mkdirSync(folder)
  put(join(tools, 'awk'), `#!/bin/sh\n[ ! -e ${broken} ] || exit 2\nexec ${command('sh', ['-c', 'command -v awk'])} "$@"\n`, 0o755)
  try {
    process.env.PATH = tools + delimiter + PATH
    const { args, problem } = limit([own], repo)
    assert.ok(args, problem)
    fs.writeFileSync(broken, '')
    const [program, ...rest] = wrapIsolation(['touch', join(own, 'started')], 20_000, args)
    const run = spawnSync(program, rest, { cwd: own, env: sandboxEnv(), encoding: 'utf8' })
    assert.equal(run.status, 125, run.stdout + run.stderr)
    assert.equal(fs.existsSync(join(own, 'started')), false)
  } finally { process.env.PATH = PATH }
}))

await test('extra mounts: one with a space in its path becomes read-only, one with a path that cannot be read stops the limit', { skip: NO_LIMIT }, () => temporary(root => {
  const own = join(root, 'export'), repo = join(root, 'repo'), extra = { 'with space': 'EROFS', 'with 2 digits 7': 'EROFS', 'with\ttab': null, 'with\\backslash': null, 'with\nline': null }
  for (const folder of [own, repo]) fs.mkdirSync(folder)
  // Outside the temporary folder, so that nothing hides the mount: in a namespace of its own, over a folder of the system.
  const inner = `import { limitFiles, wrapIsolation, sandboxEnv } from ${JSON.stringify(join(skill, 'evidence.mjs'))}
import { spawnSync } from 'node:child_process'
const [own, repo, extra] = process.argv.slice(1), files = limitFiles([own], repo).args
if (!files) { console.log('null'); process.exit() }
const script = "try { require('fs').writeFileSync(process.argv[1] + '/x', 'x'); console.log('yes') } catch (error) { console.log(error.code) }"
const [program, ...args] = wrapIsolation([process.execPath, '-e', script, extra], 20000, files)
console.log(spawnSync(program, args, { cwd: own, env: sandboxEnv(), encoding: 'utf8' }).stdout.trim())`
  for (const [name, expected] of Object.entries(extra)) {
    // The first mount at the path is hidden by the second, which has more limits: its line must not count.
    const setup = 'mount -n -t tmpfs tmpfs /mnt && mkdir "/mnt/$1" && mount -n -t tmpfs tmpfs "/mnt/$1" && mount -n -t tmpfs -o nosuid,nodev,noexec tmpfs "/mnt/$1" && shift && exec setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all "$@"'
    const out = command('unshare', ['-cm', '--keep-caps', 'sh', '-c', setup, 'sh', name, process.execPath, '--input-type=module', '-e', inner, own, repo, '/mnt/' + name])
    assert.equal(out, String(expected), JSON.stringify(name))
  }
}))

await test('without a limit the sandbox command is the one it always was', { skip: NO_ISOLATION }, () => {
  assert.deepEqual(wrapIsolation(['a', 'b c'], 1500), ['unshare', '-cnpf', '--keep-caps', '--kill-child', '--mount-proc', 'sh', '-c',
    'ip link set lo up || exit 125; exec setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all timeout -s KILL "$@"', 'sh', '2', 'a', 'b c'])
})

await test('evidence says for every run whether its files were limited, and still runs where they cannot be', { skip: NO_LIMIT }, () => temporary(root => {
  const repo = join(root, 'repo'), git = (...args) => command('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args])
  fs.mkdirSync(repo)
  git('init', '-q', '-b', 'main')
  put(join(repo, 'package.json'), '{"type":"module","scripts":{"test":"node suite.test.mjs"}}')
  // In a limited run pnpm must keep the user's store, whatever the repo says, and may install before the suite when the run
  // has a view of that store: it can write there, and nothing of it comes out.
  const store = join(root, 'pnpm/store')
  put(join(store, 'v11/files/00/package'), 'a package')
  put(join(repo, 'suite.test.mjs'), `import fs from 'node:fs'
let limited = false; try { fs.accessSync(${JSON.stringify(repo)}, fs.constants.W_OK) } catch { limited = true }
const { pnpm_config_store_dir: store, pnpm_config_verify_deps_before_run: install } = process.env
let view = false; if (limited) try { fs.writeFileSync(store + '/v11/new', 'x'); view = true } catch {}
console.log(JSON.stringify({ limited, view, store, install }))
const go = process.env.GOCACHE ?? process.env.HOME + '/.cache/go-build'
if (limited) { fs.mkdirSync(go, { recursive: true }); fs.writeFileSync(go + '/entry', 'x') } // Go needs this
if (store !== (limited ? ${JSON.stringify(store)} : undefined)) process.exit(1)
if (limited && fs.readFileSync(store + '/v11/files/00/package', 'utf8') !== 'a package') process.exit(1)
// Only a suite, which gets this folder, lets pnpm install.
const suite = Boolean(process.env.VERIFY_EVIDENCE_DIR)
if (install !== (!suite || (limited && !view) ? 'false' : undefined) || (limited && view !== !fs.existsSync(${JSON.stringify(join(repo, 'no-overlay'))}))) process.exit(1)
`)
  put(join(repo, 'autobuild.json'), '{"runners":{"node":{"command":"node"}}}')
  put(join(repo, 'features.json'), '{"features":[{"id":"A1","testKind":"node"}]}')
  put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
  git('add', '.'); git('commit', '-qm', 'base'); git('checkout', '-q', '-b', 'feature')
  put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a - b\n')
  git('add', '.'); git('commit', '-qm', 'feature')
  const state = dirname(command(process.execPath, [join(skill, 'intake.mjs'), repo]).split('\n')[0])
  put(join(state, 'repro/F1/repro.json'), '{"test_file":"tests/f1.test.mjs"}')
  put(join(state, 'repro/F1/files/tests/f1.test.mjs'), `import assert from 'node:assert/strict'
import { sum } from '../sum.mjs'
import fs from 'node:fs'
import os from 'node:os'
fs.rmdirSync(fs.mkdtempSync(os.tmpdir() + '/f1-'))
assert.equal(sum(2, 2), 4, 'BUGHUNT-F1 sum subtracts')
`)
  put(join(repo, 'node_modules/.modules.yaml'), '{\n  "storeDir": "/the user/store/v11",\n  "skipped": []\n}')
  const intake = JSON.parse(fs.readFileSync(join(state, 'intake.json'), 'utf8')), { key } = intake, fix = join(state, 'fix')
  const flip = { id: 'A1', test: 'suite.test.mjs' }
  fs.writeFileSync(join(state, 'intake.json'), JSON.stringify({ ...intake, acceptance: { file: 'features.json', flips: [flip] } }))
  writeLedger(join(state, 'ledger.json'), { ...emptyLedger(key), target: intake.target, acceptance: [{ ...flip, verdict: null, reason: null }] })
  git('worktree', 'add', '-qb', `bughunt/${key}`, fix, 'HEAD')
  put(join(fix, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
  // A mount that fails, and one that says it worked and did nothing.
  put(join(root, 'fails/mount'), '#!/bin/sh\nexit 32\n', 0o755)
  put(join(root, 'lies/mount'), '#!/bin/sh\nexit 0\n', 0o755)
  // A machine without overlays: still limited, and the store is only read.
  put(join(root, 'plain/mount'), `#!/bin/sh\ncase " $* " in *' overlay '*) exit 32;; esac\nexec ${command('sh', ['-c', 'command -v mount'])} "$@"\n`, 0o755)
  // One that gives the run a writable folder in place of the view.
  put(join(root, 'swaps/mount'), `#!/bin/sh\nfor last; do :; done\ncase " $* " in *userxattr*) exec ${command('sh', ['-c', 'command -v mount'])} -n -t tmpfs tmpfs "$last";; esac\nexec ${command('sh', ['-c', 'command -v mount'])} "$@"\n`, 0o755)
  const best = NO_OWN_ROOT ? 'machine' : 'own'
  for (const [folder, files, inRoot] of [[null, 'export-only', best], ['plain', 'export-only', 'machine'], ['fails', 'not limited'], ['lies', 'not limited'], ['swaps', 'not limited'], ['link', 'export-only', best]]) {
    const limited = files === 'export-only'
    // Each round is a hunt of its own: that files were not limited stays on record for a head.
    fs.rmSync(join(state, 'evidence'), { recursive: true, force: true })
    if (folder === 'plain') put(join(repo, 'no-overlay'), ''); else fs.rmSync(join(repo, 'no-overlay'), { force: true })
    const env = { ...process.env, PNPM_HOME: join(root, 'pnpm'), PATH: (folder ? join(root, folder) + delimiter : '') + process.env.PATH }
    // A home folder with a longer path than this tool: the run gets the tool back before it makes the view.
    if (folder === 'plain') { env.HOME = join(root, 'a home without overlays'); fs.mkdirSync(env.HOME) }
    // The temporary folder of the user lies in the repo, and a commit made it a link to a folder where nothing can be made.
    if (folder === 'link') { fs.symlinkSync('/usr', join(repo, 'tmp')); env.TMPDIR = join(repo, 'tmp') }
    const evidence = action => spawnSync(process.execPath, [join(skill, 'evidence.mjs'), action, state, ...(action === 'recheck' ? [] : ['F1'])], { encoding: 'utf8', env }).stdout.trim().split('\n')
    for (const [action, last] of [['repro', 'EVIDENCE: REPRODUCED F1'], ['fix', 'FIX: PASS F1'], ['recheck', 'RECHECK: PASS']]) {
      const lines = evidence(action)
      assert.equal(lines.at(-1), last, lines.join('\n'))
      if (action === 'recheck') assert.ok(lines.some(line => line.startsWith('RECHECK ACCEPTANCE A1: PASS ')), lines.join('\n'))
      assert.equal(lines.filter(line => line.startsWith('FILES: not limited. ')).length, limited ? 0 : 1, lines.join('\n'))
    }
    const { runs } = JSON.parse(fs.readFileSync(join(state, 'evidence/F1.json'), 'utf8'))
    const report = command(process.execPath, [join(REPO, 'core/skills/findings/findings.mjs'), 'report', join(state, 'ledger.json'), join(state, 'evidence')])
    assert.equal(report.includes('\nFiles were not limited: '), !limited, report)
    assert.deepEqual(runs.map(run => [run.arm, run.files, run.files_root]), ['head', 'merge-base', 'fixed', 'without', 'suite with the repair'].map(arm => [arm, files, inRoot]))
    // The record says why a limited run had the "/" of the machine, and no record needs the folder that a run worked in.
    for (const run of runs) assert.equal(typeof run.files_root_problem, inRoot === 'machine' ? 'string' : 'undefined')
    assert.ok(runs.every(run => (run.command ?? []).every(part => !part.startsWith('/work'))), JSON.stringify(runs.map(run => run.command)))
    if (folder === 'link') {
      // A record from before runs had a root of their own.
      const file = join(state, 'evidence/F1.json'), old = JSON.parse(fs.readFileSync(file, 'utf8'))
      for (const run of old.runs) { delete run.files_root; delete run.files_root_problem }
      fs.writeFileSync(file, JSON.stringify(old))
      assert.equal(evidence('recheck').at(-1), 'RECHECK: PASS')
      assert.equal(command(process.execPath, [join(REPO, 'core/skills/findings/findings.mjs'), 'report', join(state, 'ledger.json'), join(state, 'evidence')]), report)
    }
    assert.equal(fs.existsSync(join(store, 'v11/new')), false, 'what a run writes in the store stays in the run')
  }
}))

// A skipped test is not seen in a passing check, so the machines that check every change must be able to make the limit.
await test("GitHub's Linux machines can limit a run, so no test of the limit is skipped there", {
  skip: process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true' ? false : 'only for the checks on GitHub'
}, () => assert.deepEqual([NO_LIMIT, NO_OWN_ROOT], [false, false]))

await test('no limit is claimed where the sandbox itself is missing', { skip: isolation().pidns && 'the sandbox works here' }, () => {
  assert.equal(limitFiles([tmpdir()], REPO).args, null)
})
