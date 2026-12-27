import { spawnSync } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const prefix = '.dev-native-projects-'
const marker = '.pandastack-dev-projects.json'
const owned = new Map()
const uid = process.getuid?.()

// Where a process number means something: this boot and, on Linux, this PID namespace. A container sharing the
// checkout has its own numbers. Null when it cannot be read; such a folder is never reclaimed by another process.
function processPlace() {
  try {
    if (process.platform === 'linux') {
      return `linux:${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${readlinkSync('/proc/self/ns/pid')}`
    }
    if (process.platform !== 'darwin') return null
    const boot = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 5000 })
    return boot.status === 0 && boot.stdout.trim() ? `darwin:${boot.stdout.trim()}` : null
  } catch { return null }
}
const place = processPlace()

function readOwner(dir) {
  let fd
  try {
    const folder = lstatSync(dir)
    if (!folder.isDirectory() || folder.uid !== uid || (folder.mode & 0o777) !== 0o700) return null
    fd = openSync(join(dir, marker), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const file = fstatSync(fd)
    if (!file.isFile() || file.uid !== uid || (file.mode & 0o777) !== 0o600 || file.nlink !== 1 || file.size > 256) return null
    const data = JSON.parse(readFileSync(fd, 'utf8'))
    if (data.version !== 1 || data.dev !== folder.dev || data.ino !== folder.ino ||
        !Number.isInteger(data.pid) || data.pid < 1 || data.pid > 2147483647) return null
    return data
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function sameOwner(dir, expected) {
  const owner = readOwner(dir)
  return owner?.pid === expected.pid && owner.dev === expected.dev && owner.ino === expected.ino
}

function ownerIsGone(owner) {
  if (place === null || owner.place !== place) return false
  try { process.kill(owner.pid, 0); return false }
  catch (error) { return error.code === 'ESRCH' }
}

const gone = error => ['ENOENT', 'ESRCH'].includes(error.code)

function linuxProjectInUse(dir) {
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    const proc = join('/proc', name)
    try {
      if (statSync(proc).uid !== uid) continue
      const fd = join(proc, 'fd')
      const links = [join(proc, 'cwd'), ...readdirSync(fd).map(n => join(fd, n))]
      for (const link of links) {
        try {
          const target = readlinkSync(link)
          if (target === dir || target.startsWith(dir + '/')) return true
        } catch (error) { if (!gone(error)) throw error }
      }
    } catch (error) { if (!gone(error)) throw error }
  }
  return false
}

function projectInUse(dir) {
  if (process.platform === 'darwin') {
    const scan = spawnSync('/usr/sbin/lsof', ['-t', '-n', '-P', '+D', dir], { encoding: 'utf8', timeout: 5000 })
    return Boolean(scan.error || scan.status !== 1 || scan.stdout || scan.stderr)
  }
  if (process.platform === 'linux') {
    try { return linuxProjectInUse(dir) }
    catch { return true }
  }
  return true
}

function reclaim(root) {
  for (const name of readdirSync(root)) {
    if (!/^\.dev-native-projects-[a-zA-Z0-9]{6}$/.test(name)) continue
    const dir = join(root, name)
    const owner = readOwner(dir)
    if (owner && ownerIsGone(owner) && !projectInUse(dir) && sameOwner(dir, owner)) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

export function makeDevProjectScratch(source) {
  const root = realpathSync(source)
  reclaim(root)
  const dir = mkdtempSync(join(root, prefix))
  try {
    const { dev, ino } = lstatSync(dir)
    const owner = { version: 1, pid: process.pid, place, dev, ino }
    writeFileSync(join(dir, marker), JSON.stringify(owner), { mode: 0o600, flag: 'wx' })
    owned.set(dir, owner)
    return dir
  } catch (error) {
    rmSync(dir, { recursive: true, force: true }) // without a marker no later run could remove it
    throw error
  }
}

let interrupted = false
for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => {
    interrupted = true
    process.exit(status)
  })
}
process.once('exit', () => {
  for (const [dir, owner] of owned) {
    if (sameOwner(dir, owner) && (!interrupted || !projectInUse(dir))) rmSync(dir, { recursive: true, force: true })
  }
})
