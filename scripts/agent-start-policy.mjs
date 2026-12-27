const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const normalize = path => path.toLowerCase()
const covers = (dir, file) => file === dir || file.startsWith(dir + '/')

function bracket(token) {
  const inner = token.slice(1, -1)
  const negated = /^[!^]/.test(inner)
  const body = negated ? inner.slice(1) : inner
  // Git's named classes and unusual ranges are conservatively one character.
  if (!/^[a-z0-9._! -]+$/i.test(body)) return '.'
  try { return new RegExp('[' + (negated ? '^' : '') + body + ']').source }
  catch { return '.' }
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
  if (flags.includes('literal') || !/[*?\[]/.test(pattern)) return { literal: normalize(pattern) }

  const segment = flags.includes('glob')
  const prefix = pattern.slice(0, pattern.search(/[*?\[]/))
  const anchor = normalize(prefix.slice(0, prefix.lastIndexOf('/') + 1).replace(/\/$/, ''))
  const tokens = pattern.match(/\*\*\/|\*\*|[?*]|\[(?:[!^]?\])?(?:\[[.:=][^\]]+[.:=]\]|[^\]])*\]|./gu) ?? []
  const body = tokens.map(token => {
    if (token === '**/') return '(?:.*/)?'
    if (token === '**') return '.*'
    if (token === '*') return segment ? '[^/]*' : '.*'
    if (token === '?') return segment ? '[^/]' : '.'
    if (token.length > 2 && token.startsWith('[')) return '(?:' + escape(token) + '|' + bracket(token) + ')'
    return escape(token)
  }).join('')
  return { regex: new RegExp('^' + body + '(?:/.*)?$', 'i'), anchor }
}

export function freezePatterns(entries) {
  return entries.map(compile).filter(Boolean)
}

export function frozenPath(path, patterns, writable, tracked) {
  const file = normalize(path)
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
