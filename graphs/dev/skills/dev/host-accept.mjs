// Host acceptance: run already-validated test files on the host, one pinned child per file, sequentially,
// and return raw results. Later parts validate the file list and interpret the events.
import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launch, scratchParent, toolPath, withScratch } from './host-verify.mjs'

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
const inside = (path, root) => path === root || path.startsWith(root + '/')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
function exactEvent(e) {
  return e !== null && typeof e === 'object' && JSON.stringify(Object.keys(e).sort()) === KEYS &&
    (e.type === 'pass' || e.type === 'fail') && typeof e.file === 'string' && Number.isInteger(e.line) &&
    Number.isInteger(e.nesting) && typeof e.skip === 'boolean' && typeof e.todo === 'boolean'
}
// Null unless every line is one exact reporter event. Never throws: the children have already run.
// lstat, not exists: a symlink, dangling or not, or a directory, is never read.
function readEvents(dest) {
  try {
    if (!lstatSync(dest, { throwIfNoEntry: false })?.isFile()) return null
    const text = readFileSync(dest, 'utf8')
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
  check(Array.isArray(files) && files.length >= 1 && files.length <= 20)
  for (const [name, sha] of Object.entries(pins)) {
    const p = here(name)
    check(realpathSync(p) === p && lstatSync(p).isFile() && digest(readFileSync(p)) === sha)
  }
  check(isAbsolute(tmpdir()) && realpathSync(repo) === repo)
  // The temp-root rule of runVerification in host-verify.mjs: no run dir or scratch under a system temp root.
  const run = realpathSync(runDir), parent = scratchParent(root, repo)
  for (const temp of ['/tmp', '/private/tmp', realpathSync('/tmp'), realpathSync(tmpdir())]) {
    check(!inside(run, temp) && !inside(parent, temp))
  }
  const PATH = toolPath(repo), evidence = mkdtempSync(join(runDir, 'accept-evidence-'))
  return withScratch(parent, async scratch => {
    const results = []
    for (const [n, { path, harness }] of files.entries()) {
      // A fresh 0700 HOME and TMPDIR per file. The env never inherits the parent's variables.
      const HOME = mkdtempSync(join(scratch, 'home-')), TMPDIR = mkdtempSync(join(scratch, 'tmp-'))
      const dest = join(evidence, n + '.jsonl')
      const argv = [process.execPath, '--test-reporter=' + reporterURL, '--test-reporter-destination=' + dest,
        runnerPath, repo, join(repo, path)].concat(harness === true ? ['harness'] : [])
      const out = await launch(argv, { cwd: repo, env: { PATH, HOME, TMPDIR, npm_config_update_notifier: 'false' },
        deadline, signal, fd3: harness === true })
      results.push({ path, code: out.code, events: readEvents(dest),
        counts: harness === true ? readCounts(out.fd3) : null, stdout: out.stdout })
    }
    return results
  })
}
