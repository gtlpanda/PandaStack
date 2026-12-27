import { spawnSync } from 'node:child_process'
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, renameSync, rmdirSync,
  writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { setImmediate as yieldImmediate } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { gitEnv } from '../graphs/hunt/skills/bughunt/git-env.mjs'
import { SAFE_GIT } from '../graphs/autobuild/tool/lib/proc.mjs'
import { CONFIG_FILE, DEFAULTS } from '../graphs/autobuild/tool/lib/config.mjs'
import { runSupervised } from '../core/skills/native-runtime/supervise.mjs'
import { checkCloneClaim, CloneClaimError, withCloneClaim } from './agent-start-claim.mjs'
import { absolutePaths } from './agent-start-paths.mjs'
import { approvalCheck, fold, followLinks, freezePatterns } from './agent-start-policy.mjs'

const usage = 'Usage: pandastack agent start --prepare --repo PATH --clone NEW_PATH --brief JSON_FILE --worker TAG --model MODEL [--sandbox sandboxed|unsandboxed] [--hcom-name NAME]'
const sandboxModes = new Map([['sandboxed', 'workspace-write'], ['unsandboxed', 'danger-full-access']])
const token = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/
const name = /^[a-z0-9][a-z0-9-]{0,39}$/
const maxBrief = 64 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })

class PreparationError extends Error {}
function fail(message) { throw new PreparationError(message) }
class PreparationInterrupted extends Error {
  constructor(status) {
    super('worker prepare interrupted')
    this.status = status
  }
}
function checkChildInterrupt(result) {
  if (result.error) return
  if (result.signal === 'SIGINT') throw new PreparationInterrupted(130)
  if (result.signal === 'SIGTERM') throw new PreparationInterrupted(143)
}

function parseArgs(args) {
  if (args[0] !== 'start') fail(usage)
  const allowed = new Set(['--repo', '--clone', '--brief', '--worker', '--model', '--sandbox', '--hcom-name'])
  const options = new Map()
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]
    if (options.has(flag)) fail(usage)
    if (flag === '--prepare') options.set(flag, true)
    else {
      const value = args[++i]
      if (!allowed.has(flag) || !value || value.startsWith('--') || /[\x00-\x1f\x7f]/.test(value)) fail(usage)
      options.set(flag, value)
    }
  }
  const repo = options.get('--repo'), clone = options.get('--clone'), brief = options.get('--brief')
  const worker = options.get('--worker'), model = options.get('--model')
  const mode = options.get('--sandbox') ?? 'sandboxed'
  const identity = options.get('--hcom-name') ?? process.env.HCOM_INSTANCE_NAME
  if (!options.has('--prepare') || !repo || !clone || !brief || !name.test(worker ?? '') ||
      !token.test(model ?? '') || !name.test(identity ?? '') || !sandboxModes.has(mode)) fail(usage)
  return { repo, clone, brief, worker, model, mode, identity }
}

function runGit(cwd, args, failure, options = {}) {
  const result = spawnSync('git', [...SAFE_GIT, '--no-replace-objects', ...args], {
    cwd, env: gitEnv(), encoding: 'utf8', timeout: 180000, maxBuffer: 256 * 1024 ** 2, ...options,
  })
  checkChildInterrupt(result)
  if (result.error?.code === 'ENOBUFS') fail(failure + ': Git output exceeded the buffer limit')
  if (result.error || result.status !== 0) fail(failure)
  return result.stdout.replace(/\n$/, '')
}

function inside(parent, path) {
  const difference = relative(parent, path)
  return difference === '' || (!isAbsolute(difference) && difference !== '..' && !difference.startsWith('..' + sep))
}

function cloneDestination(requested) {
  const fromCwd = isAbsolute(requested) ? requested : process.cwd() + sep + requested
  if (fromCwd.split(sep).includes('..') || /[\x00-\x1f\x7f]/.test(fromCwd)) fail('invalid clone path')
  const canonical = join(realpathSync(dirname(fromCwd)), basename(fromCwd))
  if ([fromCwd, canonical].some(path => ['/tmp', '/private/tmp'].some(temp => inside(temp, path)))) {
    fail('clone must be outside /tmp and /private/tmp')
  }
  return canonical
}

function readBrief(file) {
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const before = fstatSync(fd)
    if (!before.isFile() || before.size > maxBrief) fail('brief must be a regular JSON file of at most 64 KiB')
    const bytes = Buffer.alloc(before.size + 1)
    let used = 0, n
    while (used < bytes.length && (n = readSync(fd, bytes, used, bytes.length - used, null))) used += n
    const after = fstatSync(fd)
    if (used !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      fail('brief changed while being prepared')
    }
    return JSON.parse(decoder.decode(bytes.subarray(0, used)))
  } catch (error) {
    if (error instanceof PreparationError) throw error
    fail('cannot read the JSON brief')
  } finally { if (fd !== undefined) closeSync(fd) }
}

function repoPath(path) {
  if (typeof path !== 'string' || !path || /[\x00-\x1f\x7f\\]/.test(path) || posix.isAbsolute(path)) return null
  const normalized = posix.normalize(path).replace(/\/$/, '')
  return normalized !== '.' && normalized !== '..' && !normalized.startsWith('../') ? normalized : null
}

function readPolicy(source, head) {
  const text = runGit(source, ['show', head + ':' + CONFIG_FILE], 'cannot read committed autobuild.json')
  try {
    const raw = JSON.parse(text)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error()
    const { featuresFile = DEFAULTS.featuresFile, stateDir = DEFAULTS.stateDir, frozen = DEFAULTS.frozen,
      writable = DEFAULTS.writable } = raw
    const paths = list => Array.isArray(list) && list.every(entry => repoPath(entry) === entry)
    if (!Array.isArray(frozen) || frozen.some(entry => typeof entry !== 'string') ||
        !paths(writable) || !paths([featuresFile, stateDir])) throw Error()
    const entries = frozen.map(entry => entry.replace(/\/+$/, ''))
    if (!paths(entries)) throw Error()
    return { featuresFile, writable: writable.map(fold),
      frozen: freezePatterns([CONFIG_FILE, featuresFile, stateDir, 'AGENTS.md', '.codex', ...entries]) }
  } catch { fail('cannot read the frozen paths in committed autobuild.json') }
}

// Every path in the commit, folded, and its links as folded path -> target (null when two fold to one).
function readTree(source, head) {
  const tracked = new Set(), found = []
  for (const row of runGit(source, ['ls-tree', '-rzt', '--full-tree', head], 'cannot list the selected source tree').split('\0')) {
    const [, mode, id, path] = /^(\d+) \w+ ([0-9a-f]+)\t([^]+)$/.exec(row) ?? []
    if (!path) continue
    tracked.add(fold(path))
    if (mode === '120000') found.push({ id, path: fold(path) })
  }
  const links = new Map()
  if (!found.length) return { tracked, links }
  // latin1 keeps one character per byte, which is what the sizes in the reply count.
  const reply = runGit(source, ['cat-file', '--batch'], 'cannot read the links in the selected source tree',
    { input: found.map(({ id }) => id + '\n').join(''), encoding: 'latin1' })
  let at = 0
  for (const { id, path } of found) {
    const header = reply.slice(at, reply.indexOf('\n', at)), size = Number(header.split(' ')[2])
    if (header !== id + ' blob ' + size) fail('cannot read the links in the selected source tree')
    at += header.length + 1
    links.set(path, links.has(path) ? null : Buffer.from(reply.slice(at, at + size), 'latin1').toString('utf8'))
    at += size + 1
  }
  return { tracked, links }
}

// The repository paths a task names, as they are spelled there.
function taskPaths(text, checkouts, tracked) {
  const { locate, scan } = absolutePaths(checkouts)
  // The checkouts' own paths may hold spaces or quotes, so they are taken out before the text is split, but not from
  // the middle of a longer path.
  const task = Object.values(checkouts).sort((a, b) => b.length - a.length)
    .reduce((left, root) => left.split(root + '/').reduce((before, after) =>
      before + (/[\p{L}\p{M}\p{N}_.~/-]$/u.test(before) ? root + '/' : './') + after), text)
  const { found, unclear } = scan(task), paths = found.filter(Boolean)
  if (unclear) fail('the task names ' + printable(unclear) + ', which may not be in the repository; use paths relative to the repository')
  const tokens = [
    ...Array.from(task.matchAll(/[\p{L}\p{M}\p{N}_.@/~*-]+/gu), match => match[0]),
    ...task.split(/\s+/).map(word => word.replace(/^["'(\[{<*_~]+|["')\]}>.,;:!?*_~]+$/g, '')),
    ...Array.from(task.matchAll(/`([^`\n]+)`/g), match => match[1]),
  ]
  for (const token of tokens) {
    // Keep literal names as well as their mention/emphasis interpretation. A final '..' is a step, not punctuation.
    const word = /(^|\/)\.\.$/.test(token) ? token : token.replace(/[.,;:!?]+$/, '')
    for (const spelling of [word, word.replace(/^[@_*~]+|[_*~]+$/g, '')]) {
      const inside = locate(spelling)
      if (inside.length) {
        paths.push(...inside.filter(Boolean))
        break
      }
      // "/rules/a.md" may also be meant from the top of the repository.
      const path = spelling.replace(/^\/+/, '')
      if (path.split('/').every(part => part === '' || part === '.')) continue // "." and "./" name nothing in particular
      const normalized = posix.normalize(path).replace(/\/$/, '')
      if (path === '..' || spelling.includes('/') || tracked.has(fold(normalized)) || /\.[\p{L}\p{M}\p{N}_-]+$/u.test(normalized)) paths.push(path)
    }
  }
  return paths
}

const printable = text => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?')

// A name is checked as it is spelled and, when that leads elsewhere, also as tools that tidy "x/.." away read it.
// A quote covers a name only under its tidy form, so it cannot cover what the spelled form reaches instead.
function checkApproval(spelling, approvals, needsQuote, links) {
  const tidy = posix.normalize(spelling).replace(/\/$/, '')
  const real = followLinks(spelling, links).real
  if (real !== null && Object.hasOwn(approvals, tidy) && real === followLinks(tidy, links).real) return
  for (const name of new Set([tidy, spelling])) {
    if (Object.hasOwn(approvals, name)) continue
    const reached = needsQuote(name)
    if (reached === undefined) continue
    fail('missing quoted owner approval for ' + printable(name) +
      (reached === null ? ' (it leads out of the repository or cannot be resolved)'
        : reached === name ? '' : ' (it reaches ' + (printable(reached) || 'the repository root') + ')') +
      (repoPath(name) === name ? '' : '; name the real path instead'))
  }
}

function prepareBrief(file, { source, destination }, head, config) {
  const data = readBrief(file)
  if (typeof data?.task !== 'string' || !data.task.trim() || !Array.isArray(data.files) || !data.files.length ||
      !data.files.every(repoPath) || Object.keys(data).some(key => !['task', 'files', 'ownerApprovals'].includes(key))) {
    fail('brief must contain a task, a list of repository-relative files, and optional ownerApprovals')
  }
  const approvals = data.ownerApprovals ?? {}
  if (!approvals || typeof approvals !== 'object' || Array.isArray(approvals) ||
      !Object.entries(approvals).every(([path, quote]) => repoPath(path) === path && typeof quote === 'string' && quote.trim())) {
    fail('ownerApprovals must map each repository-relative path to an owner quote')
  }

  const { tracked, links } = readTree(source, head)
  const needsQuote = approvalCheck({ ...config, always: [CONFIG_FILE, config.featuresFile] }, tracked, links)
  const files = data.files.map(repoPath)
  for (const spelling of new Set([...data.files, ...files, ...taskPaths(data.task, { source, destination }, tracked)])) {
    checkApproval(spelling, approvals, needsQuote, links)
  }
  return JSON.stringify({ ...data, files }, null, 2) + '\n'
}

function checkWorker(worker, identity) {
  const result = spawnSync('hcom', ['list', '--json', '--name', identity], {
    encoding: 'utf8', timeout: 10000, maxBuffer: 2 * 1024 ** 2,
  })
  checkChildInterrupt(result)
  let sessions
  try { if (!result.error && result.status === 0) sessions = JSON.parse(result.stdout) } catch { /* refuse below */ }
  if (!Array.isArray(sessions) || sessions.some(row => typeof row?.name !== 'string' || !row.name)) {
    fail('could not verify the live session inventory')
  }
  if (sessions.some(row => row.status !== 'inactive' && [row.name, row.tag, row.base_name, row.session_id].includes(worker))) {
    fail('worker already has a live session')
  }
}

const shellQuote = word => "'" + word.replace(/'/g, "'\\''") + "'"

async function prepare({ repo, clone, brief, worker, model, mode, identity }, signal) {
  const destination = cloneDestination(clone)
  const source = realpathSync(runGit(resolve(repo), ['rev-parse', '--show-toplevel'], 'cannot identify source checkout'))
  if (inside(source, destination) || inside(destination, source)) fail('clone must be outside the source checkout')
  const head = runGit(source, ['rev-parse', '--verify', 'HEAD^{commit}'], 'cannot read source HEAD')
  const prompt = prepareBrief(resolve(brief), { source, destination }, head, readPolicy(source, head))
  const claim = { destination, worker, signal }
  checkCloneClaim(claim)
  checkWorker(worker, identity)
  // Process any signal queued while synchronous preflight was in progress.
  await yieldImmediate()

  let ready
  await withCloneClaim(claim, async ({ logFile, nonce }) => {
    // Git makes this folder and removes it again if the clone fails. Every step names it, so none of them can act on
    // a folder that replaced the destination, or on a repository around it.
    const stage = join(destination, '.pandastack-clone-' + nonce), gitDir = join(stage, '.git')
    ready = 'pandastack-launch-' + nonce
    const run = async (cwd, args, failure) => {
      const status = await runSupervised('git', [...SAFE_GIT, '--no-replace-objects', ...args],
        { cwd, env: gitEnv(), signal, logFile, oneLog: true, timeoutMs: 180000, graceMs: 1000 })
      if (status !== 0) fail(failure)
    }
    await run(dirname(destination), [
      '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
      'clone', '--no-local', '--reject-shallow', '--no-checkout', '--template=', '--', source, stage,
    ], 'could not make a full local clone')
    // Refuses to overwrite a file or folder that someone else put in the destination.
    await run(destination, ['--git-dir', gitDir, '--work-tree', destination, 'checkout', '--no-overwrite-ignore', '--detach', head], 'could not check out the selected source commit')
    writeFileSync(join(gitDir, 'pandastack-worker-brief.json'), prompt, { mode: 0o600, flag: 'wx' })
    writeFileSync(join(gitDir, ready), '', { mode: 0o600, flag: 'wx' })
    renameSync(gitDir, join(destination, '.git'))
    rmdirSync(stage)
  })

  const savedBrief = join(destination, '.git', 'pandastack-worker-brief.json')
  const command = ['hcom', '1', 'codex', '--name', identity, '--tag', worker, '--dir', destination,
    '--model', model, '--sandbox', sandboxModes.get(mode), '--hcom-prompt'].map(shellQuote).join(' ')
  // Only one rename of the ready file can succeed, so only one run of this command starts a worker.
  const readyFile = join(destination, '.git', ready)
  const refusal = 'worker already started from ' + destination + ', or that checkout was replaced; prepare a new one to start another'
  return 'sandbox: ' + mode + '\n' +
    '(pandastack_prompt=$(cat < ' + shellQuote(savedBrief) + ') && [ -n "$pandastack_prompt" ] && ' +
    '{ command mv ' + shellQuote(readyFile) + ' ' + shellQuote(readyFile + '.started') + ' 2>/dev/null || ' +
    "{ printf '%s\\n' " + shellQuote(refusal) + ' >&2; exit 1; }; } && ' +
    'HCOM_CODEX_ARGS= ' + command + ' "$pandastack_prompt")'
}

const lateMessage = 'worker prepare stopped: it took longer than its limit'

// Kills this process after ms, from a thread that sleeps until then: a timer or a signal handler cannot run while
// synchronous code is stuck. Returns the function that calls it off.
function killAfter(ms) {
  const thread = new Worker(`
    const { ms, message } = require('node:worker_threads').workerData
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
    require('node:fs').writeSync(2, message)
    process.kill(process.pid, 'SIGKILL')
  `, { eval: true, execArgv: [], workerData: { ms, message: lateMessage + '\n' } })
  return () => thread.terminate()
}

// At the deadline the preparation is aborted and cleans up; if it cannot even do that, it is killed after the grace.
export async function agentStartMain(args, { deadlineMs = 10 * 60_000, graceMs = 15_000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(124), deadlineMs)
  const callOff = killAfter(deadlineMs + graceMs)
  const interrupt = () => controller.abort(130)
  const terminate = () => controller.abort(143)
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  try {
    console.log(await prepare(parseArgs(args), controller.signal))
    return 0
  } catch (error) {
    await yieldImmediate()
    if (controller.signal.aborted || error instanceof PreparationInterrupted) {
      console.error(controller.signal.reason === 124 ? lateMessage : 'worker prepare interrupted')
      return controller.signal.aborted ? controller.signal.reason : error.status
    }
    console.error(error instanceof PreparationError || error instanceof CloneClaimError
      ? error.message : 'agent start: could not prepare the worker checkout')
    return 1
  } finally {
    clearTimeout(timer)
    await callOff()
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  }
}
