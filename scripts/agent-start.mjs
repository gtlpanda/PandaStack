import { spawnSync } from 'node:child_process'
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { gitEnv } from '../graphs/hunt/skills/bughunt/git-env.mjs'
import { SAFE_GIT } from '../graphs/autobuild/tool/lib/proc.mjs'

const usage = 'Usage: pandastack agent start --prepare --repo PATH --clone NEW_PATH --brief JSON_FILE --worker TAG --model MODEL [--sandbox sandboxed|unsandboxed] [--hcom-name NAME]'
const sandboxModes = new Map([['sandboxed', 'workspace-write'], ['unsandboxed', 'danger-full-access']])
const token = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/
const name = /^[a-z0-9][a-z0-9-]{0,39}$/
const maxBrief = 64 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })

class PreparationError extends Error {}
function fail(message) { throw new PreparationError(message) }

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
    cwd, env: gitEnv(), encoding: 'utf8', timeout: 180000, maxBuffer: 2 * 1024 ** 2,
  })
  if (result.status !== 0) fail(failure)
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
  if (existsSync(canonical)) fail('clone destination already exists')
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
  try {
    const text = runGit(source, ['show', head + ':autobuild.json'], 'cannot read committed autobuild.json')
    const config = JSON.parse(text)
    const paths = list => Array.isArray(list) && list.every(entry => repoPath(entry) === entry)
    if (!paths(config.frozen) || !paths(config.writable ?? []) ||
        (config.featuresFile !== undefined && repoPath(config.featuresFile) !== config.featuresFile)) throw Error()
    return config
  } catch { fail('cannot read the frozen paths in committed autobuild.json') }
}

function prepareBrief(file, source, config) {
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

  const named = new Set(data.files.map(repoPath))
  for (const match of data.task.matchAll(/[a-zA-Z0-9_.@/-]+/g)) {
    const token = match[0].replace(/\.+$/, '')
    const path = repoPath(token.startsWith(source + '/') ? token.slice(source.length + 1) : token)
    if (path) named.add(path)
  }
  const covers = (entry, path) => path.toLowerCase() === entry.toLowerCase() ||
    path.toLowerCase().startsWith(entry.toLowerCase() + '/')
  const alwaysProtected = ['autobuild.json', config.featuresFile].filter(Boolean)
  for (const path of named) {
    const protectedPath = alwaysProtected.some(entry => covers(entry, path)) ||
      (config.frozen.some(entry => covers(entry, path)) && !(config.writable ?? []).some(entry => covers(entry, path)))
    if (protectedPath && !Object.hasOwn(approvals, path)) fail('missing quoted owner approval for ' + path)
  }
  return JSON.stringify({ ...data, files: data.files.map(repoPath) }, null, 2) + '\n'
}

function checkWorker(worker, identity) {
  const result = spawnSync('hcom', ['list', '--json', '--name', identity], {
    encoding: 'utf8', timeout: 10000, maxBuffer: 2 * 1024 ** 2,
  })
  let sessions
  try { if (result.status === 0) sessions = JSON.parse(result.stdout) } catch { /* refuse below */ }
  if (!Array.isArray(sessions) || sessions.some(row => typeof row?.name !== 'string' || !row.name)) {
    fail('could not verify the live session inventory')
  }
  if (sessions.some(row => [row.name, row.tag, row.base_name, row.session_id].includes(worker))) {
    fail('worker already has a live session')
  }
}

const shellQuote = word => "'" + word.replace(/'/g, "'\\''") + "'"

function prepare({ repo, clone, brief, worker, model, mode, identity }) {
  const destination = cloneDestination(clone)
  const source = realpathSync(runGit(resolve(repo), ['rev-parse', '--show-toplevel'], 'cannot identify source checkout'))
  if (inside(source, destination)) fail('clone must be outside the source checkout')
  const head = runGit(source, ['rev-parse', '--verify', 'HEAD^{commit}'], 'cannot read source HEAD')
  const prompt = prepareBrief(resolve(brief), source, readPolicy(source, head))
  checkWorker(worker, identity)

  // Claim a fresh path before cloning so a second prepare cannot reuse the directory.
  mkdirSync(destination, { mode: 0o700 })
  let ready = false
  const savedBrief = join(destination, '.git', 'pandastack-worker-brief.json')
  try {
    runGit(dirname(destination), [
      '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
      'clone', '--no-local', '--reject-shallow', '--no-checkout', '--template=', '--', source, destination,
    ], 'could not make a full local clone')
    runGit(destination, ['checkout', '--detach', head], 'could not check out the selected source commit')
    writeFileSync(savedBrief, prompt, { mode: 0o600, flag: 'wx' })
    ready = true
  } finally {
    if (!ready) rmSync(destination, { recursive: true, force: true })
  }

  const command = ['hcom', '1', 'codex', '--name', identity, '--tag', worker, '--dir', destination,
    '--model', model, '--sandbox', sandboxModes.get(mode), '--hcom-prompt'].map(shellQuote).join(' ')
  return 'sandbox: ' + mode + '\nHCOM_CODEX_ARGS= ' + command + ' "$(cat < ' + shellQuote(savedBrief) + ')"'
}

export function agentStartMain(args) {
  try {
    console.log(prepare(parseArgs(args)))
    return 0
  } catch (error) {
    console.error(error instanceof PreparationError ? error.message : 'agent start: could not prepare the worker checkout')
    return 1
  }
}
