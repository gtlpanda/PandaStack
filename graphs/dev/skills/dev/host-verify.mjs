import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, openSync, readdirSync, readlinkSync, lstatSync, mkdtempSync, readFileSync, readSync,
  realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { constants as osConstants, tmpdir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Reviewed executable files at b28532e. Validate before loading retention or launching Bash.
const pins = {
  'capture-owner.sh': '9ee962022bd7a90b366c4a73331413d77fb33a9a9cf1f033fb95ab554a8465a9',
  'retention.sh': '31908db3286f76719c525b244fe592d5fce14e0b912eaed4b2b293202d32c054',
  'verify.sh': '4db692a62adeef7a9a8ee795172c6b18648cd2d5e852e59d65811c25331f9bb5',
  'packages.mjs': '4a1d7fe6a7bbb9580f5efc3479ca467db04e67fab951a5faab79477382925246',
  'retention.mjs': '3f47dcaa98d8122cd7b34b9eaf3b1d1ec46645ce5746508cb28b9e407b276621',
  'scope-record.mjs': '6f0d22df495569bc769e79b6b70b8caacbfecf15dfca3c73de1920959c350d6a',
}
function requireValid(ok) {
  if (!ok) throw Error('Invalid host verification')
}
const inside = (path, root) => path === root || path.startsWith(root + '/')
export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
// True when no path is equal to or under a system temp root. Each caller throws its own message.
export function outsideTempRoots(...paths) {
  const roots = ['/tmp', '/private/tmp', realpathSync('/tmp'), realpathSync(tmpdir())]
  return paths.every(path => roots.every(root => !inside(path, root)))
}

export function checkKit(root, repo) {
  requireValid(root === resolve(import.meta.dirname, '../../../..') && realpathSync(repo) === repo &&
    !inside(root, repo) && !inside(repo, root))
  for (const [file, sha] of Object.entries(pins)) {
    const path = join(root, 'core/skills/verify', file)
    let bytes = null
    try { bytes = readNoLinks(path, 1048576) } catch { /* unreadable: refused below */ }
    requireValid(bytes !== null && digest(bytes) === sha)
  }
  return digest(JSON.stringify(pins))
}

// macOS 11+ <sys/fcntl.h> O_NOFOLLOW_ANY: open fails with ELOOP on a symlink in any path component. Node does
// not export it, and it cannot be combined with O_NOFOLLOW (EINVAL).
const NOFOLLOW_ANY = 0x20000000
const { errno } = osConstants
// A regular file's bytes, read through the one handle that passed every check, so nothing a concurrent
// checkout swaps in after a check is read. Null when the file is absent, a symlink sits anywhere in the path,
// it is not a regular file, or it is over max bytes. Throws on any other error, which callers treat as void.
// macOS refuses a link in any component at open; Linux opens with O_NOFOLLOW, then the kernel's own path for
// the descriptor must be the path asked for. O_NONBLOCK: opening a FIFO never waits.
export function readNoLinks(path, max) {
  const linux = process.platform === 'linux'
  if (!linux && process.platform !== 'darwin') throw Error('Unsupported platform for host reads')
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (linux ? constants.O_NOFOLLOW : NOFOLLOW_ANY))
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null
    // A socket cannot be opened: EOPNOTSUPP on macOS (Node names it only by number), ENXIO on Linux. It is not a
    // regular file, so it is skipped like one.
    if ([errno.EOPNOTSUPP, errno.ENXIO].includes(-error.errno)) return null
    throw error
  }
  try {
    if (linux && readlinkSync('/proc/self/fd/' + fd) !== path) return null
    if (!fstatSync(fd).isFile()) return null
    const chunks = []
    let total = 0
    for (;;) {
      const chunk = Buffer.alloc(65536), n = readSync(fd, chunk, 0, chunk.length, null)
      if (n === 0) return Buffer.concat(chunks)
      total += n
      if (total > max) return null
      chunks.push(chunk.subarray(0, n))
    }
  } finally { closeSync(fd) }
}

// Run argv[0] with argv.slice(1). fd3 opts into a fourth pipe whose bytes return as UTF-8.
export async function launch(argv, options) {
  const { env, deadline, signal } = options
  if (!env.PANDASTACK_VERIFY_LOCK) return launchChild(argv, options)
  // Own the lease here so the scheduler itself is our direct, reapable child.
  const { withVerificationLease } = await import('../../../../core/skills/verify/packages.mjs')
  const { PANDASTACK_VERIFY_LOCK: path, ...childEnv } = env
  const timeout = AbortSignal.timeout(Math.max(0, deadline - Date.now()))
  requireValid(!options.fd3)
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout
  return withVerificationLease(path, abort, scheduler =>
    launchChild(argv, { ...options, env: childEnv, scheduler }))
}

function launchChild(argv, { cwd, env, deadline, signal, fd3 = false, scheduler }) {
  return new Promise((accept, reject) => {
    signal?.throwIfAborted()
    const ms = deadline - Date.now()
    requireValid(ms > 0)
    const stdio = fd3 ? ['ignore','pipe','pipe','pipe'] : ['ignore','pipe','pipe']
    const start = scheduler?.start ?? spawn
    const child = start(argv[0], argv.slice(1), { cwd, env, shell: false, stdio })
    // EMFILE/ENFILE return before Node builds the pipes, then emit error on the next tick.
    if (!child.stdout || !child.stderr || (fd3 && !child.stdio?.[3])) {
      child.once('error', reject)
      return
    }
    const streams = fd3 ? [child.stdout, child.stderr, child.stdio[3]] : [child.stdout, child.stderr]
    // stderr is counted but never kept.
    const kept = new Map([[child.stdout, []]])
    if (fd3) kept.set(child.stdio[3], [])
    // Everything that happened to this child; outcome() picks one reason from the set.
    const seen = new Set()
    // stopping: launch has begun to stop the child. killed: its SIGKILL was delivered, so a close by SIGKILL is
    // launch's own; a kill that failed (the child had already died) leaves an outside SIGKILL a 'signal'.
    let stopping = false, killed = false, cleanup
    function stop(reason) {
      seen.add(reason)
      if (stopping) return
      stopping = true
      clearTimeout(timer)
      killed = (scheduler ? scheduler.stop() : child.kill('SIGKILL')) === true
      cleanup = setTimeout(() => {
        for (const stream of streams) stream.destroy()
        child.unref()
        reject(Object.assign(Error('Verifier cleanup uncertain'), { uncertain: true }))
      }, scheduler ? 5000 : 500)
    }
    const timer = setTimeout(() => stop('deadline'), ms), onAbort = () => stop('abort')
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', () => stop('spawn'))
    for (const stream of streams) {
      let bytes = 0
      stream.on('error', () => stop('stream'))
      stream.on('data', chunk => {
        bytes += chunk.length
        if (bytes > 1048576) stop('overflow')
        else kept.get(stream)?.push(chunk)
      })
    }
    child.once('close', (code, by) => {
      clearTimeout(timer)
      clearTimeout(cleanup)
      signal?.removeEventListener('abort', onAbort)
      // An abort or the deadline can land while a stopped child is still closing: they count as well.
      if (signal?.aborted) seen.add('abort')
      if (Date.now() >= deadline) seen.add('deadline')
      if (by && !(killed && by === 'SIGKILL')) seen.add('signal') // launch's own kill is SIGKILL
      if (code !== 0 && code !== 1) seen.add('exit')
      const reason = outcome(seen)
      if (reason) reject(Object.assign(Error('Verifier failed'), { reason }))
      else {
        const stdout = Buffer.concat(kept.get(child.stdout)).toString()
        accept(fd3 ? { code, stdout, fd3: Buffer.concat(kept.get(child.stdio[3])).toString('utf8') } : { code, stdout })
      }
    })
  })
}
// The one failure reason of a launch, by fixed precedence, or null for a clean exit 0 or 1 and nothing else.
// Callers decide per reason (host-accept records only exit and overflow per file); every other reason fails
// the whole call. One function, so every child, the last included, is judged the same way.
const PRECEDENCE = ['abort', 'deadline', 'signal', 'spawn', 'stream', 'overflow', 'exit']
const outcome = seen => PRECEDENCE.find(reason => seen.has(reason)) ?? null

// Only the fixed command vocabulary can reach a prompt. Never forward log lines.
const commands = {
  'repo:test': 'scripts/test.sh', 'repo:validate': 'scripts/validate.sh',
  'go:fmt': 'gofmt -l . (fails if any file is listed)', 'go:vet': 'go vet ./...', 'go:test': 'go test ./...',
  'tf:fmt': 'terraform fmt -check -recursive', 'tf:validate': 'terraform validate', 'tf:tflint': 'tflint --recursive',
  'node:tsc': 'node_modules/.bin/tsc --noEmit -p tsconfig.json', 'py:ruff': 'ruff check .',
}
function command(label, shown, packages) {
  if (Object.hasOwn(commands, label) && commands[label] === shown) return shown
  if (label === 'repo:test' && shown.startsWith('verify subproject ')) {
    const name = shown.slice('verify subproject '.length)
    requireValid(!name.includes('..') && !/[/\0]/.test(name) && packages.delete(name))
    return 'verify subproject'
  }
  if (/^(npm|pnpm|yarn|bun) run (lint|typecheck|test)( -- --no-file-parallelism)?$/.test(shown) &&
      label === 'node:' + shown.split(' ')[2]) return shown
  if (/^(python3? -m|uv run) (pytest -q|mypy \.)$/.test(shown) && label === 'py:' + shown.split(' ')[2]) return shown
  throw Error('Unrecognized summary')
}

// Keep every distinct log line, including file:line:column and tool-specific detail.
export function failureKey(text, repo, roots = {}) {
  // The run can sit inside the checkout. Replace its most specific paths
  // before stripping the repo prefix, including canonical paths tools emit.
  const paths = new Map()
  for (const [name, path] of Object.entries(roots)) {
    paths.set(path, '<' + name + '>')
    paths.set(realpathSync(path), '<' + name + '>')
  }
  for (const path of [...paths.keys()].sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(path, paths.get(path))
  }
  const lines = new Set()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
      .replace(/^VERIFY_EVIDENCE: .*\/manifest\.json$/, 'VERIFY_EVIDENCE: <evidence>/manifest.json')
      .replace(/<evidence>(?:\/run[.-][\w-]+)+/g, '<evidence>')
      .replace(/<tmp>\/[^\s:),]+/g, '<tmp>')
      .replaceAll(repo + '/', '')
      .replaceAll(repo, '<repo>') // pnpm prints the checkout itself in its banner
      .replace(/(?<![\w./-])(?:\/private)?\/(?:tmp|var\/tmp|var\/folders)\/[^\s:),]+/g, '<tmp>')
      .replace(/\b(?:\d{4}-\d\d-\d\d[T ])?\d\d?:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?\b/g, '<time>')
      // Node spec and TAP report totals and individual timings without a unit suffix.
      .replace(/^((?:ℹ |# )?duration_ms:?\s+)\d+(?:\.\d+)?$/, '$1#')
      .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|seconds?|minutes?|min|m|µs|ns)\b/gi, '#')
    if (line) lines.add(line)
  }
  return digest([...lines].sort().join('\n')).slice(0, 16)
}

// Only these two fail_step rows have ordinary exits. Missing tools (127)
// remain infrastructure failures. Neither kind has a captured command.
const failRows = new Set(['  [1] package.json is not valid JSON', '  [1] subproject discovery failed'])
const noTest = '  no test step ran (lint/format only). Add a test script, or set VERIFY_ALLOW_NO_TESTS=1 to accept lint-only.'

const projectExit = exit => exit >= 0 && exit <= 255 && exit !== 126 && exit !== 127

function decode({ stdout, code }, repo, roots, verifyManifest, packageDirs) {
  const { evidence } = roots
  const lines = stdout.trimEnd().split('\n')
  const markers = lines.filter(line => line.startsWith('VERIFY_EVIDENCE: '))
  requireValid(markers.length && new Set(markers).size === markers.length)
  const manifest = markers.at(-1).slice('VERIFY_EVIDENCE: '.length)
  requireValid(manifest.startsWith(evidence + '/') && /^run[.-][\w-]+\/manifest\.json$/.test(manifest.slice(evidence.length + 1)))
  const ref = verifyManifest(evidence, manifest)
  requireValid(ref.complete)
  const { steps, children = [] } = JSON.parse(readFileSync(manifest))
  const nested = new Set(children.map(child => 'VERIFY_EVIDENCE: ' + join(dirname(manifest), child.path)))
  requireValid(markers.slice(0, -1).every(marker => nested.has(marker)))
  const rows = lines.slice(lines.indexOf(markers.at(-1)) + 1)
  requireValid(rows.shift() === '')
  const verdict = code === 0 ? 'PASS' : 'FAIL'
  requireValid(rows.pop() === 'VERIFY: ' + verdict)
  if (rows.at(-1) === '  capture: direct (no /proc on this platform: steps ran without process-group ownership)') rows.pop()
  const tested = steps.some(s => /(:test|:pytest|^repo:validate|^tf:validate)$/.test(s.label))
  if (!tested) requireValid(code === 1 && rows.pop() === noTest)
  requireValid(rows.length > 0)
  const packages = new Set(children.length ? packageDirs(repo, { runnableOnly: true }) : [])
  requireValid(packages.size === children.length)
  const failures = [], seen = new Set()
  let index = 0
  const block = rows.map(row => {
    if (code === 1 && failRows.has(row)) {
      requireValid(!seen.has(row))
      seen.add(row)
      const step = row.slice('  [1] '.length)
      failures.push({ step, exit: 1, error_key: digest(step).slice(0, 16), excerpt: step })
      return row
    }
    requireValid(index < steps.length)
    const { label, exitCode: exit, log } = steps[index++]
    const prefix = '  [' + exit + '] '
    requireValid(projectExit(exit) && row.startsWith(prefix))
    const step = command(label, row.slice(prefix.length), packages)
    if (exit) {
      const text = readFileSync(join(dirname(manifest), log.path), 'utf8')
      if (step === 'verify subproject') {
        // fail_step (e.g. missing pnpm) writes only a summary row. Ignore project output
        // before the verifier’s final linked evidence marker.
        const lines = text.trimEnd().split('\n')
        const marker = lines.findLastIndex(line => nested.has(line))
        requireValid(marker >= 0 && lines.at(-1) === 'VERIFY: FAIL')
        requireValid(!lines.slice(marker + 1).some(line => /^  \[12[67]\] /.test(line)))
      }
      const key = failureKey(text, repo, roots)
      failures.push({ step, exit, error_key: key, excerpt: step + ' exited ' + exit + ' (diagnostic ' + key + ')' })
    }
    return prefix + step
  })
  requireValid(index === steps.length && packages.size === 0)
  if (!tested) {
    block.push(noTest)
    if (!failures.length) failures.push({ step: 'no test step ran', exit: 1, error_key: 'no-test', excerpt: noTest.trim() })
  }
  requireValid(Boolean(failures.length) === Boolean(code))
  for (const child of children) {
    const doc = JSON.parse(readFileSync(join(dirname(manifest), child.path)))
    requireValid(doc.steps.length && doc.steps.every(s => code ? projectExit(s.exitCode) : s.exitCode === 0))
  }
  return { ref, result: { verdict, verify_block: [...block, 'VERIFY: ' + verdict].join('\n'), failures } }
}

export function toolPath(repo) {
  const dirs = []
  for (const entry of process.env.PATH.split(':')) {
    if (!isAbsolute(entry) || inside(resolve(entry), repo)) continue
    try {
      const path = realpathSync(entry)
      if (!inside(path, repo) && !path.includes(':') && statSync(path).isDirectory()) dirs.push(path)
    } catch { /* Unresolvable entries cannot supply trusted tools. */ }
  }
  requireValid(dirs.length)
  return dirs.join(':')
}

// Go's module cache can leave read-only directories behind. Never follow
// links or change permissions on files shared with another tree.
function makeWritable(path) {
  const st = lstatSync(path)
  if (st.isDirectory()) {
    chmodSync(path, (st.mode & 0o777) | 0o700)
    for (const name of readdirSync(path)) makeWritable(join(path, name))
  } else if (st.isFile() && st.nlink === 1 && !(st.mode & 0o200)) {
    chmodSync(path, (st.mode & 0o777) | 0o200)
  }
}

// Resolve the OS account independently of the caller's HOME and the project.
export function scratchParent(root, repo) {
  const home = realpathSync(userInfo().homedir)
  for (let dir = home; ; dir = dirname(dir)) {
    if (basename(dir) === '.git' || lstatSync(join(dir, '.git'), { throwIfNoEntry: false })) {
      throw Object.assign(Error('Verifier scratch refused: account home has Git ancestry'),
        { code: 'HOST_ACCOUNT_HOME_HAS_GIT_ANCESTRY' })
    }
    if (dirname(dir) === dir) break
  }
  const st = statSync(home)
  requireValid(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o022) &&
    home !== '/' && !inside(home, root) && !inside(home, repo))
  return home
}

export async function withScratch(parent, action) {
  const scratch = mkdtempSync(join(parent, '.pandastack-dev-scratch-'))
  try {
    return await action(scratch)
  } finally {
    // Cleanup must never replace a verdict or a dispatch-uncertain error.
    try { makeWritable(scratch) } catch { /* still attempt removal */ }
    try { rmSync(scratch, { recursive: true, force: true }) } catch {
      try {
        writeFileSync(scratch + '.warning', JSON.stringify({ leftover: scratch }), { flag: 'wx', mode: 0o600 })
      } catch { /* the scratch parent may itself be unwritable */ }
    }
  }
}

export async function runVerification({ root, repo, runDir, callId, signal, deadlineMs }) {
  const deadline = Math.min(Date.now() + 1200000, deadlineMs - 1000)
  signal?.throwIfAborted()
  const kit = checkKit(root, repo)
  const dir = join(root, 'core/skills/verify')
  const { verifyManifest } = await import(pathToFileURL(join(dir, 'retention.mjs')).href)
  const { packageDirs } = await import(pathToFileURL(join(dir, 'packages.mjs')).href)
  requireValid(isAbsolute(tmpdir()))
  // A HOME under a system temp root would give guard checks the wrong
  // writable-path policy. HOME and TMPDIR must also be siblings.
  const run = realpathSync(runDir)
  const parent = scratchParent(root, repo)
  requireValid(outsideTempRoots(run, parent))
  const PATH = toolPath(repo)
  const evidence = mkdtempSync(join(runDir, 'dev-evidence-'))
  return withScratch(parent, async scratch => {
    const env = { PATH, HOME: mkdtempSync(join(scratch, 'home-')), TMPDIR: mkdtempSync(join(scratch, 'tmp-')),
      // A fresh HOME can make npm append an intermittent upgrade banner to the same failure.
      npm_config_update_notifier: 'false', VERIFY_EVIDENCE_DIR: evidence }
    const { PANDASTACK_VERIFY_LOCK: lock, PANDASTACK_TEST_JOBS: jobs } = process.env
    if (lock) env.PANDASTACK_VERIFY_LOCK = lock
    if (/^[1-9][0-9]*$/.test(jobs) && Number.isSafeInteger(Number(jobs))) env.PANDASTACK_TEST_JOBS = jobs
    const output = await launch(['/bin/bash', join(dir, 'verify.sh'), repo], { cwd: repo, env, deadline, signal })
    const roots = { evidence, scratch, home: env.HOME, tmp: env.TMPDIR, run: runDir }
    const { ref, result } = decode(output, repo, roots, verifyManifest, packageDirs)
    requireValid(Date.now() < deadline && !signal?.aborted)
    writeFileSync(join(runDir, 'verify-' + callId + '.json'), JSON.stringify({ kit, evidence, ref, result }),
      { flag: 'wx', mode: 0o600 })
    return result
  })
}
