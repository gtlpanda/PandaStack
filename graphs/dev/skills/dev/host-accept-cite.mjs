// host-accept-cite.mjs — pure logic over the acceptance auditor's `path:L` citations and runAcceptance
// results (host-accept.mjs). The host keeps a MET, downgrades it to UNMET or escalates it. It never upgrades
// an UNMET and appends only fixed wording plus path[:line], never project output. Inputs are never written.
import { posix } from 'node:path'

// The start of a harness declaration line, for its literal name: `test(` or `await test(` at the start of the line.
const DECL = String.raw`^\s*(?:await\s+)?test\(`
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
// A name ends where the next character is not a letter, digit, mark or underscore (as JS_END_RE's lookahead).
const NAME_AFTER = /^[\p{L}\p{N}\p{M}_]/u
const SPACE = /\s/
// The ASCII run scanner, kept only to catch an unlisted test-shaped name written without `:L` (rule R3 below).
const RUN_RE = /[\w.\/@+-]+/g
const JS_PREFIX_RE = /\.(?:mjs|cjs|js)(?!\w)/g
const NODE_RE = /\bfrom\s*(['"])node:test\1|(?<![\w$.])(?:require|import)\s*\(\s*(['"])node:test\2\s*\)/
const VITEST_RE = /\bfrom\s*(['"])vitest\1|(?<![\w$.])(?:require|import)\s*\(\s*(['"])vitest\2\s*\)/
// One alternation on purpose: the \3 backreference counts groups across both branches. Use only with matchAll (g flag).
const HARNESS_RE = /\bfrom\s*(['"])(\.\.?\/[^'"\n]*)\1|(?<![\w$.])(?:require|import)\s*\(\s*(['"])(\.\.?\/[^'"\n]*)\3\s*\)/g

// A name may start at `at` when nothing before it continues a path; a leading './' is allowed on the same terms.
function startsAt(evidence, at) {
  if (at === 0 || !CONTINUES.test(evidence.slice(Math.max(0, at - 2), at))) return true
  return evidence.slice(at - 2, at) === './' && (at === 2 || !CONTINUES.test(evidence.slice(Math.max(0, at - 4), at - 2)))
}
const lineAt = (evidence, at) => {
  const m = LINE_RE.exec(evidence.slice(at))
  return m !== null && Number(m[1]) <= 1000000 ? Number(m[1]) : null
}
const jsNames = names => names.filter(n => JS_NAME_RE.test(n))

// Every occurrence in evidence of a listed name, of any extension, that starts cleanly and ends at a name boundary.
function spansIn(evidence, names) {
  const out = []
  for (const n of names) {
    for (let at = evidence.indexOf(n); at !== -1; at = evidence.indexOf(n, at + 1)) {
      const end = at + n.length
      if (startsAt(evidence, at) && !NAME_AFTER.test(evidence.slice(end, end + 2))) out.push({ start: at, end })
    }
  }
  return out
}
// True when a listed span with no whitespace holds [start, end] and is longer (or, with orEqual, the same): the text
// there names that longer file (tests/a.test.mjs.snap, foo.test.js.bak, tests/config.js.test.mjs). A name holding
// whitespace never consumes, which keeps the names citationCandidates must ask about few.
const covered = (spans, evidence, start, end, orEqual = false) => spans.some(o => o.start <= start && o.end >= end &&
  (orEqual || o.end - o.start > end - start) && !SPACE.test(evidence.slice(o.start, o.end)))

// One mention per .js/.mjs/.cjs ending in evidence, in order: { path (the longest listed JS name with a clean start that
// ends there, or null), line (a valid `:L` right after it, or null) }. A named mention inside a longer listed name of
// any extension is part of that name and dropped: tests/a.test.mjs inside tests/a.test.mjs.snap is no mention.
function mentionsIn(evidence, names, spans) {
  return [...evidence.matchAll(JS_END_RE)].map(m => {
    const end = m.index + m[0].length
    const path = names.filter(n => n.length <= end && evidence.slice(end - n.length, end) === n && startsAt(evidence, end - n.length))
      .reduce((a, b) => (a === null || b.length > a.length ? b : a), null)
    return { path, line: lineAt(evidence, end), start: path === null ? end : end - path.length, end }
  }).filter(m => m.path === null || !covered(spans, evidence, m.start, m.end))
}
const listedNames = names => [...new Set(names instanceof Set ? names : Array.isArray(names) ? names : [])]
  .filter(n => typeof n === 'string' && n !== '')
// Every `.js/.mjs/.cjs:L` in evidence, in order, as { path (the listed name cited there, or null), line }.
function cited(evidence, listed) {
  const all = listedNames(listed)
  return mentionsIn(evidence, jsNames(all), spansIn(evidence, all)).filter(m => m.line !== null)
}

// Bounds on what one acceptance asks git: a name reaches back at most LOOKBACK bytes (macOS PATH_MAX; a longer cited
// name resolves to nothing and escalates), at most MAX_ENDINGS JS endings across all MET evidence, and at most
// MAX_CANDIDATE_BYTES of distinct names. Past a bound the host refuses rather than ask git about an unbounded set.
const LOOKBACK = 1024, MAX_ENDINGS = 256, MAX_CANDIDATE_BYTES = 4 * 1048576
const tooMany = () => Object.assign(Error('Host acceptance refused: the evidence names too many possible paths'),
  { code: 'HOST_ACCEPT_TOO_MANY' })

// Every name a citation in these MET criteria could resolve to, or a longer listed name could consume it with: each
// clean-start substring of at most LOOKBACK characters, a plain relative path, that ends at a .js/.mjs/.cjs ending, or
// holds no whitespace and ends at a name boundary after one. Git is asked about these names only, so discovery is bounded
// by the evidence, not the repository, and resolves as it would against a full listing. Throws HOST_ACCEPT_TOO_MANY
// past a bound.
export function citationCandidates(criteria) {
  const out = new Set()
  let endings = 0, bytes = 0
  for (const c of Array.isArray(criteria) ? criteria : []) {
    if (!isObj(c) || c.status !== 'MET' || typeof c.evidence !== 'string') continue
    const e = c.evidence
    for (const m of e.matchAll(JS_END_RE)) {
      if (++endings > MAX_ENDINGS) throw tooMany()
      const end = m.index + m[0].length, stops = [end]
      for (let k = end + 1; k <= Math.min(e.length, end + LOOKBACK) && !SPACE.test(e[k - 1]); k++) {
        if (!NAME_AFTER.test(e.slice(k, k + 2))) stops.push(k)
      }
      // Names past the ending hold no whitespace (covered), so they start after the last whitespace before it.
      let word = end
      while (word > 0 && !SPACE.test(e[word - 1])) word--
      for (const stop of stops) {
        for (let s = Math.max(0, stop - LOOKBACK, stop === end ? 0 : word); s < end; s++) {
          if (!startsAt(e, s)) continue
          const name = e.slice(s, stop)
          if (out.has(name) || name.includes('\0') || name.split('/').some(seg => seg === '' || seg === '.' || seg === '..')) continue
          if ((bytes += Buffer.byteLength(name)) > MAX_CANDIDATE_BYTES) throw tooMany()
          out.add(name)
        }
      }
    }
  }
  return [...out]
}

// The listed names cited as `path:L`, in first-appearance order, deduplicated on path + line. names: an array or Set.
export function citations(evidence, names) {
  if (typeof evidence !== 'string') return []
  const byKey = new Map() // insertion order is first appearance
  for (const { path, line } of cited(evidence, names)) {
    if (path !== null && !byKey.has(path + '\n' + line)) byKey.set(path + '\n' + line, { path, line })
  }
  return [...byKey.values()]
}

// True when evidence holds a .js/.mjs/.cjs ending: only then does host acceptance need git.
export const mentionsJs = evidence => typeof evidence === 'string' && evidence.search(JS_END_RE) !== -1

// R3: a test-shaped JS prefix of an ASCII run that is not the whole run followed by `:L`, and not a listed name or
// inside one (spans; those R2 judges): an unlisted test name the resolver cannot see.
function bareTestRuns(evidence, spans) {
  return [...evidence.matchAll(RUN_RE)].some(run => {
    const lead = run[0].startsWith('./') ? 2 : 0, runEnd = run.index + run[0].length
    return [...run[0].matchAll(JS_PREFIX_RE)].some(m => {
      const p = m.index + m[0].length
      if (!isTestFile(run[0].slice(lead, p))) return false
      if (p === run[0].length && lineAt(evidence, runEnd) !== null) return false
      return !covered(spans, evidence, run.index + lead, run.index + p, true)
    })
  })
}

// Trust rule A, inverted and per MET, over the names git lists (listed: an array or Set):
//   R1 every `.js/.mjs/.cjs:L` resolves to a listed name; R2 every listed test-shaped name the evidence holds is cited
//   with `:L`; R3 no test-shaped name appears without `:L`. Any break sets unmatched. tests: the test-shaped listed
// names cited, in first-appearance order, which the host must serve and run.
export function acceptanceTargets(criteria, listed) {
  const all = listedNames(listed), names = jsNames(all), tests = new Set()
  let unmatched = false
  for (const c of Array.isArray(criteria) ? criteria : []) {
    if (!isObj(c) || c.status !== 'MET' || typeof c.evidence !== 'string') continue
    const spans = spansIn(c.evidence, all)
    for (const { path, line } of mentionsIn(c.evidence, names, spans)) {
      if (path === null ? line !== null : isTestFile(path) && line === null) unmatched = true // R1 : R2
      else if (path !== null && isTestFile(path)) tests.add(path)
    }
    if (bareTestRuns(c.evidence, spans)) unmatched = true // R3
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
  // node:test or the harness decides, exactly as before vitest support: a harness test that writes a vitest fixture as a
  // string stays a harness test. Only a file importing neither runs under its package's vitest (host-accept-vitest.mjs).
  if (node || harness) return node && harness ? 'mixed' : node ? 'node' : 'harness'
  return VITEST_RE.test(source) ? 'vitest' : null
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

// F3: what a cited line of a test file is. Broad on purpose: a line wrongly read as a declaration only escalates, and a
// line rides as an assertion only when it reads as one and as no declaration, so a form missed here escalates too.
const REGISTRARS = ['test', 'it', 'describe', 'suite', 'bench']
// A string literal on one line, and a trailing comment: their words are no call (`'go test ./...'`, `// honour it ...`).
const STRING_RE = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\\n]|\\.)*`/g
const code = text => text.replace(STRING_RE, '""').replace(/\/\/.*$/, '')
// A registrar called as a method: with a literal name (t.test('sub', ..)), or starting a statement (a subtest in a
// loop: await t.test(c.name, ..)). A regex's test(s) in an assertion is neither.
const METHOD_RE = new RegExp(String.raw`\.(?:${REGISTRARS.join('|')})\s*\(\s*['"\x60]|^\s*(?:await\s+)?[\w$]+\.(?:${REGISTRARS.join('|')})\s*\(`)
// A line starting with a call whose first argument is a string literal, as a test's name is: a wrapper (check('x', ..)),
// unless the callee is an assertion (expect('a').toBe('a')).
const NAMED_CALL_RE = /^\s*(?:await\s+)?([\w$.]+)(?:\([^()\n]*\))*\s*\(\s*['"`]/
const ASSERTION_RE = /(?<![\w$])(?:assert|expect)(?![\w$])/
// A registrar bound to another name, by any module: `import { test as nt }`, `const { test: nt } = ..`, `import nt from 'node:test'`.
const BINDINGS_RE = /\{([^{}]*)\}\s*(?:from\b|=)/g
const ALIAS_RE = new RegExp(String.raw`^\s*(?:type\s+)?(?:${REGISTRARS.join('|')})\s*(?:as|:)\s*([\w$]+)\s*$`)
const NODE_DEFAULT_RE = /\bimport\s+([\w$]+)\s*(?:,[^;]*?)?from\s*(['"])node:test\2/

// The F3 reading of one test file's source: opens(L) when a registrar or its alias is called or chained on line L
// outside its strings (test(, it.each([..])(, nt() or called as a method (METHOD_RE); declares(L) also for a wrapper's
// named call; asserts(L) when L reads as an assertion outside its strings and declares nothing.
function testLines(source) {
  const lines = typeof source === 'string' ? source.split('\n') : []
  const names = [...REGISTRARS]
  for (const m of lines.join('\n').matchAll(BINDINGS_RE)) for (const spec of m[1].split(',')) names.push(ALIAS_RE.exec(spec)?.[1])
  names.push(NODE_DEFAULT_RE.exec(lines.join('\n'))?.[1])
  const escaped = names.filter(n => n !== undefined).map(n => n.replace(/\$/g, '\\$'))
  const registrar = new RegExp(String.raw`(?<![\w$.])(?:${escaped.join('|')})\s*[.(]`)
  const text = L => lines[L - 1] ?? ''
  const named = L => { const m = NAMED_CALL_RE.exec(text(L)); return m !== null && !ASSERTION_RE.test(m[1]) }
  const opens = L => registrar.test(code(text(L))) || METHOD_RE.test(text(L)), declares = L => opens(L) || named(L)
  return { count: lines.length, text, opens, declares, asserts: L => ASSERTION_RE.test(code(text(L))) && !declares(L) }
}

// The test enclosing line L: the nearest line above it that a registrar opens, or 0. Wrapper calls are not counted
// here (any setup call with a string argument would look like one), so a test only a wrapper declares encloses nothing.
function enclosingTest(shape, L) {
  for (let i = L - 1; i >= 1; i--) if (shape.opens(i)) return i
  return 0
}

// Whole-file counts confirm a declaration only when it is provably the one test: the only declaration of any form in
// the file, and the run reports exactly one test, passed.
function onlyTest(shape, line, c) {
  if (c === null || !shape.declares(line) || c.pass !== 1 || c.fail !== 0 || c.skipped !== 0) return false
  let n = 0
  for (let L = 1; L <= shape.count; L++) if (shape.declares(L)) n++
  return n === 1
}

const isObj = x => x !== null && typeof x === 'object'
const usesCounts = kind => kind === 'harness' || kind === 'mixed'
const failing = e => e.type === 'fail' && !e.skip && !e.todo // F3 todo and F4 skip failures do not fail

// One served file's usable result, or null (NO_RESULT). F1: events null means no events.
// A record runAcceptance marked with an error is no result, except a vitest file vitest did not collect, which keeps its
// own code. A vitest result must carry its events: missing events are never read as an empty pass.
function readResult({ kind, result: r }) {
  if (isObj(r) && kind === 'vitest' && r.error === 'HOST_ACCEPT_NOT_COLLECTED') return { error: r.error }
  if (!isObj(r) || r.error !== undefined || !Number.isInteger(r.code) || (usesCounts(kind) && !isObj(r.counts))) return null
  if (kind === 'vitest' && !Array.isArray(r.events)) return null
  const events = Array.isArray(r.events) ? r.events.filter(isObj) : [], counts = isObj(r.counts) ? r.counts : null
  return { events, counts, stdout: r.stdout, failed: r.code !== 0 || events.some(failing) || counts?.fail > 0 }
}

// One citation at its exact line: null when nothing matches, else { failed, skipped }. Never the nearest earlier
// declaration: in host mode the auditor cites the declaration line, and a guess can credit the wrong test.
// (a) reporter events at the line in this exact file (F2: a plain absolute path); (b) the harness line for a
// literal name, no fallback; (c) for a harness or mixed file, whole-file counts, only when onlyTest proves the
// declaration is the one test that ran.
function judge(entry, file, line, shape) {
  const ev = file.events.filter(e => e.line === line && e.file === entry.abs)
  if (ev.length > 0) return { failed: ev.some(failing), skipped: ev.some(e => e.skip || e.todo) }
  if (entry.kind === 'vitest') return null // only vitest's own per-test results count, never a name or count fallback
  const name = harnessName(shape.text(line))
  if (name !== null) {
    const st = harnessStatus(file.stdout, name)
    return st === null ? null : { failed: st === 'fail', skipped: st === 'skip' }
  }
  return usesCounts(entry.kind) && onlyTest(shape, line, file.counts) ? { failed: false, skipped: false } : null
}

// The verdict for one MET criterion: { c } kept or changed, { c, code } escalated, { c, rework } downgraded.
function verdict(c, byPath, names) {
  const cites = citations(c.evidence, names).filter(x => byPath.has(x.path))
  if (cites.length === 0) return { c }
  const files = new Map()
  for (const { path } of cites) if (!files.has(path)) files.set(path, readResult(byPath.get(path)))
  if ([...files.values()].includes(null)) return { c, code: 'HOST_ACCEPT_NO_RESULT' }
  const uncollected = [...files.values()].find(f => f.error !== undefined)
  if (uncollected) return { c, code: uncollected.error }
  const shapes = new Map([...files.keys()].map(path => [path, testLines(byPath.get(path).source)]))
  const at = (x, line) => judge(byPath.get(x.path), files.get(x.path), line, shapes.get(x.path))
  const judged = cites.map(x => ({ ...x, j: at(x, x.line) }))
  const matched = judged.filter(x => x.j !== null)
  // F3: every other cited line must be an assertion, judged as the test enclosing it. A cited declaration with no result
  // (registered only under a flag the host never sets), a line that reads as no assertion, or one in a test with no
  // result is unmatched: a passing citation beside it never covers it.
  const riders = []
  for (const x of judged.filter(y => y.j === null)) {
    const shape = shapes.get(x.path), test = shape.asserts(x.line) ? enclosingTest(shape, x.line) : 0
    const j = test > 0 ? at(x, test) : null
    if (j === null) return { c, code: 'HOST_ACCEPT_UNMATCHED' }
    riders.push({ ...x, j })
  }
  // Every cited test file needs its own matched declaration; its other cited lines are assertion lines. A match in one
  // file never covers another file whose citations all miss.
  const confirmed = new Set(matched.map(x => x.path))
  if ([...files.keys()].some(path => !confirmed.has(path))) return { c, code: 'HOST_ACCEPT_UNMATCHED' }
  const hit = [...matched, ...riders].find(x => x.j.failed)
  const where = hit ? hit.path + ':' + hit.line : [...files].find(([, f]) => f.failed)?.[0]
  if (where !== undefined) return { c: { ...c, status: 'UNMET', evidence: c.evidence + ' | host: UNMET, ' + where + ' failed on the host' }, rework: true }
  if ([...matched, ...riders].some(x => x.j.skipped)) return { c, code: 'HOST_ACCEPT_SKIPPED' }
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
