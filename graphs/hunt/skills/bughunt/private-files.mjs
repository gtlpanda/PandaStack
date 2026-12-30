// Limits what a sandboxed run can write: its own folders and a private temporary folder. Everything else is read-only to
// it. Used by evidence.mjs, inside the private mount namespace that `unshare --mount-proc` makes, so nothing outside the
// run ever sees one of these mounts, and no root rights are needed.
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const PANDASTACK = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..'))
// Folders every program expects to write in, and folders with sockets of services outside the sandbox: Docker, systemd
// (`systemd-run --user` starts a process outside every namespace of the run) and, in WSL, Windows programs.
const SHARED = ['/tmp', '/run', '/dev/shm', '/mnt/wsl', '/mnt/wslg']
// homedir() throws for a user without HOME and without an entry in the system's list.
const userState = () => { try { return [join(homedir(), '.local', 'state')] } catch { return [] } }
// The variables of the sandbox environment that lead to a toolchain.
const TOOLCHAIN = ['NODE_PATH', 'GOPATH', 'GOROOT', 'GOMODCACHE', 'PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'JAVA_HOME', 'CARGO_HOME', 'RUSTUP_HOME']

const inside = (folder, path) => path.startsWith(folder === sep ? sep : folder + sep)
const isFolder = path => isAbsolute(path) && existsSync(path) && statSync(path).isDirectory()

// Every path on the way from `path` to the real folder, one per link that is followed. The real folder comes first.
function linkSteps(path) {
  const steps = [resolve(path)]
  for (;;) {
    const parts = steps[0].slice(parse(steps[0]).root.length).split(sep)
    const link = parts.map((_, i) => join(sep, ...parts.slice(0, i + 1))).find(prefix => lstatSync(prefix).isSymbolicLink())
    if (!link) return steps
    steps.unshift(resolve(dirname(link), readlinkSync(link), steps[0].slice(link.length + 1)))
  }
}

/**
 * The arguments of private-files.sh for a run (`args`) and the folders in which it can write (`open`), or null when no
 * folder is free for the script's bookkeeping.
 * `writable`: the folders the run may write in. `readable`: what it needs that may lie in a shared folder.
 * Every shared folder becomes an empty private one. What the run needs from it is put back at the same path.
 */
export function privateFilesArgs(writable, readable) {
  const byLength = (a, b) => a.length - b.length
  const shared = [...new Set([...SHARED, ...userState(), tmpdir()].filter(isFolder).map(path => realpathSync(path)))].sort(byLength)
  const hidden = path => shared.some(folder => inside(folder, path))
  const own = [...new Set(writable.map(path => realpathSync(path)))].sort(byLength)
  // A tool in <folder>/bin finds the rest of itself in <folder>. One that holds a shared folder would cover the private one.
  const withRoot = path => basename(path) === 'bin' && !shared.some(folder => inside(dirname(path), folder)) ? [dirname(path), path] : [path]
  const tools = ['PATH', ...TOOLCHAIN].flatMap(name => (process.env[name] ?? '').split(delimiter))
    .concat(dirname(process.execPath)).flatMap(withRoot)
  // Real folders first, then the links to them: a link can only be put back when what it points to is there.
  const steps = [...readable, PANDASTACK, ...tools].filter(isFolder).map(linkSteps), needed = []
  for (let i = 0; i < Math.max(...steps.map(list => list.length)); i++) needed.push(...steps.flatMap(list => list[i] ?? []).filter(hidden).sort(byLength))
  const once = [...new Set(needed)]
  const stash = shared.find(folder => ![...own, ...once].some(path => inside(folder, path)))
  if (!stash) return null
  const lists = [own, once, shared.filter(folder => folder !== stash)]
  return { args: [stash, ...lists.flatMap(list => [String(list.length), ...list])], open: [...own, ...shared] }
}

// The shell text that makes the mounts. It takes the arguments of privateFilesArgs and leaves the ones after them.
export const PRIVATE_FILES = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'private-files.sh'), 'utf8')

// Run with node inside the limit, with { repo, open } as JSON: says what is wrong with it and exits 1, or exits 0. It looks
// at every mount, so one that stayed writable is found whatever the reason. Of mounts at one path the last is the visible one.
export const CHECK_FILES = String.raw`
const fs = require('fs'), { repo, open } = JSON.parse(process.argv[1])
const writable = path => { try { fs.accessSync(path, fs.constants.W_OK); return true } catch { return false } }
const mounts = new Map(fs.readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n').map(line => line.split(' '))
  .map(fields => [fields[4].replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))), fields[5].split(',')]))
const allowed = path => path === '/dev/pts' || path === '/proc' || path.startsWith('/proc/') || open.includes(path)
const problem = [...mounts].filter(([path, options]) => options.includes('rw') && !allowed(path) && fs.existsSync(path)).map(([path]) => path + ' is still writable')
  .concat(writable(repo) ? repo + ' is still writable' : [], [require('os').tmpdir(), ...open].filter(path => !writable(path)).map(path => path + ' is not writable'))[0]
if (problem) { console.error(problem); process.exit(1) }`
