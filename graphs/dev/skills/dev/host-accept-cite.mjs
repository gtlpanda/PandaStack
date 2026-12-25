// host-accept-cite.mjs — pure logic over the acceptance auditor's `path:L` citations and runAcceptance
// results (host-accept.mjs). The host keeps a MET, downgrades it to UNMET or escalates it. It never upgrades
// an UNMET and appends only fixed wording plus path[:line], never project output. Inputs are never written.
import { posix } from 'node:path'

// A harness or node:test declaration line: `test(` or `await test(` at the start of the line.
const DECL = String.raw`^\s*(?:await\s+)?test\(`
const DECL_RE = new RegExp(DECL)
const NAME_RE = new RegExp(DECL + /\s*(?:'((?:[^'\\\n]|\\['"\\])*)'|"((?:[^"\\\n]|\\['"\\])*)"|`([^`\\\n]*)`)\s*(?:,|$)/.source)
// Citations are resolved against the names git lists, never by tokenising the evidence, so a name may hold any
// character (src/routes/[id].test.mjs, tests/a b.mjs, tests/ü.mjs). A name is cited where its exact bytes end at a
// .js/.mjs/.cjs ending followed by `:L`, and where the character before it cannot continue a path (or it follows a
// leading './' that itself starts there). The longest such name wins, so x/a.test.mjs is never read as a.test.mjs.
const JS_END_RE = /\.(?:mjs|cjs|js)(?![\p{L}\p{N}\p{M}_])/gu
const JS_NAME_RE = /\.(?:mjs|cjs|js)$/
const LINE_RE = /^:([1-9]\d{0,6})(?!\d)/
// A character that continues a path, or makes it part of a URL, query, assignment, label, Windows or home path.
const CONTINUES = /[\p{L}\p{N}\p{M}_.\/@+\-\\:~%?#&=]$/u
const AFTER_NAME = /^[\p{L}\p{N}\p{M}_]/u
// The ASCII run scanner, kept only to catch an unlisted test-shaped name written without `:L` (rule R3 below).
const RUN_RE = /[\w.\/@+-]+/g
const JS_PREFIX_RE = /\.(?:mjs|cjs|js)(?!\w)/g
const NODE_RE = /\bfrom\s*(['"])node:test\1|\b(?:require|import)\(\s*(['"])node:test\2\s*\)/
// One alternation on purpose: the \3 backreference counts groups across both branches. Use only with matchAll (g flag).
const HARNESS_RE = /\bfrom\s*(['"])(\.\.?\/[^'"\n]*)\1|\b(?:require|import)\(\s*(['"])(\.\.?\/[^'"\n]*)\3\s*\)/g

// A name may start at `at` when nothing before it continues a path; a leading './' is allowed on the same terms.
function startsAt(evidence, at) {
  if (at === 0 || !CONTINUES.test(evidence.slice(Math.max(0, at - 2), at))) return true
  return evidence.slice(at - 2, at) === './' && (at === 2 || !CONTINUES.test(evidence.slice(Math.max(0, at - 4), at - 2)))
}
const lineAt = (evidence, at) => {
  const m = LINE_RE.exec(evidence.slice(at))
  return m !== null && Number(m[1]) <= 1000000 ? Number(m[1]) : null
}
const jsNames = names => [...new Set(names instanceof Set ? names : Array.isArray(names) ? names : [])]
  .filter(n => typeof n === 'string' && JS_NAME_RE.test(n))

// Every `.js/.mjs/.cjs:L` in evidence, in order, as { path (the longest listed name cited there, or null), line }.
function cited(evidence, names) {
  const out = []
  for (const m of evidence.matchAll(JS_END_RE)) {
    const end = m.index + m[0].length, line = lineAt(evidence, end)
    if (line === null) continue
    const path = names.filter(n => n.length <= end && evidence.slice(end - n.length, end) === n && startsAt(evidence, end - n.length))
      .reduce((a, b) => (a === null || b.length > a.length ? b : a), null)
    out.push({ path, line })
  }
  return out
}

// The listed names cited as `path:L`, in first-appearance order, deduplicated on path + line. names: an array or Set.
export function citations(evidence, names) {
  if (typeof evidence !== 'string') return []
  const byKey = new Map() // insertion order is first appearance
  for (const { path, line } of cited(evidence, jsNames(names))) {
    if (path !== null && !byKey.has(path + '\n' + line)) byKey.set(path + '\n' + line, { path, line })
  }
  return [...byKey.values()]
}

// True when evidence holds a .js/.mjs/.cjs ending: only then does host acceptance need git.
export const mentionsJs = evidence => typeof evidence === 'string' && evidence.search(JS_END_RE) !== -1

// Test-shaped ASCII run prefixes written without `:L`: an unlisted test name the resolver cannot see (R3).
function bareTestRuns(evidence) {
  return [...evidence.matchAll(RUN_RE)].some(run => {
    const ends = [...run[0].matchAll(JS_PREFIX_RE)].map(m => m.index + m[0].length)
    if (!ends.some(end => isTestFile(run[0].slice(0, end).replace(/^\.\//, '')))) return false
    return ends[ends.length - 1] !== run[0].length || lineAt(evidence, run.index + run[0].length) === null
  })
}

// Trust rule A, inverted and per MET, over the names git lists (listed: an array or Set):
//   R1 every `.js/.mjs/.cjs:L` resolves to a listed name; R2 every listed test-shaped name the evidence holds is cited
//   with `:L`; R3 no test-shaped name appears without `:L`. Any break sets unmatched. tests: the test-shaped listed
// names cited, in first-appearance order, which the host must serve and run.
export function acceptanceTargets(criteria, listed) {
  const names = jsNames(listed), testNames = names.filter(isTestFile), tests = new Set()
  let unmatched = false
  for (const c of Array.isArray(criteria) ? criteria : []) {
    if (!isObj(c) || c.status !== 'MET' || typeof c.evidence !== 'string') continue
    const e = c.evidence, cites = cited(e, names)
    if (cites.some(x => x.path === null)) unmatched = true
    for (const { path } of cites) if (path !== null && isTestFile(path)) tests.add(path)
    for (const n of testNames) {
      for (let at = e.indexOf(n); at !== -1; at = e.indexOf(n, at + 1)) {
        const end = at + n.length
        if (startsAt(e, at) && !AFTER_NAME.test(e.slice(end, end + 2)) && lineAt(e, end) === null) unmatched = true
      }
    }
    if (bareTestRuns(e)) unmatched = true
  }
  return { unmatched, tests: [...tests] }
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

// The JS test-file shapes of node --test, jest, vitest, mocha, jasmine and playwright, plus named acceptance, e2e and
// .cases suites. The single source for isTestFile and for the auditor's Host acceptance prose (testShapeProse, which a
// test requires acceptance-auditor.md to contain). Deliberately broad: dev-host refuses a MET naming a test file it
// cannot run (trust rule A), so a missed shape would let a MET stand that nobody ran, while an extra one only escalates.
// Every word may take a trailing `s`.
export const TEST_SHAPES = Object.freeze({
  extensions: Object.freeze(['js', 'mjs', 'cjs']),
  separators: Object.freeze(['.', '-', '_']),
  suffixWords: Object.freeze(['test', 'spec', 'e2e', 'acceptance', 'cases']), // name ends in separator + word
  prefixWords: Object.freeze(['test', 'spec']), // name starts with word + separator, or is the word
  camelWords: Object.freeze(['Test', 'Spec']), // name ends in the word, case-sensitive
  directories: Object.freeze(['test', 'tests', '__tests__', '__test__', 'spec', 'specs', 'e2e', 'acceptance']),
})
const alt = words => '(?:' + words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')'
const { extensions: EXTS, separators: SEPS, suffixWords, prefixWords, camelWords } = TEST_SHAPES
const SEP = '[' + SEPS.map(s => '\\' + s).join('') + ']'
const TEST_BASE_RE = new RegExp('^(?:.+' + SEP + alt(suffixWords) + 's?|' + alt(prefixWords) + 's?(?:' + SEP + '.+)?|.*' +
  alt(camelWords) + 's?)\\.' + alt(EXTS) + '$')
const JS_BASE_RE = new RegExp('^.+\\.' + alt(EXTS) + '$')
const TEST_DIRS = new Set(TEST_SHAPES.directories)
export function isTestFile(relPath) {
  if (typeof relPath !== 'string') return false
  const segs = relPath.split('/'), base = segs[segs.length - 1]
  return JS_BASE_RE.test(base) && (TEST_BASE_RE.test(base) || segs.slice(0, -1).some(seg => TEST_DIRS.has(seg)))
}

// The auditor's bullet stating the shapes above, generated so the prose and isTestFile cannot drift.
export function testShapeProse() {
  const list = (words, pre = '') => {
    const q = words.map(w => '`' + pre + w + '`')
    return q.length === 1 ? q[0] : q.slice(0, -1).join(', ') + ' or ' + q[q.length - 1]
  }
  return '- The host counts a ' + list(EXTS, '.') + ' file as a test file when its name, without the extension, ' +
    'ends in ' + list(SEPS) + ' followed by ' + list(suffixWords) + '; starts with ' + list(prefixWords) +
    ' followed by ' + list(SEPS) + ', or is one of those words; or ends in ' + list(camelWords) +
    ' (case-sensitive). Each of these words may end in an extra `s`. Any such file under a ' +
    list(TEST_SHAPES.directories) + ' directory counts too.'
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
function verdict(c, byPath, names) {
  const cites = citations(c.evidence, names).filter(x => byPath.has(x.path))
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

// confirm(criteria, served, listed) -> { criteria, outcome: 'ok'|'rework'|'escalate', code }. A served entry is
// { path, abs (= the reporter event's `file`), kind (the caller's testKind), source, result (one runAcceptance
// result) }. A non-array criteria or served is treated as empty; served entries that are not non-null objects
// with a string path are ignored; the first entry for a path wins. Escalated and untouched criteria keep their reference.
// listed (optional): every name git lists; citations resolve against it, then keep the served ones. Default: the served paths.
export function confirm(criteria, served, listed) {
  const byPath = new Map()
  for (const s of Array.isArray(served) ? served : []) if (isObj(s) && typeof s.path === 'string' && !byPath.has(s.path)) byPath.set(s.path, s)
  const judged = (Array.isArray(criteria) ? criteria : [])
    .map(c => (isObj(c) && c.status === 'MET' && typeof c.evidence === 'string' ? verdict(c, byPath, listed ?? [...byPath.keys()]) : { c }))
  const esc = judged.find(j => j.code !== undefined)
  const outcome = esc ? 'escalate' : judged.some(j => j.rework) ? 'rework' : 'ok'
  return { criteria: judged.map(j => j.c), outcome, code: esc ? esc.code : null }
}
