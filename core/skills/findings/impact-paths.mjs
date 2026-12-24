// impact-paths.mjs - the small, inert record the findings ledger keeps of a
// hunt's impact map: { head, paths, symbols }. Pure: no fs, no git, no imports.
// impactRecord builds it from the raw map (IMPACT_SCHEMA in bughunt-flow.js);
// impactRecordProblems is the one owner of its shape.

const HEAD_SHA = /^[0-9a-f]{40}$/
const MAX_SYMBOL = 200
const list = x => (Array.isArray(x) ? x : [])
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x)

// Mirrors the repo-relative rule at findings.mjs:50; a copy because that rule is inline in the block shared verbatim with bughunt-flow.js.
function normalizePath(s) {
  const p = s.trim().replace(/^(?:\.\/)+/, '')
  if (!p || p.startsWith('/') || p.split('/').includes('..')) return null
  return p
}

// A path made of path characters. A segment may open with one route-style group,
// '[id]' or '(shop)', so 'app/[id]/page.tsx' passes and code such as 'rows[].state',
// 'runners[kind].command' or 'isolation().pidns' does not.
const SEGMENT = String.raw`(?:\[[\w.$-]+\]|\([\w.$-]+\))?[\w@+.$-]*`
const PATH_SHAPE = new RegExp(String.raw`^${SEGMENT}(?:\/${SEGMENT})*$`)
// A path token: only path characters, and a last segment with a stem and a
// lowercase extension ('src/a.js', 'API.md'). Rejects 'exports.readCodexResult',
// '.json', 'core/**/*.{mjs' and 'advisorModel/source'; a member access such as
// 'process.env' still passes, as nothing in the text tells it from a file.
const looksLikePath = token => PATH_SHAPE.test(token) && /(?:^|\/)[^./][^/]*\.[a-z][a-z0-9]*$/.test(token)

// The file paths named in free text. 'src/b.js:12', 'src/b.js:12-30,40',
// 'src/b.js:12:5', '`src/b.js`', '(src/b.js)' and 'src/b.js:12:' all name 'src/b.js'; a value may
// name several files ('a.mjs:15,92; b.mjs:48'), and everything else is dropped.
function pathTokens(text) {
  return text.split(/[\s,;]+/)
    .map(t => t.replace(/^[`'"([{<]+/, '').replace(/[`'")\]}>.,;:!?]+$/, '').replace(/(?::\d+(?:-\d+)?)+$/, ''))
    .filter(looksLikePath)
}

function candidatePaths(impact) {
  const out = []
  // A changed file is taken whole when it is one clean path ('.gitignore', 'Makefile'), else read as text.
  for (const c of list(impact.changes)) {
    if (isObject(c) && typeof c.file === 'string') out.push(...(PATH_SHAPE.test(c.file.trim()) ? [c.file] : pathTokens(c.file)))
  }
  for (const e of [...list(impact.callers), ...list(impact.protections)]) {
    if (isObject(e) && typeof e.at === 'string') out.push(...pathTokens(e.at))
  }
  for (const t of [...list(impact.tests), ...list(impact.contracts)]) if (typeof t === 'string') out.push(...pathTokens(t))
  return out
}

function candidateSymbols(impact) {
  const out = []
  for (const c of list(impact.changes)) {
    if (!isObject(c) || typeof c.symbol !== 'string') continue
    const s = c.symbol.trim()
    if (s.length >= 1 && s.length <= MAX_SYMBOL) out.push(s)
  }
  return out
}

// The record for one finished run, or null when there is no map or the head is not a full sha.
export function impactRecord(impact, head) {
  if (!isObject(impact) || typeof head !== 'string' || !HEAD_SHA.test(head)) return null
  const paths = candidatePaths(impact).map(normalizePath).filter(p => p !== null)
  return { head, paths: [...new Set(paths)].sort(), symbols: [...new Set(candidateSymbols(impact))].sort() }
}

// Problems with a stored record, as plain strings; empty means it is sound.
export function impactRecordProblems(record) {
  if (!isObject(record)) return ['impact must be null or an object with head, paths and symbols']
  const p = []
  const strings = x => Array.isArray(x) && x.every(s => typeof s === 'string')
  if (typeof record.head !== 'string' || !HEAD_SHA.test(record.head)) p.push('impact.head must be a 40-character lowercase hex sha')
  if (!strings(record.paths)) p.push('impact.paths must be a list of strings')
  if (!strings(record.symbols)) p.push('impact.symbols must be a list of strings')
  return p
}
