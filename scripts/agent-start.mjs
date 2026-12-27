import { spawnSync } from 'node:child_process'
import { closeSync, constants, fstatSync, openSync, readSync,
  realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { setImmediate as yieldImmediate } from 'node:timers/promises'
import { gitEnv } from '../graphs/hunt/skills/bughunt/git-env.mjs'
import { SAFE_GIT } from '../graphs/autobuild/tool/lib/proc.mjs'
import { CONFIG_FILE, DEFAULTS } from '../graphs/autobuild/tool/lib/config.mjs'
import { runSupervised } from '../core/skills/native-runtime/supervise.mjs'
import { checkCloneClaim, CloneClaimError, withCloneClaim } from './agent-start-claim.mjs'
import { freezePatterns, frozenPath } from './agent-start-policy.mjs'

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

function runGit(cwd, args, failure) {
  const result = spawnSync('git', [...SAFE_GIT, '--no-replace-objects', ...args], {
    cwd, env: gitEnv(), encoding: 'utf8', timeout: 180000, maxBuffer: 256 * 1024 ** 2,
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
    return { featuresFile, writable: writable.map(path => path.toLowerCase()),
      frozen: freezePatterns([CONFIG_FILE, featuresFile, stateDir, 'AGENTS.md', '.codex', ...entries]) }
  } catch { fail('cannot read the frozen paths in committed autobuild.json') }
}

function taskPaths(task, source, tracked) {
  const paths = new Set()
  const tokens = [
    ...Array.from(task.matchAll(/[a-zA-Z0-9_.@/~*-]+/g), match => match[0]),
    ...Array.from(task.matchAll(/`([^`\n]+)`/g), match => match[1]),
  ]
  for (const token of tokens) {
    const plain = token.replace(/[.,;:!?]+$/, '')
    // Keep literal names as well as their mention/emphasis interpretation.
    for (const spelling of [plain, plain.replace(/^[@_*~]+|[_*~]+$/g, '')]) {
      const relativeSpelling = spelling.startsWith(source + '/') ? spelling.slice(source.length + 1) : spelling.replace(/^\/+/, '')
      const path = repoPath(relativeSpelling)
      if (path && (tracked.has(path.toLowerCase()) || spelling.includes('/') || /\.[a-zA-Z0-9_-]+$/.test(path))) paths.add(path)
    }
  }
  return paths
}

function requiresApproval(path, config, tracked) {
  const covers = (entry, file) => file.toLowerCase() === entry.toLowerCase() ||
    file.toLowerCase().startsWith(entry.toLowerCase() + '/')
  const overlaps = entry => covers(entry, path) || covers(path, entry)
  if ([CONFIG_FILE, config.featuresFile].some(overlaps)) return true
  return frozenPath(path, config.frozen, config.writable, tracked)
}

function prepareBrief(file, source, head, config) {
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

  const tracked = new Set(runGit(source, ['ls-tree', '-rzt', '--full-tree', '--name-only', head],
    'cannot list the selected source tree').toLowerCase().split('\0'))
  const named = new Set([...data.files.map(repoPath), ...taskPaths(data.task, source, tracked)])
  for (const path of named) {
    if (requiresApproval(path, config, tracked) && !Object.hasOwn(approvals, path)) fail('missing quoted owner approval for ' + path)
  }
  return JSON.stringify({ ...data, files: data.files.map(repoPath) }, null, 2) + '\n'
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
  const prompt = prepareBrief(resolve(brief), source, head, readPolicy(source, head))
  const claim = { destination, source, worker, signal }
  checkCloneClaim(claim)
  checkWorker(worker, identity)
  // Process any signal queued while synchronous preflight was in progress.
  await yieldImmediate()

  await withCloneClaim(claim, async ({ stage, logFile, onSpawn }) => {
    const run = async (cwd, args, failure) => {
      const status = await runSupervised('git', [...SAFE_GIT, '--no-replace-objects', ...args],
        { cwd, env: gitEnv(), signal, logFile, onSpawn, timeoutMs: 180000, graceMs: 1000 })
      if (status !== 0) fail(failure)
    }
    await run(dirname(destination), [
      '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
      'clone', '--no-local', '--reject-shallow', '--no-checkout', '--template=', '--', source, stage,
    ], 'could not make a full local clone')
    await run(stage, ['checkout', '--detach', head], 'could not check out the selected source commit')
    writeFileSync(join(stage, '.git', 'pandastack-worker-brief.json'), prompt, { mode: 0o600, flag: 'wx' })
  })

  const savedBrief = join(destination, '.git', 'pandastack-worker-brief.json')
  const command = ['hcom', '1', 'codex', '--name', identity, '--tag', worker, '--dir', destination,
    '--model', model, '--sandbox', sandboxModes.get(mode), '--hcom-prompt'].map(shellQuote).join(' ')
  return 'sandbox: ' + mode + '\n' +
    '(pandastack_prompt=$(cat < ' + shellQuote(savedBrief) + ') && [ -n "$pandastack_prompt" ] && ' +
    'HCOM_CODEX_ARGS= ' + command + ' "$pandastack_prompt")'
}

export async function agentStartMain(args) {
  const controller = new AbortController()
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
      console.error('worker prepare interrupted')
      return controller.signal.aborted ? controller.signal.reason : error.status
    }
    console.error(error instanceof PreparationError || error instanceof CloneClaimError
      ? error.message : 'agent start: could not prepare the worker checkout')
    return 1
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  }
}
