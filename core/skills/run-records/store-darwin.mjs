// Walk a store path in the isolated macOS record process using its verified cwd.
import { constants, openSync, closeSync, fstatSync, statSync, mkdirSync, fsyncSync, readdirSync, realpathSync } from 'node:fs'
import { basename } from 'node:path'

const error = code => Object.assign(new Error(`Run store: ${code}`), { code })
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const identity = { bigint: true }

// IDs are case-sensitive but macOS volumes usually are not: refuse a name the working folder stores
// under another spelling. macOS realpath(3) returns the stored one without a listing. It may name
// another link of a file being published, so only the listing can refuse.
export function checkSpelling(name) {
  if (basename(realpathSync.native(name)) !== name && !readdirSync('.').includes(name)) throw error('CORRUPT')
}

export function withDarwinDirectory(path, create, work, exactLeaf = false) {
  const descriptors = []
  const retain = name => {
    let fd
    try { fd = openSync(name, flags) } catch (e) {
      if (e.code === 'ELOOP' || e.code === 'ENOTDIR') throw error('CORRUPT')
      throw e
    }
    descriptors.push(fd)
    return fd
  }
  const enter = (name, fd) => {
    const retained = fstatSync(fd, identity)
    if (!retained.isDirectory()) throw error('CORRUPT')
    // Not an import from node:process: that opens standard input and output and makes them non-blocking, and a
    // record listing larger than the pipe then fails.
    process.chdir(name)
    const current = statSync('.', identity)
    if (current.dev !== retained.dev || current.ino !== retained.ino) throw error('IO_ERROR')
  }
  try {
    let fd = retain('/')
    enter('/', fd)
    const parts = path.split('/').filter(Boolean)
    for (const [index, part] of parts.entries()) {
      let next
      try { next = retain(part) } catch (e) {
        if (e.code !== 'ENOENT') throw e
        if (!create) return work(null, null)
        try { mkdirSync(part, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
        next = retain(part)
      }
      if (exactLeaf && index === parts.length - 1) checkSpelling(part)
      if (create) fsyncSync(fd)
      enter(part, next)
      fd = next
    }
    return work('.', fd)
  } finally {
    let failure
    for (const fd of descriptors.reverse()) {
      try { closeSync(fd) } catch (e) { failure ??= e }
    }
    if (failure) throw failure
  }
}
