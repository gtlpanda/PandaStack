// Walk a store path in the isolated macOS record process using its verified cwd.
import { chdir } from 'node:process'
import { constants, openSync, closeSync, fstatSync, statSync, mkdirSync, fsyncSync, readdirSync } from 'node:fs'

const error = code => Object.assign(new Error(`Run store: ${code}`), { code })
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const identity = { bigint: true }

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
    chdir(name)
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
      if (exactLeaf && index === parts.length - 1 && !readdirSync('.').includes(part)) throw error('CORRUPT')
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
