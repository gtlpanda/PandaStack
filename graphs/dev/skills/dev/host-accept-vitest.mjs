// Host acceptance for vitest files: find the package's own installed vitest, build the exact argv, and read vitest's
// JSON report into the reporter events confirm() already judges ({ type, file, line, nesting, skip, todo }).
// Fail-closed throughout: no trusted runner refuses HOST_ACCEPT_NO_RUNNER, a file vitest did not collect is
// HOST_ACCEPT_NOT_COLLECTED, and any report without one exact per-test result list is HOST_ACCEPT_NO_RESULT. None of
// these is ever read as a pass. Facts below were probed with vitest 5.1.1, the only major accepted.
import { existsSync, lstatSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { readNoLinks } from './host-verify.mjs'

const check = ok => { if (!ok) throw Error('Invalid host acceptance') }
const noRunner = (path, why) => Object.assign(Error('Host acceptance refused: ' + path + ': ' + why), { code: 'HOST_ACCEPT_NO_RUNNER' })
// A file's parsed JSON, read link-free; undefined when it is absent, linked, too large, unreadable or not JSON. Callers
// check the parsed value's shape themselves, so no JSON value (null included) is ever read as "absent".
function readJson(abs, max) {
  let bytes
  try { bytes = readNoLinks(abs, max) } catch { return undefined }
  if (bytes === null) return undefined
  try { return JSON.parse(bytes.toString('utf8')) } catch { return undefined }
}
// True when anything at all is at abs (a file, a directory, a link, even a dangling one, or an unreadable entry); false
// only when nothing is (ENOENT, ENOTDIR). Only then may the package search move up a directory.
function occupied(abs) {
  try { lstatSync(abs); return true } catch (error) { return error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR' }
}
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const isStr = v => typeof v === 'string'
// Semver of major 5: optional prerelease (a numeric identifier has no leading zero), optional build metadata, in order.
// NUM: a version number; PRE: a prerelease identifier, numeric without a leading zero or alphanumeric; BUILD: any.
const NUM = '(?:0|[1-9]\\d*)', PRE = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)', BUILD = '[0-9A-Za-z-]+'
const MAJOR_5 = new RegExp('^5\\.' + NUM + '\\.' + NUM + '(?:-' + PRE + '(?:\\.' + PRE + ')*)?(?:\\+' + BUILD + '(?:\\.' + BUILD + ')*)?$')

// The package that owns a repo-relative test file: the nearest directory, up to and including the repo root, holding
// a package.json. The nearest package.json present decides: if it cannot be read as a JSON object (linked, over 1 MiB,
// unreadable, a directory, not JSON, or a JSON null) the search refuses there and never moves on to an outer package's runner. Its test script must be `vitest run` after trimming (verify.sh's own rule, so acceptance runs the
// suite verify runs), and its node_modules/vitest must be a real, unlinked install of major 5 with vitest.mjs present.
// Returns { dir, entry, version }; throws HOST_ACCEPT_NO_RUNNER naming the file and the reason. No PATH lookup, no npx,
// no .bin link, nothing above the repo root.
export function vitestPackage({ repo, path } = {}) {
  check(typeof repo === 'string' && isAbsolute(repo) && typeof path === 'string' && path !== '' && !path.startsWith('/') &&
    !path.split('/').some(s => s === '' || s === '.' || s === '..'))
  const segments = path.split('/')
  for (let i = segments.length - 1; i >= 0; i--) {
    const dir = join(repo, ...segments.slice(0, i)), manifest = join(dir, 'package.json')
    if (!occupied(manifest)) continue
    const pkg = readJson(manifest, 1048576)
    if (!isObj(pkg)) throw noRunner(path, manifest + ' cannot be read as a JSON object (linked, unreadable, over 1 MiB or not JSON)')
    const script = isObj(pkg.scripts) ? pkg.scripts.test : undefined
    if (!isStr(script) || script.trim() !== 'vitest run') {
      throw noRunner(path, 'the test script in ' + join(dir, 'package.json') + ' is not "vitest run"')
    }
    const meta = readJson(join(dir, 'node_modules/vitest/package.json'), 1048576)
    if (!isObj(meta) || !isStr(meta.version)) {
      throw noRunner(path, 'vitest is not installed in ' + join(dir, 'node_modules') + ' as a real directory (install dependencies there)')
    }
    // A different package installed under the name (an alias or a fork) is not vitest, whatever its version.
    if (meta.name !== 'vitest') throw noRunner(path, join(dir, 'node_modules/vitest/package.json') + ' does not name the package vitest')
    if (!MAJOR_5.test(meta.version)) throw noRunner(path, 'vitest ' + meta.version + ' is not major 5')
    const entry = join(dir, 'node_modules/vitest/vitest.mjs')
    let bytes = null
    try { bytes = readNoLinks(entry, 1048576) } catch { /* unreadable: refused below */ }
    if (bytes === null) throw noRunner(path, entry + ' is missing, linked or unreadable')
    return { dir, entry, version: meta.version }
  }
  throw noRunner(path, 'no package.json between it and the repo root')
}

// The argv for one file, run with cwd = the package dir (vitestPackage's dir: vitest's root and config come from it).
// The filter is the absolute path: vitest matches it as a substring, and a relative name could start with '-' and
// be read as an option. Caches off: --no-cache (results ordering) and --no-fsModuleCache, whose default writes
// node_modules/.vitest-cache inside the repo (probed: --no-cache alone still wrote it). No --passWithNoTests.
export function vitestArgv({ entry, abs, dest } = {}) {
  check([entry, abs, dest].every(p => typeof p === 'string' && isAbsolute(p)))
  return [process.execPath, entry, 'run', '--reporter=json', '--outputFile=' + dest, '--includeTaskLocation',
    '--no-file-parallelism', '--no-cache', '--no-fsModuleCache', '--configLoader', 'runner', abs]
}

// vitest's file filter is a substring of the path, so `run <abs>` also runs any file whose path contains abs (probed:
// an ignored a.test.jsx beside a.test.js ran). The host first lists what that same filter and config collect, which
// executes no test file, and runs only when the list is exactly abs.
export function vitestListArgv({ entry, abs, dest } = {}) {
  check([entry, abs, dest].every(p => typeof p === 'string' && isAbsolute(p)))
  return [process.execPath, entry, 'list', '--filesOnly', '--json=' + dest, '--no-cache', '--no-fsModuleCache', '--configLoader',
    'runner', abs]
}

// null when the list at dest is exactly [{ file: abs }]; else the refusal: HOST_ACCEPT_NOT_COLLECTED for an empty list,
// HOST_ACCEPT_NOT_EXACT for any other set of files (an extra, a duplicate, another file), and HOST_ACCEPT_NO_RESULT when
// the list is unreadable or not an array of { file: string }.
export function vitestListed({ dest, abs } = {}) {
  if (typeof dest !== 'string' || typeof abs !== 'string' || !isAbsolute(abs)) return 'HOST_ACCEPT_NO_RESULT'
  const list = readJson(dest, 1048576)
  if (!Array.isArray(list) || !list.every(f => isObj(f) && isStr(f.file))) return 'HOST_ACCEPT_NO_RESULT'
  if (list.length === 0) return 'HOST_ACCEPT_NOT_COLLECTED'
  return list.length === 1 && list[0].file === abs ? null : 'HOST_ACCEPT_NOT_EXACT'
}

// The config file vitest 5.1.1 loads from its root (the package dir), in its own order: the first of these names that
// exists (findConfigFile, existsSync, so a dangling link is skipped). null when there is none. It runs as code in both
// the list and the run, so the caller requires git to list it; one that is a link or not a regular file refuses here.
const CONFIG_FILES = ['vitest.config', 'vite.config'].flatMap(name => ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'].map(ext => name + ext))
export function vitestConfig({ dir, path } = {}) {
  check(typeof dir === 'string' && isAbsolute(dir) && typeof path === 'string' && path !== '')
  const found = CONFIG_FILES.map(name => join(dir, name)).find(abs => existsSync(abs))
  if (found === undefined) return null
  let regular = false
  try { regular = lstatSync(found).isFile() } catch { /* unreadable: refused below */ }
  if (!regular) throw noRunner(path, found + ' is not a regular file')
  return found
}

// vitest status -> the reporter event fields. A skip reads as a skipped pass and a todo as a todo pass, exactly as
// node:test reports them, so judge() and the outcome precedence stay one rule for both runners. A Map, so a lookup never
// coerces its key: ["passed"] or "constructor" finds nothing.
const STATUS = new Map([
  ['passed', { type: 'pass', skip: false, todo: false }], ['failed', { type: 'fail', skip: false, todo: false }],
  ['skipped', { type: 'pass', skip: true, todo: false }], ['pending', { type: 'pass', skip: true, todo: false }],
  ['todo', { type: 'pass', skip: false, todo: true }],
])

// One assertion entry as a reporter event, or null unless every field read has its exact type: status one of the five
// strings, location an object whose line is an integer >= 1, ancestorTitles an array of strings.
function eventOf(a, abs) {
  if (!isObj(a) || !isStr(a.status) || !STATUS.has(a.status) || !isObj(a.location)) return null
  const { line } = a.location
  if (!Number.isInteger(line) || line < 1 || !Array.isArray(a.ancestorTitles) || !a.ancestorTitles.every(isStr)) return null
  const { type, skip, todo } = STATUS.get(a.status)
  return { type, file: abs, line, nesting: a.ancestorTitles.length, skip, todo }
}
const NO_RESULT = { events: null, error: 'HOST_ACCEPT_NO_RESULT' }
// The report's five counts, each a non-negative integer, must reconcile with the rows: total = rows, and each count =
// the rows of its statuses (skipped and pending are both counted as pending). A declared test with no row, an extra or
// duplicated row, or a wrong count means the rows are not the whole result.
const COUNTED = [['numPassedTests', ['passed']], ['numFailedTests', ['failed']], ['numPendingTests', ['skipped', 'pending']],
  ['numTodoTests', ['todo']]]
const count = v => Number.isInteger(v) && v >= 0
function reconciles(report, rows) {
  if (!count(report.numTotalTests) || report.numTotalTests !== rows.length) return false
  return COUNTED.every(([key, statuses]) => count(report[key]) && report[key] === rows.filter(a => statuses.includes(a.status)).length)
}

// { events, error: null } for a report holding exactly one file, named exactly abs, with one valid entry per test;
// { events: null, error } otherwise. Zero files is HOST_ACCEPT_NOT_COLLECTED (vitest exits 1 and writes an empty
// testResults when its config does not collect the file). A second file is refused, not ignored: the filter is a
// substring. A file with no per-test entries (an import or setup failure) is NO_RESULT, so it escalates and never
// starts a rework. Line: the it()/test() call (location.line); test.each cases share it. Nesting: the describe depth.
// Every field read is checked at its exact type, and one entry of any other shape makes the whole report NO_RESULT:
// a report is never partly trusted.
export function vitestEvents({ dest, abs } = {}) {
  if (typeof dest !== 'string' || typeof abs !== 'string' || !isAbsolute(abs)) return NO_RESULT
  const report = readJson(dest, 16 * 1048576)
  if (!isObj(report) || !Array.isArray(report.testResults)) return NO_RESULT
  if (report.testResults.length === 0) return { events: null, error: 'HOST_ACCEPT_NOT_COLLECTED' }
  const [file] = report.testResults
  if (report.testResults.length !== 1 || !isObj(file) || !isStr(file.name) || file.name !== abs) return NO_RESULT
  if (!Array.isArray(file.assertionResults) || file.assertionResults.length === 0) return NO_RESULT
  const events = file.assertionResults.map(a => eventOf(a, abs))
  if (events.includes(null) || !reconciles(report, file.assertionResults)) return NO_RESULT
  return { events, error: null }
}
