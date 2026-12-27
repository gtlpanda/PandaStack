const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// One form for all names that a file system may open as the same file: letter case, composed or separate accents, and
// letters such as the long s. Lower case on both sides of upper case also makes one of the sharp s, its capital and ss.
export const fold = path => path.normalize('NFD').toLowerCase().toUpperCase().toLowerCase()
const covers = (dir, file) => file === dir || file.startsWith(dir + '/')

function bracket(token) {
  const inner = token.slice(1, -1)
  const negated = /^[!^]/.test(inner)
  const body = negated ? inner.slice(1) : inner
  // Git's named classes and unusual ranges are conservatively one character.
  if (!/^[a-z0-9._! -]+$/i.test(body)) return '.\\p{M}*'
  try { return new RegExp('[' + (negated ? '^' : '') + body + ']').source }
  catch { return '.\\p{M}*' }
}

function compile(entry) {
  let pattern = entry.replace(/\/+$/, '')
  let flags = []
  if (pattern.startsWith(':(')) {
    const end = pattern.indexOf(')')
    if (end < 0) return { regex: /.*/, anchor: '' }
    flags = pattern.slice(2, end).split(',')
    pattern = pattern.slice(end + 1)
  } else if (pattern.startsWith(':')) {
    const short = /^:([/!^]+):?/.exec(pattern)
    if (!short) return { regex: /.*/, anchor: '' }
    if (/[!^]/.test(short[1])) return null
    pattern = pattern.slice(short[0].length)
  }
  if (flags.includes('exclude')) return null
  if (flags.some(flag => !['top', 'literal', 'glob', 'icase'].includes(flag) && !flag.startsWith('attr:'))) {
    return { regex: /.*/, anchor: '' }
  }
  if (pattern === '') return { regex: /.*/, anchor: '' }
  if (flags.includes('literal') || !/[*?\[]/.test(pattern)) return { literal: fold(pattern) }

  pattern = fold(pattern)
  const segment = flags.includes('glob')
  const prefix = pattern.slice(0, pattern.search(/[*?\[]/))
  const anchor = fold(prefix.slice(0, prefix.lastIndexOf('/') + 1).replace(/\/$/, ''))
  const tokens = pattern.match(/\*\*\/|\*\*|[?*]|\[(?:[!^]?\])?(?:\[[.:=][^\]]+[.:=]\]|[^\]])*\]|./gu) ?? []
  const body = tokens.map(token => {
    if (token === '**/') return '(?:.*/)?'
    if (token === '**') return '.*'
    if (token === '*') return segment ? '[^/]*' : '.*'
    if (token === '?') return segment ? '[^/]\\p{M}*' : '.\\p{M}*'
    if (token.length > 2 && token.startsWith('[')) return '(?:' + escape(token) + '|' + bracket(token) + ')'
    return escape(token)
  }).join('')
  return { regex: new RegExp('^' + body + '(?:/.*)?$', 'iu'), anchor }
}

export function freezePatterns(entries) {
  return entries.map(compile).filter(Boolean)
}

function frozenPath(path, patterns, writable, tracked) {
  const file = fold(path)
  const allowed = candidate => writable.some(directory => covers(directory, candidate))
  if (allowed(file)) return false
  return patterns.some(({ literal, regex, anchor }) => {
    if (literal !== undefined) return (covers(literal, file) || covers(file, literal)) && !allowed(literal)
    if (regex.test(file) || (anchor && covers(file, anchor))) return true
    const prefix = file + '/'
    for (const candidate of tracked) {
      if (candidate.startsWith(prefix) && regex.test(candidate) && !allowed(candidate)) return true
    }
    return false
  })
}

// Follows one path the way the file system does: each link as it is met, before any '..' after it. Returns the real
// path ('' is the repository root; null when it leaves the repository, loops, or two links differ only by case) and
// every name the path had on the way, once no '..' was left in it.
export function followLinks(path, links) {
  const at = [], rest = path.split('/').filter(part => part && part !== '.'), names = []
  const note = () => { if (!rest.includes('..')) names.push([...at, ...rest].join('/')) }
  note()
  for (let hops = 0; rest.length;) {
    const part = rest.shift()
    if (part === '..') {
      if (!at.length) return { real: null, names }
      at.pop()
      continue
    }
    at.push(part)
    const key = fold(at.join('/'))
    if (!links.has(key)) continue
    const target = links.get(key)
    if (target === null || target.startsWith('/') || ++hops > 40) return { real: null, names }
    at.pop()
    rest.unshift(...target.split('/').filter(step => step && step !== '.'))
    note()
  }
  return { real: at.join('/'), names }
}

// Everything the paths lead to: a folder also leads wherever the links below it do, and so on.
function reach(paths, links) {
  const queue = [...paths], names = new Set(), real = new Set()
  for (const path of queue) { // grows while it is read
    const found = followLinks(path, links)
    for (const name of found.names) names.add(name)
    if (real.has(found.real)) continue
    real.add(found.real)
    if (!found.real) continue
    for (const link of links.keys()) if (link.startsWith(fold(found.real) + '/')) queue.push(link)
  }
  return { names, real }
}

// The one rule for a brief: spelling => undefined when it needs no quote, or else what it reaches: a frozen path,
// '' for the repository root, or null for a place outside the repository. `always` is frozen even where writable.
export function approvalCheck({ frozen, always, writable }, tracked, links) {
  const overlap = (one, other) => covers(one, other) || covers(other, one)
  const isFrozen = patterns => path =>
    always.some(entry => overlap(fold(entry), fold(path))) || frozenPath(path, patterns, writable, tracked)
  // What a frozen link leads to is frozen as well.
  const behind = [...reach([...links.keys()].filter(isFrozen(frozen)), links).real].filter(path => path !== null)
  const all = isFrozen([...frozen, ...behind.map(path => path ? { literal: fold(path) } : { regex: /.*/, anchor: '' })])
  return spelling => {
    const { names, real } = reach([spelling], links)
    if (real.has('')) return ''
    if (real.has(null)) return null
    return [...names, ...real].find(all)
  }
}
