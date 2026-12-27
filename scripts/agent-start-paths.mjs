// Absolute paths in a worker's task, read on this machine, where the worker runs. One that leads into the source or
// the new checkout is a repository path. One whose first folder does not exist names no file (/api/users, /verify).
// For any other it cannot be told what the worker would reach.
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join, posix } from 'node:path'
import { fold } from './agent-start-policy.mjs'

// A folder has many paths (links, mounts, letter case, /System/Volumes/Data on macOS) but one identity.
function identity(path) {
  try {
    const { dev, ino } = statSync(path, { bigint: true })
    return dev + ':' + ino
  } catch { return null }
}

function expandHome(path) {
  const [, user, rest] = /^~([^/]*)(\/.*)$/s.exec(path) ?? []
  if (rest === undefined) return path
  if (user === '') return homedir() + rest
  return user === userInfo().username ? userInfo().homedir + rest : null
}

// Returns { locate, scan }. The destination need not exist yet; its parent does.
export function absolutePaths({ source, destination }) {
  const seen = new Map()
  const identify = path => seen.get(path) ?? seen.set(path, identity(path)).get(path)
  const sourceId = identify(source), parentId = identify(dirname(destination)), name = fold(basename(destination))
  const isRoot = path => identify(path) === sourceId || (fold(basename(path)) === name && identify(dirname(path)) === parentId)

  // The repository path behind one spelling, each link followed as it is met, or null when it is in neither checkout.
  function follow(path) {
    const rest = path.split('/').filter(part => part && part !== '.')
    for (let at = '/'; ;) {
      for (let folder = at, below = []; folder !== '/'; below.unshift(basename(folder)), folder = dirname(folder)) {
        if (isRoot(folder)) return [...below, ...rest].join('/')
      }
      if (!rest.length) return null
      const next = join(at, rest.shift())
      try { at = realpathSync.native(next) } catch { at = next }
    }
  }
  // Some tools tidy "x/.." away before they follow links, so both readings count.
  const readings = path => [path, posix.normalize(path)]
  const locate = path => {
    const full = expandHome(path)
    return full?.startsWith('/') ? readings(full).map(follow).filter(found => found !== null) : []
  }
  const namesNothing = path => readings(path).every(reading => {
    const [first, ...below] = reading.split('/').filter(part => part && part !== '.')
    return !first || (!(/[*?[]/.test(first) && below.length) &&
      !lstatSync('/' + first, { throwIfNoEntry: false }))
  })

  // Every path in the text that starts at the root, a home folder or a variable: the repository paths they lead to, or
  // the first one that cannot be told.
  function scan(text) {
    const found = []
    const variable = /\$(?:[A-Z_][A-Z0-9_]*|\{[A-Z_][A-Z0-9_]*\}|\([^)]*\))\/\S*|\bfile:\S*%\S*/i.exec(text)
    if (variable) return { found, unclear: variable[0] }
    const plain = text.replace(/\bfile:\/\/[^/\s]*/gi, ' ').replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, ' ')
    for (const word of plain.split(/[\s"'`()[\]{}<>,;:|=]+/)) {
      const path = word.replace(/^[*_]+(?=[/~])/, '').replace(/[.!?*_]+$/, '')
      if (!/^(?:\/|~[^/]*\/)/.test(path) || path === '/dev/null') continue
      const full = expandHome(path), inside = locate(path)
      found.push(...inside)
      if (!inside.length && (full === null || !namesNothing(full))) return { found, unclear: path }
    }
    return { found }
  }
  return { locate, scan }
}
