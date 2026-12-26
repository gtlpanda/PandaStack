import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const source = 'reviewer-attested'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/
export class ReviewError extends Error {}
const fail = code => { throw new ReviewError(code) }
const nonnegativeInteger = n => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0)
const enumeration = values => value => values.includes(value) ? value : undefined
const id = value => typeof value === 'string' && uuid.test(value) ? value : undefined
function count(value, stored) {
  if (!stored && (typeof value !== 'string' || !/^[0-9]+(?![\s\S])/.test(value))) return
  const n = stored ? value : Number(value)
  if (nonnegativeInteger(n)) return n
}
const attemptFields = [id, id, id]
const commands = {
  register: [...attemptFields, enumeration(['dev', 'bughunt', 'autobuild', 'build-app', 'session']),
    enumeration(['claude', 'codex'])],
  start: attemptFields,
  stop: attemptFields,
  correct: [...attemptFields, enumeration(['behavior', 'tests', 'scope', 'docs', 'other'])],
  close: [...attemptFields, count],
}
function intentOf(input, stored = false) {
  if (!Array.isArray(input) || typeof input[0] !== 'string' || !Object.hasOwn(commands, input[0])) return
  const [verb, ...fields] = input, rules = commands[verb]
  if (rules.length !== fields.length) return
  const values = rules.map((rule, i) => rule(fields[i], stored))
  if (values.every(value => value !== undefined)) return [verb, ...values]
}

const stat = path => lstatSync(path, { throwIfNoEntry: false })
const mode = info => info.mode & 0o7777
const uid = () => process.getuid()
function checkDirectories(path) {
  let prefix = '/'
  const parts = ['', ...path.split('/').filter(Boolean)]
  for (const [index, part] of parts.entries()) {
    // Preserve written components, including those preceding a ".." segment.
    if (part) prefix += (prefix.endsWith('/') ? '' : '/') + part
    const info = stat(prefix)
    if (!info?.isDirectory() || (info.uid !== 0 && info.uid !== uid()) ||
        ((info.mode & 0o022) && (!(info.mode & 0o1000) || index === parts.length - 1))) fail('UNSAFE_STORAGE')
  }
}
// Choose the first absolute PATH entry whose literal /git resolves to a regular executable
// outside the checkout. Skip relative and empty entries. Launch the literal path so dispatchers
// and launchers get the same argv[0] a shell gives them. The check covers checkout-controlled
// Git files. Someone who can replace an outside PATH entry between check and launch already
// controls the user's PATH and is outside this threat model.
function trustedGit(path, root) {
  const within = file => file === root || file.startsWith(root === '/' ? root : root + '/')
  for (const entry of path.split(delimiter)) {
    if (!isAbsolute(entry)) continue
    const literal = entry + '/git'
    try {
      // The literal entry, resolved by the filesystem: a '..' after a symlink is followed in order.
      const file = realpathSync.native(literal)
      accessSync(file, constants.X_OK)
      if (statSync(file).isFile() && !within(file)) return literal
    } catch { continue }
  }
  fail('GIT_UNAVAILABLE')
}
function journalPath() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  let git
  const gitPath = arg => {
    // Chosen on first use, after the checks that need no Git have had their say.
    git ??= trustedGit(env.PATH ?? '/usr/bin:/bin', root)
    const result = spawnSync(git, ['rev-parse', arg], {
      env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000, maxBuffer: 8192, killSignal: 'SIGKILL',
    })
    if (result.status !== 0 || !result.stdout?.endsWith('\n')) fail('GIT_UNAVAILABLE')
    const path = result.stdout.slice(0, -1)
    if (!isAbsolute(path) || path.includes('\0')) fail('GIT_UNAVAILABLE')
    return path
  }
  // Inspect the marker before Git can follow it or skip a dangling link.
  let root = process.cwd()
  while (!stat(join(root, '.git')) && dirname(root) !== root) root = dirname(root)
  const marker = join(root, '.git'), info = stat(marker)
  if (!info) fail('GIT_UNAVAILABLE')
  checkDirectories(root)
  if (info.uid !== uid() || (!info.isFile() && !info.isDirectory())) fail('UNSAFE_STORAGE')
  if (info.isFile()) {
    // Git can canonicalize a gitfile target and hide symlinks in the written path.
    const pointer = readFileSync(marker, 'utf8')
    const target = pointer.startsWith('gitdir: ') ? pointer.slice(8).replace(/[\r\n]+(?![\s\S])/, '') : ''
    if (!target || target.includes('\0')) fail('GIT_UNAVAILABLE')
    checkDirectories(isAbsolute(target) ? target : root + '/' + target)
  }
  if (gitPath('--show-toplevel') !== root) fail('GIT_UNAVAILABLE')
  const metadata = gitPath('--absolute-git-dir')
  checkDirectories(metadata)
  if (stat(metadata).uid !== uid()) fail('UNSAFE_STORAGE')
  return join(metadata, 'pandastack-review')
}
function hasJournal(dir) {
  const info = stat(dir)
  if (!info) return false
  if (!info.isDirectory() || info.uid !== uid() || (mode(info) & ~0o2000) !== 0o700) fail('UNSAFE_STORAGE')
  return true
}
const privateFile = info => info?.isFile() && info.uid === uid() && mode(info) === 0o600
function readEvent(path, sequence) {
  const info = stat(path)
  if (!info) fail('CORRUPT_STORE')
  if (!privateFile(info)) fail('UNSAFE_STORAGE')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let bytes
  try {
    if (!privateFile(fstatSync(fd))) fail('UNSAFE_STORAGE')
    bytes = readFileSync(fd, 'utf8')
  } finally { closeSync(fd) }
  let event
  try { event = JSON.parse(bytes) } catch { fail('CORRUPT_STORE') }
  if (!event || Object.keys(event).length !== 5 || event.schemaVersion !== 1 ||
      event.sequence !== sequence || !nonnegativeInteger(event.atMs) || event.source !== source ||
      !intentOf(event.intent, true)) fail('CORRUPT_STORE')
  return event
}

function apply(state, { intent: [verb, , taskId, attemptId, value, eventBackend], atMs }) {
  let task = state.tasks.get(taskId)
  if (verb === 'register') {
    if (!task) {
      task = { workflow: value, attempts: new Map() }
      state.tasks.set(taskId, task)
    }
    if (task.workflow !== value || task.attempts.has(attemptId)) fail('INVALID_STATE')
    task.attempts.set(attemptId, {
      backend: eventBackend, corrections: 0, closed: false, activeMs: null,
    })
    return
  }
  const attempt = task?.attempts.get(attemptId)
  if (!attempt) fail('NOT_FOUND')
  if (attempt.closed) fail('INVALID_STATE')
  switch (verb) {
    case 'start':
      if (state.timer || atMs < state.lastStop) fail('INVALID_STATE')
      state.timer = { attempt, atMs }
      break
    case 'stop':
      if (state.timer?.attempt !== attempt || atMs < state.timer.atMs) fail('INVALID_STATE')
      attempt.activeMs = (attempt.activeMs ?? 0) + (atMs - state.timer.atMs)
      state.lastStop = atMs
      state.timer = null
      break
    case 'correct':
      attempt.corrections++
      break
    case 'close':
      if (value !== attempt.corrections || state.timer?.attempt === attempt) fail('INVALID_STATE')
      attempt.closed = true
      break
  }
}

export function readReviewJournal() {
  const state = readStore(journalPath())
  const tasks = Array.from(state.tasks, ([taskId, task]) => {
    const attempts = Array.from(task.attempts, ([attemptId, attempt]) => {
      const missing = []
      if (state.timer?.attempt === attempt) missing.push('stop')
      else if (attempt.activeMs === null) missing.push('timer')
      if (!attempt.closed) missing.push('close')
      return { attemptId, backend: attempt.backend, observedCorrections: attempt.corrections,
        observedActiveReviewMs: attempt.activeMs, missing }
    })
    return { taskId, workflow: task.workflow, attempts }
  })
  return { journalPresent: state.exists, tasks }
}

function readStore(dir) {
  const state = { tasks: new Map(), actions: new Map(), timer: null, lastStop: 0, exists: hasJournal(dir) }
  if (!state.exists) return state
  let lastSequence = 0
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.tmp-') && uuid.test(name.slice(5))) {
      const info = stat(join(dir, name))
      // A concurrent publisher can remove its private temporary after enumeration.
      if (info && !privateFile(info)) fail('UNSAFE_STORAGE')
    } else {
      const sequence = Number(name.slice(0, -5))
      if (!nonnegativeInteger(sequence) || sequence === 0 || name !== sequence + '.json') fail('CORRUPT_STORE')
      lastSequence = Math.max(lastSequence, sequence)
    }
  }
  // Validate every sequence through the highest commit seen during enumeration.
  for (let sequence = 1; sequence <= lastSequence; sequence++) {
    const event = readEvent(join(dir, sequence + '.json'), sequence), action = event.intent[1]
    if (state.actions.has(action)) fail('CORRUPT_STORE')
    try { apply(state, event) } catch { fail('CORRUPT_STORE') }
    state.actions.set(action, event)
  }
  return state
}

function publish(dir, event) {
  const temp = join(dir, '.tmp-' + randomUUID())
  let fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    writeFileSync(fd, JSON.stringify(event) + '\n')
    fsyncSync(fd)
    const closing = fd
    fd = undefined
    closeSync(closing)
    try {
      linkSync(temp, join(dir, event.sequence + '.json'))
    } catch (error) {
      if (error.code === 'EEXIST') return false
      throw error
    }
    return true
  } finally {
    try { if (fd !== undefined) closeSync(fd) }
    finally { unlinkSync(temp) }
  }
}

const usage = [
  'Usage: node scripts/review-burden.mjs COMMAND [OPERANDS]',
  '  register ACTION TASK ATTEMPT WORKFLOW BACKEND',
  '  start ACTION TASK ATTEMPT',
  '  stop ACTION TASK ATTEMPT',
  '  correct ACTION TASK ATTEMPT REASON',
  '  close ACTION TASK ATTEMPT COUNT',
  '  --help',
].join('\n')
function main(args) {
  if (args.length === 1 && args[0] === '--help') return usage
  const intent = intentOf(args)
  if (!intent) fail('INVALID_INPUT')
  const dir = journalPath()
  process.umask(0o077)
  for (;;) {
    const state = readStore(dir)
    const prior = state.actions.get(intent[1])
    if (prior) {
      if (!isDeepStrictEqual(intent, prior.intent)) fail('CONFLICT')
      return JSON.stringify({ status: 'replayed', sequence: prior.sequence, atMs: prior.atMs })
    }
    const atMs = Date.now(), sequence = state.actions.size + 1
    if (!nonnegativeInteger(atMs)) fail('IO_ERROR')
    const event = { schemaVersion: 1, sequence, atMs, source, intent }
    apply(state, event)
    if (!state.exists) {
      try { mkdirSync(dir, 0o700) } catch (error) { if (error.code !== 'EEXIST') throw error }
      if (!hasJournal(dir)) fail('UNSAFE_STORAGE')
    }
    if (publish(dir, event)) return JSON.stringify({ status: 'created', sequence, atMs })
  }
}

export function runReviewCli(main) {
  const report = code => {
    process.stderr.write(code + '\n')
    process.exitCode = code === 'INVALID_INPUT' ? 2 : 1
  }
  // A failed stdout write arrives as a stream event after write() has returned.
  process.stdout.once('error', () => report('IO_ERROR'))
  try { process.stdout.write(main(process.argv.slice(2)) + '\n') }
  catch (error) { report(error instanceof ReviewError ? error.message : 'IO_ERROR') }
}

// The writer runs whenever this file is loaded, as it did before the report existed, unless the
// loader has said it wants the library only. Nothing here guesses how the process was launched.
export const LIBRARY_ONLY = Symbol.for('pandastack.review-burden.library-only')
if (!globalThis[LIBRARY_ONLY]) runReviewCli(main)
