// impact-paths.mjs - the small, inert record the findings ledger keeps of a
// hunt's impact map: { head, paths, symbols }. Pure: no fs, no git, no imports.
// paths = the changed files git listed (verbatim) + every file the map names.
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

// A path exactly as git listed it (intake's `files`, from `--name-status -z`):
// kept byte for byte, spaces and brackets included, only refused when it is
// empty, absolute, or climbs out with '..'.
const gitPath = s => (typeof s === 'string' && s !== '' && !s.startsWith('/') && !s.split('/').includes('..') ? s : null)

// A path made of path characters. A segment may open with one route-style group,
// '[id]' or '(shop)', so 'app/[id]/page.tsx' passes and code such as 'rows[].state',
// 'runners[kind].command' or 'isolation().pidns' does not.
const SEGMENT = String.raw`(?:\[[\w.$-]+\]|\([\w.$-]+\))?[\w@+.$-]*`
const PATH_SHAPE = new RegExp(String.raw`^${SEGMENT}(?:\/${SEGMENT})*$`)
// A path token: only path characters, and either a '/' or a file-shaped last
// segment: one with a '.' anywhere ('src/a.js', 'README.MD', '.gitignore') or a
// well-known extensionless name ('Makefile', 'LICENSE'). It errs toward
// inclusion: a missed file is the unsafe direction for a reader that trusts
// these paths, while a non-file token such as 'exports.readCodexResult', '.json'
// or 'advisorModel/source' can only match a file nobody has.
const EXTENSIONLESS = /^(?:[A-Z][a-z]*file|LICENSE|LICENCE|COPYING|NOTICE|CODEOWNERS|OWNERS|AUTHORS|VERSION|README|CHANGELOG)$/
const looksLikePath = token => PATH_SHAPE.test(token) &&
  (token.includes('/') || token.split('/').pop().includes('.') || EXTENSIONLESS.test(token))

// One wrapping layer at a time, until nothing changes: quotes, brackets and
// trailing punctuation, and ':N', ':N-M' or ':N:C' line suffixes, in any order,
// so '`src/b.js`:12' and '(src/b.js:12).' both name 'src/b.js'.
const unwrapOnce = t => t.replace(/^[`'"([{<]+/, '').replace(/[`'")\]}>.,;:!?]+$/, '').replace(/(?::\d+(?:-\d+)?)+$/, '')
function unwrap(token) {
  let t = token, prev
  do { prev = t; t = unwrapOnce(prev) } while (t !== prev)
  return t
}

// The file paths named in free text. 'src/b.js:12', 'src/b.js:12-30,40',
// 'src/b.js:12:5', '`src/b.js`', '`src/b.js`:12', '(src/b.js)' and 'src/b.js:12:'
// all name 'src/b.js'; a value may name several files ('a.mjs:15,92; b.mjs:48').
function pathTokens(text) {
  return text.split(/[\s,;]+/).map(unwrap).filter(looksLikePath)
}

function candidatePaths(impact) {
  const out = []
  // A changed file is taken whole, whatever its characters ('app/[[...slug]]/page.tsx',
  // 'docs/My Notes.md'), and also read as text, so a listed or line-suffixed value
  // ('a.md, b.md', 'x.json:12') still yields its files. The extra entries are harmless.
  for (const c of list(impact.changes)) {
    if (isObject(c) && typeof c.file === 'string') out.push(c.file, ...pathTokens(c.file))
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

// The record for one finished run, or null when there is no map or the head is
// not a full lowercase sha-1 (as review-status.mjs requires). Null is the safe
// direction: a run with no record can never let a later base merge carry its hunt over.
// changedFiles is the hunted diff's file list as git gave it (intake's files[].path):
// ground truth, so the record never depends on the model spelling a changed file right.
export function impactRecord(impact, head, changedFiles = []) {
  if (!isObject(impact) || typeof head !== 'string' || !HEAD_SHA.test(head)) return null
  const fromMap = candidatePaths(impact).map(normalizePath).filter(p => p !== null)
  const fromGit = list(changedFiles).map(gitPath).filter(p => p !== null)
  return { head, paths: [...new Set([...fromGit, ...fromMap])].sort(), symbols: [...new Set(candidateSymbols(impact))].sort() }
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
