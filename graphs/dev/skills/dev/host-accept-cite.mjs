// host-accept-cite.mjs — pure logic over the acceptance auditor's `path:L` citations and runAcceptance
// results (host-accept.mjs). The host keeps a MET, downgrades it to UNMET or escalates it. It never upgrades
// an UNMET and appends only fixed wording plus path[:line], never project output. Inputs are never written.
import { posix } from 'node:path'

// A harness or node:test declaration line: `test(` or `await test(` at the start of the line.
const DECL = String.raw`^\s*(?:await\s+)?test\(`
const DECL_RE = new RegExp(DECL)
const NAME_RE = new RegExp(DECL + /\s*(?:'((?:[^'\\\n]|\\['"\\])*)'|"((?:[^"\\\n]|\\['"\\])*)"|`([^`\\\n]*)`)\s*(?:,|$)/.source)
const CITE_RE = /(?<![\w.\/\\:@~%+?#&=-])((?:\.\/)?[\w.@+-][\w.\/@+-]*\.(?:mjs|cjs|js)):([1-9]\d{0,6})(?!\d)/g
const NODE_RE = /\bfrom\s*(['"])node:test\1|\b(?:require|import)\(\s*(['"])node:test\2\s*\)/
// One alternation on purpose: the \3 backreference counts groups across both branches. Use only with matchAll (g flag).
const HARNESS_RE = /\bfrom\s*(['"])(\.\.?\/[^'"\n]*)\1|\b(?:require|import)\(\s*(['"])(\.\.?\/[^'"\n]*)\3\s*\)/g

// Repo-relative .js/.mjs/.cjs citations in first-appearance order, one leading './' removed,
// deduplicated on path + line. Absolute, URL-embedded, dot-segment and out-of-range tokens are dropped.
export function citations(evidence) {
  if (typeof evidence !== 'string') return []
  const byKey = new Map() // insertion order is first appearance
  for (const m of evidence.matchAll(CITE_RE)) {
    const path = m[1].startsWith('./') ? m[1].slice(2) : m[1], line = Number(m[2]), key = path + '\n' + line
    if (line > 1000000 || path.split('/').some(s => s === '' || s === '.' || s === '..')) continue
    if (!byKey.has(key)) byKey.set(key, { path, line })
  }
  return [...byKey.values()]
}

// 'node' | 'harness' | 'mixed' | null, from the import specifiers resolved against the file's directory.
// A textual scan: import text inside strings or comments counts too.
export function testKind(relPath, source) {
  if (typeof relPath !== 'string' || typeof source !== 'string') return null
  const node = NODE_RE.test(source)
  const harness = [...source.matchAll(HARNESS_RE)]
    .some(m => posix.join(posix.dirname(relPath), m[2] ?? m[4]) === 'scripts/workflow-harness.mjs')
  return node && harness ? 'mixed' : node ? 'node' : harness ? 'harness' : null
}

// A JS test file in the default shapes of node --test, jest, vitest, mocha, jasmine and playwright, plus named
// acceptance, e2e and .cases suites. The auditor's Host acceptance section states the same shapes. Deliberately broad: dev-host refuses a MET naming a test file it cannot run (trust rule A),
// so a missed shape would let a MET stand that nobody ran, while an extra one only escalates.
const TEST_BASE_RE = /^(?:.+[.\-_](?:test|spec|e2e|acceptance|cases)s?|(?:test|spec)s?(?:[.\-_].+)?|.*[a-z\d](?:Test|Spec)s?)\.[cm]?js$/
const TEST_DIRS = new Set(['test', 'tests', '__tests__', '__test__', 'spec', 'specs', 'e2e', 'acceptance'])
export function isTestFile(relPath) {
  if (typeof relPath !== 'string') return false
  const segs = relPath.split('/'), base = segs[segs.length - 1]
  return /^.+\.[cm]?js$/.test(base) && (TEST_BASE_RE.test(base) || segs.slice(0, -1).some(seg => TEST_DIRS.has(seg)))
}

// The single literal name a declaration passes to test(), or null. '' is valid: compare with null, not truthiness.
export function harnessName(lineText) {
  if (typeof lineText !== 'string') return null
  const m = NAME_RE.exec(lineText)
  if (m === null) return null
  if (m[3] !== undefined) return m[3].includes('${') ? null : m[3]
  return (m[1] ?? m[2]).replace(/\\(['"\\])/g, '$1')
}

// 'fail' | 'skip' | 'pass' | null from the exact harness lines (scripts/workflow-harness.mjs:21-23). Residual ambiguity:
// X reads as skipped when a skipped test is named X + ' (' + more, as '  skip <name> (<reason>)' is not delimited.
export function harnessStatus(stdout, name) {
  if (typeof stdout !== 'string' || typeof name !== 'string') return null
  const lines = stdout.split('\n')
  if (lines.some(l => l === '  FAIL ' + name)) return 'fail'
  if (lines.some(l => l.startsWith('  skip ' + name + ' (') && l.endsWith(')'))) return 'skip'
  if (lines.some(l => l === '  ok   ' + name)) return 'pass'
  return null
}

const isObj = x => x !== null && typeof x === 'object'
const usesCounts = kind => kind === 'harness' || kind === 'mixed'
const failing = e => e.type === 'fail' && !e.skip && !e.todo // F3 todo and F4 skip failures do not fail

// One served file's usable result, or null (NO_RESULT). F1: events null means no events.
function readResult({ kind, result: r }) {
  if (!isObj(r) || !Number.isInteger(r.code) || (usesCounts(kind) && !isObj(r.counts))) return null
  const events = Array.isArray(r.events) ? r.events.filter(isObj) : [], counts = isObj(r.counts) ? r.counts : null
  return { events, counts, stdout: r.stdout, failed: r.code !== 0 || events.some(failing) || counts?.fail > 0 }
}

// One citation at its exact line: null when nothing matches, else { failed, skipped }. Never the nearest earlier
// declaration: in host mode the auditor cites the declaration line, and a guess can credit the wrong test.
// (a) reporter events at the line in this exact file (F2: a plain absolute path); (b) the harness line for a
// literal name, no fallback; (c) whole-file counts.
function judge(entry, file, line) {
  const ev = file.events.filter(e => e.line === line && e.file === entry.abs)
  if (ev.length > 0) return { failed: ev.some(failing), skipped: ev.some(e => e.skip || e.todo) }
  const text = typeof entry.source === 'string' ? entry.source.split('\n')[line - 1] : undefined
  const name = harnessName(text), c = file.counts
  let st = null
  if (name !== null) st = harnessStatus(file.stdout, name)
  else if (typeof text === 'string' && DECL_RE.test(text) && usesCounts(entry.kind) && c !== null) {
    st = c.fail > 0 ? 'fail' : c.skipped > 0 ? 'skip' : c.pass >= 1 ? 'pass' : null
  }
  return st === null ? null : { failed: st === 'fail', skipped: st === 'skip' }
}

// The verdict for one MET criterion: { c } kept or changed, { c, code } escalated, { c, rework } downgraded.
function verdict(c, byPath) {
  const cites = citations(c.evidence).filter(x => byPath.has(x.path))
  if (cites.length === 0) return { c }
  const files = new Map()
  for (const { path } of cites) if (!files.has(path)) files.set(path, readResult(byPath.get(path)))
  if ([...files.values()].includes(null)) return { c, code: 'HOST_ACCEPT_NO_RESULT' }
  const matched = cites.map(x => ({ ...x, j: judge(byPath.get(x.path), files.get(x.path), x.line) }))
    .filter(x => x.j !== null)
  if (matched.length === 0) return { c, code: 'HOST_ACCEPT_UNMATCHED' }
  const hit = matched.find(x => x.j.failed)
  const where = hit ? hit.path + ':' + hit.line : [...files].find(([, f]) => f.failed)?.[0]
  if (where !== undefined) return { c: { ...c, status: 'UNMET', evidence: c.evidence + ' | host: UNMET, ' + where + ' failed on the host' }, rework: true }
  if (matched.some(x => x.j.skipped)) return { c, code: 'HOST_ACCEPT_SKIPPED' }
  return { c: { ...c, evidence: c.evidence + ' | host: ' + matched.length + ' cited test(s) passed on the host' } }
}

// confirm(criteria, served) -> { criteria, outcome: 'ok'|'rework'|'escalate', code }. A served entry is
// { path, abs (= the reporter event's `file`), kind (the caller's testKind), source, result (one runAcceptance
// result) }. A non-array criteria or served is treated as empty; served entries that are not non-null objects
// with a string path are ignored; the first entry for a path wins. Escalated and untouched criteria keep their reference.
export function confirm(criteria, served) {
  const byPath = new Map()
  for (const s of Array.isArray(served) ? served : []) if (isObj(s) && typeof s.path === 'string' && !byPath.has(s.path)) byPath.set(s.path, s)
  const judged = (Array.isArray(criteria) ? criteria : [])
    .map(c => (isObj(c) && c.status === 'MET' && typeof c.evidence === 'string' ? verdict(c, byPath) : { c }))
  const esc = judged.find(j => j.code !== undefined)
  const outcome = esc ? 'escalate' : judged.some(j => j.rework) ? 'rework' : 'ok'
  return { criteria: judged.map(j => j.c), outcome, code: esc ? esc.code : null }
}
