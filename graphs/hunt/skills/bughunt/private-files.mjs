// Limits what a sandboxed run can write: its own folders and a private temporary folder. Everything else is read-only to
// it. Used by evidence.mjs, inside the private mount namespace that `unshare --mount-proc` makes, so nothing outside the
// run ever sees one of these mounts, and no root rights are needed.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const PANDASTACK = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..'))
// Folders with sockets of services outside the sandbox: systemd (`systemd-run --user` starts a process outside every
// namespace of the run), Docker and, in WSL, Windows programs. Then folders that every program expects to write in.
const SERVICES = ['/run', '/mnt/wsl', '/mnt/wslg']
const SHARED = ['/tmp', '/dev/shm']
// homedir() throws for a user without HOME and without an entry in the system's list.
const userState = () => { try { return [join(homedir(), '.local', 'state')] } catch { return [] } }
// The variables of the sandbox environment that lead to a toolchain.
const TOOLCHAIN = ['NODE_PATH', 'GOPATH', 'GOROOT', 'GOMODCACHE', 'PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'JAVA_HOME', 'CARGO_HOME', 'RUSTUP_HOME']

const inside = (folder, path) => path.startsWith(folder === sep ? sep : folder + sep)
const isFolder = path => isAbsolute(path) && existsSync(path) && statSync(path).isDirectory()

// Follows a path as the kernel does: { real, links }, where links are the [path, target] of every link on the way. Null
// when it cannot be followed. The code under review can commit such a link, so it is left out and stops nothing.
function follow(path) {
  let real = sep
  const links = [], parts = target => target.split(sep).filter(Boolean), rest = parts(path)
  try {
    while (rest.length) {
      const name = rest.shift()
      const next = name === '..' ? dirname(real) : join(real, name)
      if (!lstatSync(next).isSymbolicLink()) { real = next; continue }
      const target = readlinkSync(next)
      links.push([next, target])
      rest.unshift(...parts(target))
      if (isAbsolute(target)) real = sep
    }
    return { real, links }
  } catch { return null }
}

// A read-only mount does not keep a program from a socket or a named pipe. What cannot be read counts as one.
function holdsSocket(folder) {
  try {
    return readdirSync(folder, { withFileTypes: true }).some(entry => entry.isSocket() || entry.isFIFO() || (entry.isDirectory() && holdsSocket(join(folder, entry.name))))
  } catch { return true }
}

/**
 * The arguments of private-files.sh for a run (`args`) and the folders in which it can write (`open`), or null when no
 * folder is free for the script's bookkeeping.
 * `writable`: the folders the run may write in. `readable`: what it needs that may lie in a shared folder.
 * Every shared folder becomes an empty private one. What the run needs from it is put back at the same path, except a
 * folder with the socket of a service, and one that would cover a private folder.
 */
export function privateFilesArgs(writable, readable) {
  const byLength = (a, b) => a.length - b.length
  const realFolders = paths => [...new Set(paths.filter(isFolder).map(path => realpathSync(path)))].sort(byLength)
  const services = realFolders([...SERVICES, ...userState()])
  const shared = realFolders([...services, ...SHARED, tmpdir()])
  const own = realFolders(writable)
  const inAny = (folders, path) => folders.some(folder => inside(folder, path))
  // A tool in <folder>/bin finds the rest of itself in <folder>.
  const tools = ['PATH', ...TOOLCHAIN].flatMap(name => (process.env[name] ?? '').split(delimiter)).concat(dirname(process.execPath))
    .flatMap(path => basename(path) === 'bin' ? [dirname(path), path] : [path])
  const routes = [...readable, PANDASTACK, ...tools].filter(isFolder).map(follow).filter(Boolean)
  const needed = realFolders(routes.map(route => route.real)).filter(path => inAny(shared, path)
    && !shared.some(folder => inside(path, folder)) && !(inAny(services, path) && holdsSocket(path)))
  const links = [...new Map(routes.flatMap(route => route.links))].filter(([path]) => inAny(shared, path))
  const stash = shared.find(folder => ![...own, ...needed].some(path => inside(folder, path)))
  if (!stash) return null
  const lists = [own, needed, links.flat(), shared.filter(folder => folder !== stash)]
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
