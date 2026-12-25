// Host acceptance for vitest files: find the package's own installed vitest, build the exact argv, and read vitest's
// JSON report into the reporter events confirm() already judges ({ type, file, line, nesting, skip, todo }).
// Fail-closed throughout: no trusted runner refuses HOST_ACCEPT_NO_RUNNER, a file vitest did not collect is
// HOST_ACCEPT_NOT_COLLECTED, and any report without one exact per-test result list is HOST_ACCEPT_NO_RESULT. None of
// these is ever read as a pass. Facts below were probed with vitest 5.1.1, the only major accepted.
import { isAbsolute, join } from 'node:path'
import { readNoLinks } from './host-verify.mjs'

const check = ok => { if (!ok) throw Error('Invalid host acceptance') }
const noRunner = (path, why) => Object.assign(Error('Host acceptance refused: ' + path + ': ' + why), { code: 'HOST_ACCEPT_NO_RUNNER' })
// A file's parsed JSON, read link-free: null when absent, linked or too large; undefined when unreadable or not JSON.
function readJson(abs, max) {
  let bytes
  try { bytes = readNoLinks(abs, max) } catch { return undefined }
  if (bytes === null) return null
  try { return JSON.parse(bytes.toString('utf8')) } catch { return undefined }
}
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)

// The package that owns a repo-relative test file: the nearest directory, up to and including the repo root, holding
// a package.json. Its test script must be `vitest run` after trimming (verify.sh's own rule, so acceptance runs the
// suite verify runs), and its node_modules/vitest must be a real, unlinked install of major 5 with vitest.mjs present.
// Returns { dir, entry, version }; throws HOST_ACCEPT_NO_RUNNER naming the file and the reason. No PATH lookup, no npx,
// no .bin link, nothing above the repo root.
export function vitestPackage({ repo, path } = {}) {
  check(typeof repo === 'string' && isAbsolute(repo) && typeof path === 'string' && path !== '' && !path.startsWith('/') &&
    !path.split('/').some(s => s === '' || s === '.' || s === '..'))
  const segments = path.split('/')
  for (let i = segments.length - 1; i >= 0; i--) {
    const dir = join(repo, ...segments.slice(0, i)), pkg = readJson(join(dir, 'package.json'), 1048576)
    if (pkg === null) continue
    if (!isObj(pkg)) throw noRunner(path, join(dir, 'package.json') + ' is not readable JSON')
    const script = isObj(pkg.scripts) ? pkg.scripts.test : undefined
    if (typeof script !== 'string' || script.trim() !== 'vitest run') {
      throw noRunner(path, 'the test script in ' + join(dir, 'package.json') + ' is not "vitest run"')
    }
    const meta = readJson(join(dir, 'node_modules/vitest/package.json'), 1048576)
    if (!isObj(meta) || typeof meta.version !== 'string') {
      throw noRunner(path, 'vitest is not installed in ' + join(dir, 'node_modules') + ' as a real directory (install dependencies there)')
    }
    if (!/^5\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(meta.version)) throw noRunner(path, 'vitest ' + meta.version + ' is not major 5')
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

// vitest status -> the reporter event fields. A skip reads as a skipped pass and a todo as a todo pass, exactly as
// node:test reports them, so judge() and the outcome precedence stay one rule for both runners.
const STATUS = {
  passed: { type: 'pass', skip: false, todo: false }, failed: { type: 'fail', skip: false, todo: false },
  skipped: { type: 'pass', skip: true, todo: false }, pending: { type: 'pass', skip: true, todo: false },
  todo: { type: 'pass', skip: false, todo: true },
}
const NO_RESULT = { events: null, error: 'HOST_ACCEPT_NO_RESULT' }

// { events, error: null } for a report holding exactly one file, named exactly abs, with one valid entry per test;
// { events: null, error } otherwise. Zero files is HOST_ACCEPT_NOT_COLLECTED (vitest exits 1 and writes an empty
// testResults when its config does not collect the file). A second file is refused, not ignored: the filter is a
// substring. A file with no per-test entries (an import or setup failure) is NO_RESULT, so it escalates and never
// starts a rework. Line: the it()/test() call (location.line); test.each cases share it. Nesting: the describe depth.
export function vitestEvents({ dest, abs } = {}) {
  if (typeof dest !== 'string' || typeof abs !== 'string' || !isAbsolute(abs)) return NO_RESULT
  const report = readJson(dest, 16 * 1048576)
  if (!isObj(report) || !Array.isArray(report.testResults)) return NO_RESULT
  if (report.testResults.length === 0) return { events: null, error: 'HOST_ACCEPT_NOT_COLLECTED' }
  const [file] = report.testResults
  if (report.testResults.length !== 1 || !isObj(file) || file.name !== abs) return NO_RESULT
  if (!Array.isArray(file.assertionResults) || file.assertionResults.length === 0) return NO_RESULT
  const events = []
  for (const a of file.assertionResults) {
    const fields = isObj(a) && Object.hasOwn(STATUS, a.status) ? STATUS[a.status] : null
    const line = isObj(a) && isObj(a.location) ? a.location.line : undefined
    if (fields === null || !Number.isInteger(line) || line < 1 || !Array.isArray(a.ancestorTitles)) return NO_RESULT
    events.push({ type: fields.type, file: abs, line, nesting: a.ancestorTitles.length, skip: fields.skip, todo: fields.todo })
  }
  return { events, error: null }
}
