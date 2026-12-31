// Limits what a sandboxed run can write: its own folders and a private temporary folder. Everything else is read-only to
// it, or a view: what the run writes there stays in memory. Used by evidence.mjs, inside the private mount namespace that `unshare --mount-proc` makes, so nothing outside the
// run ever sees one of these mounts, and no root rights are needed.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const PANDASTACK = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..'))
// Folders that every program expects to write in, and folders with sockets of services outside the sandbox: systemd
// (`systemd-run --user` starts a process outside every namespace of the run), Docker and, in WSL, Windows programs.
const SHARED = ['/tmp', '/dev/shm', '/run', '/mnt/wsl', '/mnt/wslg']
// A path in the home folder, as a list. homedir() throws for a user without HOME and without an entry in the system's list.
const inHome = (...parts) => { try { return [join(homedir(), ...parts)] } catch { return [] } }
// The variables of the sandbox environment that lead to a toolchain.
const TOOLCHAIN = ['NODE_PATH', 'GOPATH', 'GOROOT', 'GOMODCACHE', 'PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'JAVA_HOME', 'CARGO_HOME', 'RUSTUP_HOME']

const inside = (folder, path) => path.startsWith(folder === sep ? sep : folder + sep)
const isThere = path => { try { return Boolean(lstatSync(path)) } catch { return false } }
const isFolder = path => isAbsolute(path) && existsSync(path) && statSync(path).isDirectory()

// Follows a path as the kernel does: { real, links }, where links are the [path, target] of every link on the way. Null
// when it cannot be followed, or when a link in one of the `untrusted` folders leads on: the change under review can hold
// that link, and it must not choose what a run gets.
function follow(path, untrusted) {
  let real = sep
  const links = [], parts = target => target.split(sep).filter(Boolean), rest = parts(path)
  try {
    while (rest.length) {
      const name = rest.shift()
      const next = name === '..' ? dirname(real) : join(real, name)
      if (!lstatSync(next).isSymbolicLink()) { real = next; continue }
      if (untrusted.some(folder => inside(folder, next))) return null
      const target = readlinkSync(next)
      links.push([next, target])
      rest.unshift(...parts(target))
      if (isAbsolute(target)) real = sep
    }
    return { real, links }
  } catch { return null }
}

// The user's temporary folder. It can lie in the repo, where a commit can make it a link to any folder: then it is /tmp, as
// it is for a relative path, which means another folder in every program.
export const temporaryFolder = repo => isFolder(tmpdir()) && follow(tmpdir(), isFolder(repo) ? [realpathSync(repo)] : []) ? tmpdir() : '/tmp'

// Whether a folder holds a socket or a named pipe: a read-only mount does not keep a program from one. What cannot be
// read, or is too large to look through, counts as one.
function holdsSocket(folder) {
  let left = 100_000
  const look = path => readdirSync(path, { withFileTypes: true }).some(entry => --left < 0 || entry.isSocket() || entry.isFIFO() || (entry.isDirectory() && look(join(path, entry.name))))
  try { return look(folder) } catch { return true }
}

// The store that pnpm uses for this user: in its own home folder, or in the user's data folder.
export function pnpmStore() {
  const { PNPM_HOME: pnpm, XDG_DATA_HOME: data } = process.env
  return [pnpm && join(pnpm, 'store'), data && join(data, 'pnpm', 'store'), ...inHome('.local', 'share', 'pnpm', 'store')].find(path => path && isFolder(path)) ?? null
}
// The folders in the home folder that programs write in, also when they only read a package or start: the settings, which
// Chromium does not start without, and the caches of Go, uv, npm, yarn, bun and pnpm.
function caches(path) {
  const { GOCACHE, GOMODCACHE, GOPATH = '' } = process.env
  // pnpm can keep its store next to its own bin folder.
  const besidePnpm = path.filter(folder => existsSync(join(folder, 'pnpm'))).flatMap(folder => [join(folder, 'store'), join(dirname(folder), 'store')])
  return [...inHome('.config'), ...inHome('.cache'), ...inHome('.npm'), ...inHome('.yarn', 'berry'), ...inHome('.bun', 'install', 'cache'), ...inHome('go', 'pkg', 'mod'), pnpmStore(), GOCACHE, GOMODCACHE,
    ...GOPATH.split(delimiter).filter(Boolean).map(folder => join(folder, 'pkg', 'mod')), ...besidePnpm].filter(Boolean)
}

/**
 * The arguments of private-files.sh for a run (`args`), the folders in which it can write (`open`) and the ones of which it
 * gets a view (`views`). `shared`: the folders that are private to it. Null when no folder is free for the script's bookkeeping.
 * `writable`: the folders the run may write in. `repo`: the repo it reads its packages from.
 * Every shared folder becomes an empty private one. What the user chose for the run is put back at the same path: the repo,
 * the home folder, this checkout and the tools. Nothing in the repo decides what is put back or whether this works. `env`:
 * the temporary folder of the run, for its environment.
 * `ownRoot`: the run gets a "/" of its own, in which the whole home folder is a view and the first of its folders also lies
 * at `root.run`. Throws when this user's home folder cannot be that view.
 */
export function privateFilesArgs(writable, repo, ownRoot = false) {
  const realFolders = paths => [...new Set(paths.filter(isFolder).map(path => realpathSync(path)))]
  const inAny = (folders, path) => folders.some(folder => inside(folder, path))
  const own = realFolders(writable), untrusted = [...realFolders([repo]), ...own]
  const path = (process.env.PATH ?? '').split(delimiter)
  const routes = paths => paths.filter(isFolder).map(folder => follow(folder, untrusted)).filter(Boolean)

  const temporary = temporaryFolder(repo), [route] = routes([temporary])
  const shared = realFolders([...SHARED, ...routes(inHome('.local', 'state')).map(route => route.real), temporary])
  const chosen = routes([repo, PANDASTACK, ...inHome()])
  // A tool in <folder>/bin finds the rest of itself in <folder>.
  const tools = routes([...path, ...TOOLCHAIN.flatMap(name => (process.env[name] ?? '').split(delimiter)), dirname(process.execPath)]
    .flatMap(folder => basename(folder) === 'bin' ? [dirname(folder), folder] : [folder]))
  const home = ownRoot ? homeToView(routes(inHome())[0]?.real, shared, untrusted) : null
  const quiet = folder => !inAny(shared, folder) || !holdsSocket(folder)
  const views = realFolders(routes(caches(path)).map(route => route.real)).filter(folder => !untrusted.some(other => other === folder || inside(other, folder)) && quiet(folder))
    .filter(folder => !home || !shownBy(home, shared, folder))
  if (home) views.push(home)
  // Only what lies in a private folder, or in a view, has to be put back.
  const needed = realFolders(chosen.map(route => route.real)).filter(folder => inAny([...shared, ...views], folder))
    .concat(realFolders(tools.map(route => route.real)).filter(folder => inAny(shared, folder) && quiet(folder)))
  // The first kind of a folder counts.
  const places = new Map()
  for (const [kind, folders] of Object.entries({ own, private: shared, view: views, needed })) {
    for (const folder of folders) if (!places.has(folder)) places.set(folder, kind)
  }
  const sorted = [...places].sort(([a], [b]) => a.length - b.length)
  const stash = shared.find(folder => sorted.every(([other]) => other === folder || !(inside(folder, other) || inside(other, folder))))
  if (!stash) return null
  const links = new Map([...chosen, ...tools, ...(route ? [route] : [])].flatMap(route => route.links).filter(([link]) => inAny(shared, link)))
  const lists = [sorted.filter(([folder]) => folder !== stash).map(([folder, kind]) => [kind, folder]).flat(), [...links].flat()]
  const root = home && { run: `${freeName()}/suite`, home }
  // Of a home folder in a shared one, nothing above it needs a new owner: a shared folder is new already.
  const rootArgs = root ? [root.run, own[0], rootEntries(inAny(shared, home) ? null : home, [...own, ...shared, '/proc'])] : ['', '', '']
  return { args: [stash, ...rootArgs, ...lists.flatMap(list => [String(list.length), ...list])], open: [...own, ...shared, ...(root ? [root.run] : [])], shared, views, root,
    env: { TMPDIR: temporary } }
}

// Whether the view of the home folder shows this folder. An empty shared folder in the home folder hides what lies in it.
const shownBy = (home, shared, folder) => folder === home
  || (inside(home, folder) && !shared.some(hidden => inside(home, hidden) && (hidden === folder || inside(hidden, folder))))

// The home folder, when it can be a view as a whole.
function homeToView(home, shared, untrusted) {
  if (!home || home === sep) throw new Error('this user has no home folder that a run could get a view of')
  if (shared.includes(home)) throw new Error('the home folder is a shared folder')
  if (untrusted.some(folder => folder === home || inside(folder, home))) throw new Error('the home folder lies in the repo or in a folder of the run')
  return home
}
// What private-files.sh puts in a new "/": everything in "/" and in the folders above `home`, which are new themselves. A
// folder with one of `writable` in it stays as it is until the script has kept that one. So does /proc: below a read-only one
// Linux makes no other, and a run could make no sandbox of its own.
function rootEntries(home, writable) {
  const above = path => path === sep ? [sep] : [...above(dirname(path)), path]
  const way = home ? above(home) : [sep] // from "/" to the home folder
  const kindOf = (entry, path) => {
    if (entry.isSymbolicLink()) return 'link'
    if (entry.isFile()) return 'file'
    if (!entry.isDirectory()) return null
    return writable.some(folder => folder === path || inside(path, folder)) ? 'rw' : 'ro'
  }
  const lines = home ? [`rw ${home}`] : []
  for (const folder of way.filter(path => path !== home)) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name), kind = kindOf(entry, path)
      if (kind && !way.includes(path)) lines.push(`${kind} ${path}`)
    }
  }
  const odd = lines.find(line => /\n|\s$/.test(line))
  if (odd) throw new Error(`a name cannot go in a list: ${JSON.stringify(odd)}`)
  return lines.join('\n')
}
// A folder in "/" that this machine does not have: a run can itself start one.
function freeName() {
  const free = ['/work', '/work-2', '/work-3'].find(path => !isThere(path))
  if (!free) throw new Error('"/" has no free name for the folder of the run')
  return free
}

// The shell text that makes the mounts. It takes the arguments of privateFilesArgs and leaves the ones after them.
export const PRIVATE_FILES = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'private-files.sh'), 'utf8')

// Run with node inside the limit, with { repo, open, views, root, asked } as JSON: says what is wrong with it and exits 1, or
// prints those of the `asked` paths in which the run can write. It looks at every mount, so one that stayed writable is found whatever the reason. Of
// mounts at one path the last is the visible one.
export const CHECK_FILES = String.raw`
const fs = require('fs'), { repo, open, views, root, asked } = JSON.parse(process.argv[1])
const writable = path => { try { fs.accessSync(path, fs.constants.W_OK); return true } catch { return false } }
const mounts = new Map(fs.readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n').map(line => line.split(' '))
  .map(fields => [fields[4].replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))), { options: fields[5].split(','), type: fields[fields.indexOf('-', 6) + 1] }]))
// A view is an overlay: anything else that is writable there would be the user's own folder.
const allowed = (path, type) => path === '/dev/pts' || path === '/proc' || path.startsWith('/proc/') || open.includes(path) || (views.includes(path) && type === 'overlay')
const ownRoot = ({ run, home }) => [
  !(mounts.get(home)?.type === 'overlay' && writable(home)) && 'the run got no view of ' + home,
  fs.statSync('/').uid !== process.getuid() && 'the new root belongs to another user',
  process.cwd() !== run && 'the run does not start in ' + run].filter(Boolean)
const problem = [...mounts].filter(([path, { options, type }]) => options.includes('rw') && !allowed(path, type) && fs.existsSync(path)).map(([path]) => path + ' is still writable')
  .concat(writable(repo) ? repo + ' is still writable' : [], [require('os').tmpdir(), ...open].filter(path => !writable(path)).map(path => path + ' is not writable'))
  .concat(root ? ownRoot(root) : [])[0]
if (problem) { console.error(problem); process.exit(1) }
console.log(JSON.stringify(asked.filter(writable)))`
