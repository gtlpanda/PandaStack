// Host acceptance: run already-validated test files on the host, one pinned child per file, sequentially,
// and return raw results. Later parts validate the file list and interpret the events.
import { spawnSync } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { digest, launch, outsideTempRoots, scratchParent, toolPath, withScratch } from './host-verify.mjs'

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
// A regular file's text, or null when it is missing, a symlink, not a regular file or over max bytes. One
// descriptor serves the type check and a read that stops past max, so a file that grows or is swapped for
// another kind after an earlier check is never read whole. O_NONBLOCK: opening a FIFO never waits.
function readBounded(path, max) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    if (!fstatSync(fd).isFile()) return null
    const chunks = []
    let total = 0
    for (;;) {
      const chunk = Buffer.alloc(65536), n = readSync(fd, chunk, 0, chunk.length, null)
      if (n === 0) return Buffer.concat(chunks).toString('utf8')
      total += n
      if (total > max) return null
      chunks.push(chunk.subarray(0, n))
    }
  } catch { return null } finally { if (fd !== undefined) closeSync(fd) }
}
// Null unless every line is one exact reporter event. Never throws: the children have already run.
function readEvents(dest) {
  try {
    const text = readBounded(dest, 16 * 1048576)
    if (text === null) return null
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

export async function runAcceptance({ root, repo, runDir, files, signal, deadlineMs }) {
  const deadline = Math.min(Date.now() + 600000, deadlineMs - 1000)
  signal?.throwIfAborted()
  check(Array.isArray(files) && files.length >= 1 && files.length <= MAX_FILES)
  for (const [name, sha] of Object.entries(pins)) {
    const p = here(name)
    check(realpathSync(p) === p && lstatSync(p).isFile() && digest(readFileSync(p)) === sha)
  }
  check(isAbsolute(tmpdir()) && realpathSync(repo) === repo)
  // The temp-root rule of runVerification in host-verify.mjs: no run dir or scratch under a system temp root.
  const run = realpathSync(runDir), parent = scratchParent(root, repo)
  check(outsideTempRoots(run, parent))
  const PATH = toolPath(repo), evidence = mkdtempSync(join(runDir, 'accept-evidence-'))
  return withScratch(parent, async scratch => {
    const results = []
    for (const [n, { path, harness }] of files.entries()) {
      // A fresh 0700 HOME and TMPDIR per file. The env never inherits the parent's variables.
      const HOME = mkdtempSync(join(scratch, 'home-')), TMPDIR = mkdtempSync(join(scratch, 'tmp-'))
      const dest = join(evidence, n + '.jsonl')
      const argv = [process.execPath, '--test-reporter=' + reporterURL, '--test-reporter-destination=' + dest,
        runnerPath, repo, join(repo, path)].concat(harness === true ? ['harness'] : [])
      let out
      try {
        out = await launch(argv, { cwd: repo, env: { PATH, HOME, TMPDIR, npm_config_update_notifier: 'false' },
          deadline, signal, fd3: harness === true })
      } catch (error) {
        // Only the child's own exit code or output overflow becomes a record. Every other rejection propagates:
        // abort, deadline, a host spawn or stream error, an uncertain cleanup, a refusal before spawn.
        if (error?.reason !== 'exit' && error?.reason !== 'overflow') throw error
        results.push({ path, code: null, events: null, counts: null, stdout: '', error: 'HOST_ACCEPT_CHILD' })
        continue
      }
      results.push({ path, code: out.code, events: readEvents(dest),
        counts: harness === true ? readCounts(out.fd3) : null, stdout: out.stdout })
    }
    return results
  })
}

const refused = code => Object.assign(Error('Host acceptance refused'), { code })
// Hardened git, local data only: no repository fsmonitor program or hooks, no transport (protocol.allow=never)
// and no lazy fetch of omitted objects, no inherited GIT_* redirection, and git itself found only on toolPath
// (no PATH entry inside the repo). A status outside `allowed`, or any failure, refuses, including a synchronous
// throw (an argument holding a NUL byte, or no trusted PATH entry).
function git(repo, args, allowed = [0]) {
  let r
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
    Object.assign(env, { PATH: toolPath(repo), GIT_NO_LAZY_FETCH: '1' })
    r = spawnSync('git', ['-C', repo, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
      '-c', 'protocol.allow=never', '--literal-pathspecs', ...args],
    { shell: false, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000, maxBuffer: 16 * 1048576, env, encoding: 'utf8' })
  } catch { throw refused('HOST_ACCEPT_GIT') }
  if (r.error || r.signal || !allowed.includes(r.status)) throw refused('HOST_ACCEPT_GIT')
  return r
}

// The cited paths git tracks or sees as untracked and unignored that are servable test files, as
// [{ path, abs, kind, source }] in first-citation order, once each. Unservable paths are skipped, never thrown.
// Async because host-accept-cite.mjs is loaded on demand: the copied trees of the runAcceptance tests omit it.
export async function candidates({ repo, paths }) {
  check(typeof repo === 'string' && realpathSync(repo) === repo && Array.isArray(paths) && paths.every(p => typeof p === 'string'))
  const { isTestFile, testKind } = await import('./host-accept-cite.mjs')
  const top = git(repo, ['rev-parse', '--show-toplevel']).stdout
  if ((top.endsWith('\n') ? top.slice(0, -1) : top) !== repo) throw refused('HOST_ACCEPT_GIT')
  // A partial clone can omit a .gitignore blob; without lazy fetch git would silently skip its rules. Refuse.
  // Exit 1 means no such key is set.
  if (git(repo, ['config', '--get-regexp', String.raw`^(extensions\.partialclone|remote\..+\.promisor)$`], [0, 1]).status !== 1) {
    throw refused('HOST_ACCEPT_GIT')
  }
  const distinct = [...new Set(paths)]
  if (distinct.length === 0) return []
  const listed = new Set(git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...distinct]).stdout.split('\0'))
  const served = []
  for (const path of distinct) {
    if (!listed.has(path) || !isTestFile(path)) continue
    const abs = join(repo, path)
    try {
      if (realpathSync(abs) !== abs) continue
      const source = readBounded(abs, 1048576), kind = source === null ? null : testKind(path, source)
      if (kind !== null) served.push({ path, abs, kind, source })
    } catch { continue } // gone since git listed it: not served
    if (served.length > MAX_FILES) throw refused('HOST_ACCEPT_TOO_MANY') // stop reading at the first file over
  }
  return served
}
