// Host acceptance: run already-validated test files on the host, one pinned child per file, sequentially,
// and return raw results. Later parts validate the file list and interpret the events.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { digest, launch, outsideTempRoots, readNoLinks, scratchParent, toolPath, withScratch } from './host-verify.mjs'

// Reviewed child files. Any edit to either one needs a re-pin from its final bytes.
const pins = {
  'accept-reporter.mjs': '2816301201c78ae008fa0873e489fc73f1ca44dd734419bf04476214d7b67c08',
  'accept-runner.mjs': 'd9a95939e31adb7ae89fde7e9a58353ebed7ebd1c933149f4f3e88c364425f16',
}
const here = name => join(import.meta.dirname, name)
const reporterPath = here('accept-reporter.mjs'), runnerPath = here('accept-runner.mjs')
// Node loads --test-reporter as a module specifier, so a raw path with '#', '?' or '%XX' would name another
// module: pass a file URL. --test-reporter-destination and the script argument are plain filesystem paths.
const reporterURL = pathToFileURL(reporterPath).href
const KEYS = JSON.stringify(['file', 'line', 'nesting', 'skip', 'todo', 'type'])
const check = ok => { if (!ok) throw Error('Invalid host acceptance') }
const MAX_FILES = 20 // runAcceptance's batch limit, which candidates() also enforces
function exactEvent(e) {
  return e !== null && typeof e === 'object' && JSON.stringify(Object.keys(e).sort()) === KEYS &&
    (e.type === 'pass' || e.type === 'fail') && typeof e.file === 'string' && Number.isInteger(e.line) &&
    Number.isInteger(e.nesting) && typeof e.skip === 'boolean' && typeof e.todo === 'boolean'
}
// Null unless every line is one exact reporter event. Never throws: the children have already run.
function readEvents(dest) {
  try {
    const bytes = readNoLinks(dest, 16 * 1048576)
    if (bytes === null) return null
    const text = bytes.toString('utf8')
    if (text === '') return []
    const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n')
    const events = lines.map(line => JSON.parse(line))
    return events.every(exactEvent) ? events : null
  } catch { return null }
}
// Exactly the three harness counts, or null for anything else (including an empty fd 3).
function readCounts(text) {
  try {
    const counts = JSON.parse(text)
    const { pass, fail, skipped } = counts !== null && typeof counts === 'object' ? counts : {}
    return [pass, fail, skipped].every(n => Number.isInteger(n)) ? { pass, fail, skipped } : null
  } catch { return null }
}

// A vitest runner as candidates() found it: a package dir inside the repo and its node_modules/vitest/vitest.mjs.
const vitestRunner = (repo, v) => v !== null && typeof v === 'object' && typeof v.dir === 'string' &&
  (v.dir === repo || v.dir.startsWith(repo + '/')) && v.entry === join(v.dir, 'node_modules/vitest/vitest.mjs')

// files: [{ path, harness, vitest? }]. With vitest ({ dir, entry } from candidates) the file runs under the package's
// own vitest in that dir, and only when vitest's list of what it would collect is exactly that file; otherwise nothing
// runs and the result carries the list's error (HOST_ACCEPT_NOT_EXACT, HOST_ACCEPT_NOT_COLLECTED, HOST_ACCEPT_NO_RESULT).
// A run whose report holds no per-test result for exactly that file carries HOST_ACCEPT_NOT_COLLECTED or _NO_RESULT.
export async function runAcceptance({ root, repo, runDir, files, signal, deadlineMs }) {
  const deadline = Math.min(Date.now() + 600000, deadlineMs - 1000)
  signal?.throwIfAborted()
  check(Array.isArray(files) && files.length >= 1 && files.length <= MAX_FILES)
  check(files.every(f => f?.vitest === undefined || (f.harness !== true && vitestRunner(repo, f.vitest))))
  const vitest = files.some(f => f.vitest !== undefined) ? await import('./host-accept-vitest.mjs') : null
  for (const [name, sha] of Object.entries(pins)) {
    let bytes = null
    try { bytes = readNoLinks(here(name), 1048576) } catch { /* unreadable: refused below */ }
    check(bytes !== null && digest(bytes) === sha)
  }
  check(isAbsolute(tmpdir()) && realpathSync(repo) === repo)
  // The temp-root rule of runVerification in host-verify.mjs: no run dir or scratch under a system temp root.
  const run = realpathSync(runDir), parent = scratchParent(root, repo)
  check(outsideTempRoots(run, parent))
  // Evidence under the canonical run dir: readNoLinks refuses a symlink anywhere in the path.
  const PATH = toolPath(repo), evidence = mkdtempSync(join(run, 'accept-evidence-'))
  return withScratch(parent, async scratch => {
    const results = []
    for (const [n, { path, harness, vitest: runner }] of files.entries()) {
      // A fresh 0700 HOME and TMPDIR per file. The env never inherits the parent's variables.
      const HOME = mkdtempSync(join(scratch, 'home-')), TMPDIR = mkdtempSync(join(scratch, 'tmp-'))
      const abs = join(repo, path), dest = join(evidence, n + (runner ? '.json' : '.jsonl'))
      const child = async argv => {
        try {
          return await launch(argv, { cwd: runner ? runner.dir : repo, env: { PATH, HOME, TMPDIR, npm_config_update_notifier: 'false' },
            deadline, signal, fd3: harness === true })
        } catch (error) {
          // Only the child's own exit code or output overflow becomes a record. Every other rejection propagates:
          // abort, deadline, a host spawn or stream error, an uncertain cleanup, a refusal before spawn.
          if (error?.reason !== 'exit' && error?.reason !== 'overflow') throw error
          results.push({ path, code: null, events: null, counts: null, stdout: '', error: 'HOST_ACCEPT_CHILD' })
          return null
        }
      }
      if (runner) {
        const listDest = join(evidence, n + '.list.json')
        const listed = await child(vitest.vitestListArgv({ entry: runner.entry, abs, dest: listDest }))
        if (listed === null) continue
        const error = listed.code === 0 ? vitest.vitestListed({ dest: listDest, abs }) : 'HOST_ACCEPT_NO_RESULT'
        if (error !== null) {
          results.push({ path, code: listed.code, events: null, counts: null, stdout: listed.stdout, error })
          continue
        }
      }
      const out = await child(runner ? vitest.vitestArgv({ entry: runner.entry, abs, dest })
        : [process.execPath, '--test-reporter=' + reporterURL, '--test-reporter-destination=' + dest, runnerPath, repo, abs]
          .concat(harness === true ? ['harness'] : []))
      if (out === null) continue
      if (runner) {
        const { events, error } = vitest.vitestEvents({ dest, abs })
        results.push({ path, code: out.code, events, counts: null, stdout: out.stdout, ...(error === null ? {} : { error }) })
        continue
      }
      results.push({ path, code: out.code, events: readEvents(dest),
        counts: harness === true ? readCounts(out.fd3) : null, stdout: out.stdout })
    }
    return results
  })
}

// detail (git's own stderr, bounded) goes into the message so a person can see why discovery refused.
const refused = (code, detail = '') =>
  Object.assign(Error('Host acceptance refused' + (detail ? ': ' + detail.trim().slice(0, 500) : '')), { code })
// Git's messages, in the C locale, when it cannot read a file it needs, such as an ignore file: dir.c's
// warn_on_fopen_errors prints "warning: unable to access '<path>': <reason>" and git still exits 0. Other
// stderr (advice, a notice from the user's own config) is not a refusal, so a healthy repo is never stuck.
const READ_FAILURE = /^(?:warning|error|fatal): (?:unable to access|could not (?:open|read))\b/m
// Hardened git, local data only: no repository fsmonitor program or hooks, no transport (protocol.allow=never)
// and no lazy fetch of omitted objects, no inherited GIT_* redirection, and git itself found only on toolPath
// (no PATH entry inside the repo). A status outside `allowed`, a READ_FAILURE line on stderr, or any failure
// refuses, including a synchronous throw (an argument holding a NUL byte, or no trusted PATH entry). Git exits 0
// after warning that it cannot read an ignore file, and lists what that file would have excluded. Pathspecs are
// literal unless literal is false (only for the fixed glob in checkedRepo).
function git(repo, args, { allowed = [0], input = undefined, literal = true } = {}) {
  let r
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
    Object.assign(env, { PATH: toolPath(repo), GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C', GIT_ADVICE: '0' })
    r = spawnSync('git', ['-C', repo, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
      '-c', 'protocol.allow=never', ...(literal ? ['--literal-pathspecs'] : []), ...args],
    { shell: false, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], input, timeout: 30000,
      maxBuffer: 16 * 1048576, env, encoding: 'utf8' })
  } catch { throw refused('HOST_ACCEPT_GIT') }
  const stderr = typeof r.stderr === 'string' ? r.stderr : ''
  if (r.error || r.signal || !allowed.includes(r.status) || READ_FAILURE.test(stderr)) throw refused('HOST_ACCEPT_GIT', stderr)
  return r
}

// The repo's checked top level. A partial clone can lack the blob of a tracked .gitignore (a sparse or not yet checked
// out entry); with lazy fetch off git would then skip its rules silently and list ignored files. So refuse when a
// tracked .gitignore's blob is missing, read with lazy fetch and transport off so no configured fetch program runs. A
// partial clone whose ignore files are all present is read like any other.
function checkedRepo(repo) {
  check(typeof repo === 'string' && realpathSync(repo) === repo)
  const top = git(repo, ['rev-parse', '--show-toplevel']).stdout
  if ((top.endsWith('\n') ? top.slice(0, -1) : top) !== repo) throw refused('HOST_ACCEPT_GIT')
  // Only the tracked .gitignore entries are listed, never the whole index, so the answer stays small in any repo.
  const ignores = git(repo, ['ls-files', '-z', '--stage', '--cached', '--', ':(glob)**/.gitignore'], { literal: false }).stdout
    .split('\0').map(entry => entry.split('\t')).filter(([, path]) => path === '.gitignore' || path?.endsWith('/.gitignore'))
    .map(([meta]) => meta.split(' ')[1])
  if (ignores.length === 0) return
  const found = git(repo, ['cat-file', '--batch-check'], { input: ignores.join('\n') + '\n' }).stdout.split('\n').filter(Boolean)
  if (found.length !== ignores.length || found.some(line => !/^[0-9a-f]+ blob \d+$/.test(line))) {
    throw refused('HOST_ACCEPT_GIT', 'a tracked .gitignore is not present in this clone')
  }
}

// The given names that git tracks or sees as untracked and unignored, by exact bytes, once each in first-given order.
// Git is asked about these names only (literal pathspecs, in argument batches under 128 KiB), never for the whole
// repository, so the answer is bounded by the names asked; a directory name is not expanded to its files. Refuses as
// checkedRepo does, and HOST_ACCEPT_GIT when git refuses a name (empty, outside the repo, or holding a NUL byte).
export async function listFiles({ repo, paths }) {
  check(Array.isArray(paths) && paths.every(p => typeof p === 'string'))
  checkedRepo(repo)
  const asked = [...new Set(paths)]
  const found = new Set()
  for (let i = 0; i < asked.length;) {
    const batch = []
    for (let bytes = 0; i < asked.length && (batch.length === 0 || bytes + Buffer.byteLength(asked[i]) < 131072); i++) {
      bytes += Buffer.byteLength(asked[i]) + 1
      batch.push(asked[i])
    }
    for (const name of git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...batch]).stdout.split('\0')) found.add(name)
  }
  return asked.filter(p => found.has(p))
}

// The cited paths git tracks or sees as untracked and unignored that are servable test files, as
// [{ path, abs, kind, source }] in first-citation order, once each. Discovery is all or nothing: a git failure
// refuses HOST_ACCEPT_GIT and a read error HOST_ACCEPT_READ. Unservable paths are skipped: not listed, not a
// test file, absent, a symlink anywhere in the path, not a regular file, over 1 MiB, or no test kind.
// Async because host-accept-cite.mjs is loaded on demand: the copied trees of the runAcceptance tests omit it.
export async function candidates({ repo, paths }) {
  check(typeof repo === 'string' && Array.isArray(paths) && paths.every(p => typeof p === 'string'))
  const { isTestFile, testKind } = await import('./host-accept-cite.mjs')
  const served = []
  for (const path of await listFiles({ repo, paths })) {
    if (!isTestFile(path)) continue
    const abs = join(repo, path)
    let bytes
    try { bytes = readNoLinks(abs, 1048576) } catch (error) { throw refused('HOST_ACCEPT_READ', path + ': ' + (error?.code ?? 'read failed')) }
    const source = bytes === null ? null : bytes.toString('utf8'), kind = source === null ? null : testKind(path, source)
    if (kind === 'vitest') {
      // No trusted runner throws HOST_ACCEPT_NO_RUNNER, naming the file: the whole discovery refuses. So does a config
      // vitest would load (and run as code) that git does not list: an ignored file no person sees.
      const { vitestConfig, vitestPackage } = await import('./host-accept-vitest.mjs'), { dir, entry } = vitestPackage({ repo, path })
      const config = vitestConfig({ dir, path }), rel = config === null ? null : relative(repo, config)
      if (rel !== null && !(await listFiles({ repo, paths: [rel] })).includes(rel)) {
        throw refused('HOST_ACCEPT_NO_RUNNER', path + ': ' + rel + ' is not listed by git, and vitest would run it')
      }
      served.push({ path, abs, kind, source, vitest: { dir, entry } })
    } else if (kind !== null) served.push({ path, abs, kind, source })
    if (served.length > MAX_FILES) throw refused('HOST_ACCEPT_TOO_MANY') // stop reading at the first file over
  }
  return served
}
